import crypto from 'node:crypto';

import Order from '../models/Order.js';
import WebhookEvent from '../models/WebhookEvent.js';
import ApiError from '../utils/ApiError.js';
import { env } from '../config/env.js';
import { getRazorpay, isPaymentConfigured, toPaise } from '../config/razorpay.js';
import { releaseStock } from './inventory.service.js';
import { releaseCoupon } from './coupon.service.js';

/* ------------------------------------------------------------------
   Signature verification

   Comparison is constant-time. A plain === returns as soon as two bytes
   differ, so comparison time leaks how many leading bytes an attacker
   guessed correctly — and a forged signature is a free order.

   timingSafeEqual throws on length mismatch, so lengths are checked
   first; that check is safe to short-circuit because the length of a
   hex SHA-256 digest is public knowledge.
   ------------------------------------------------------------------ */
function safeEqual(a, b) {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

const hmacHex = (payload, secret) =>
  crypto.createHmac('sha256', secret).update(payload).digest('hex');

/** Browser callback: HMAC over "<order_id>|<payment_id>" with the key secret. */
export function verifyCheckoutSignature({ razorpayOrderId, razorpayPaymentId, signature }) {
  if (!isPaymentConfigured()) return false;
  const expected = hmacHex(`${razorpayOrderId}|${razorpayPaymentId}`, env.razorpay.keySecret);
  return safeEqual(expected, signature);
}

/**
 * Webhook: HMAC over the EXACT RAW BODY with the webhook secret.
 *
 * It must be the raw bytes. Re-serialising the parsed JSON changes key
 * order and whitespace, and the digest no longer matches — this is the
 * single most common reason webhook verification "mysteriously" fails.
 */
export function verifyWebhookSignature({ rawBody, signature }) {
  if (!env.razorpay.webhookSecret) return false;
  if (!Buffer.isBuffer(rawBody) && typeof rawBody !== 'string') return false;
  const expected = hmacHex(rawBody, env.razorpay.webhookSecret);
  return safeEqual(expected, signature);
}

/* ------------------------------------------------------------------
   Gateway order creation
   ------------------------------------------------------------------ */

/**
 * Creates (or returns) the Razorpay order for one of our orders.
 *
 * Idempotent: if this order already carries a gateway id, that one is
 * reused. A customer who refreshes the checkout page must not generate
 * a second payable order against the same stock reservation. The
 * gatewayOrderCreating claim also stops two simultaneous clicks from
 * creating two different gateway orders, only one of which could be saved.
 */
export async function createGatewayOrder(order) {
  if (!isPaymentConfigured()) {
    throw new ApiError(503, 'Online payment is not configured on this server');
  }
  if (order.payment.method !== 'razorpay') {
    throw ApiError.badRequest('This order is not an online payment order');
  }
  if (order.payment.status === 'paid') {
    throw ApiError.conflict('This order has already been paid');
  }
  if (order.status === 'cancelled') {
    throw ApiError.conflict('This order was cancelled');
  }

  if (order.payment.razorpayOrderId) {
    return {
      razorpayOrderId: order.payment.razorpayOrderId,
      amount: toPaise(order.amounts.total),
      currency: 'INR',
      keyId: env.razorpay.keyId,
      reused: true,
    };
  }

  const claimed = await Order.findOneAndUpdate(
    {
      _id: order._id,
      status: 'pending',
      'payment.method': 'razorpay',
      'payment.status': { $nin: ['paid', 'refunded'] },
      'payment.razorpayOrderId': null,
      'payment.gatewayOrderCreating': { $ne: true },
    },
    { $set: { 'payment.gatewayOrderCreating': true } },
    { new: true },
  );

  if (!claimed) {
    const latest = await Order.findById(order._id);
    if (!latest) throw ApiError.notFound('Order not found');
    if (latest.payment.status === 'paid') throw ApiError.conflict('This order has already been paid');
    if (latest.status === 'cancelled') throw ApiError.conflict('This order was cancelled');
    if (latest.payment.razorpayOrderId) {
      order.payment.razorpayOrderId = latest.payment.razorpayOrderId;
      return {
        razorpayOrderId: latest.payment.razorpayOrderId,
        amount: toPaise(latest.amounts.total),
        currency: 'INR',
        keyId: env.razorpay.keyId,
        reused: true,
      };
    }
    throw ApiError.conflict('Payment is already being prepared. Please try again in a moment.');
  }

  try {
    const rzp = getRazorpay();
    const gatewayOrder = await rzp.orders.create({
      amount: toPaise(claimed.amounts.total),
      currency: 'INR',
      // Our own order number, so a gateway dashboard row maps back to us.
      receipt: claimed.orderNumber,
      notes: { orderNumber: claimed.orderNumber, userId: String(claimed.user) },
    });

    await Order.updateOne(
      { _id: claimed._id },
      { $set: { 'payment.razorpayOrderId': gatewayOrder.id, 'payment.gatewayOrderCreating': false } },
    );
    order.payment.razorpayOrderId = gatewayOrder.id;

    return {
      razorpayOrderId: gatewayOrder.id,
      amount: gatewayOrder.amount,
      currency: gatewayOrder.currency,
      keyId: env.razorpay.keyId,
      reused: false,
    };
  } catch (err) {
    await Order.updateOne({ _id: claimed._id }, { $set: { 'payment.gatewayOrderCreating': false } });
    throw err;
  }
}

/* ------------------------------------------------------------------
   Settlement
   ------------------------------------------------------------------ */

const paidFields = (paymentId, signature) => ({
  ...(paymentId ? { 'payment.razorpayPaymentId': paymentId } : {}),
  ...(signature ? { 'payment.razorpaySignature': signature } : {}),
  'payment.paidAt': new Date(),
  'payment.failureReason': null,
});

/**
 * Marks an order paid. Safe to call twice and safe against a simultaneous
 * cancellation. If capture arrives after the order was cancelled (or
 * returned), the money is recorded and an automatic refund is started.
 */
export async function markPaid(order, { paymentId, signature = null, source }) {
  const now = new Date();

  // Normal path: the order is still live. The filter is the idempotence guard.
  const normal = await Order.findOneAndUpdate(
    {
      _id: order._id,
      status: { $nin: ['cancelled', 'returned'] },
      'payment.status': { $nin: ['paid', 'refunded'] },
    },
    { $set: { 'payment.status': 'paid', ...paidFields(paymentId, signature) } },
    { new: false },
  );

  if (normal) {
    let fresh = await Order.findById(order._id);
    if (fresh.status === 'pending') {
      fresh = await Order.findOneAndUpdate(
        { _id: order._id, status: 'pending' },
        {
          $set: { status: 'confirmed' },
          $push: { statusHistory: { status: 'confirmed', at: now, note: `Payment received (${source})` } },
        },
        { new: true },
      ) ?? await Order.findById(order._id);
    }
    return { changed: true, order: fresh, latePayment: false };
  }

  // The live-order update did not match. Either it is already paid, or it
  // was cancelled/returned while checkout was still open.
  const current = await Order.findById(order._id);
  if (!current) return { changed: false, order: null };

  if (['cancelled', 'returned'].includes(current.status)
    && !['paid', 'refunded'].includes(current.payment.status)) {
    const late = await Order.findOneAndUpdate(
      {
        _id: order._id,
        status: { $in: ['cancelled', 'returned'] },
        'payment.status': { $nin: ['paid', 'refunded'] },
      },
      {
        $set: { 'payment.status': 'paid', ...paidFields(paymentId, signature) },
        $push: {
          statusHistory: {
            status: current.status,
            at: now,
            note: `Late payment received (${source}) — automatic refund required`,
          },
        },
      },
      { new: true },
    );
    if (late) {
      const result = await refundOrder(late, {
        reason: `Payment captured after order was ${late.status}`,
      });
      const fresh = await Order.findById(order._id);
      return { changed: true, order: fresh, latePayment: true, refunded: result.refunded };
    }
  }

  return { changed: false, order: current, latePayment: false };
}

/** Records a failed attempt. Terminal and paid orders are never downgraded. */
export async function markFailed(order, { paymentId = null, reason = 'Payment failed', source }) {
  const updated = await Order.findOneAndUpdate(
    {
      _id: order._id,
      status: { $nin: ['cancelled', 'returned'] },
      'payment.status': { $in: ['pending', 'failed'] },
    },
    {
      $set: {
        'payment.status': 'failed',
        'payment.failureReason': reason,
        ...(paymentId ? { 'payment.razorpayPaymentId': paymentId } : {}),
      },
      $push: {
        statusHistory: {
          status: order.status,
          at: new Date(),
          note: `${reason} (${source})`,
        },
      },
    },
    { new: true },
  );
  if (!updated) return { changed: false, order: await Order.findById(order._id) };
  return { changed: true, order: updated };
}

/* ------------------------------------------------------------------
   Refunds

   payment.refundedAmount is the sum of gateway-accepted refunds, whether
   initiated or processed. payment.refunds keeps one entry per gateway
   refund so partial refunds, failures and duplicate webhooks reconcile.
   ------------------------------------------------------------------ */

const refundedTotal = (refunds = []) => refunds
  .filter((r) => r.status !== 'failed')
  .reduce((sum, r) => sum + r.amount, 0);

const plainRefunds = (order) => (order.payment.refunds ?? []).map((r) => ({
  refundId: r.refundId ?? null,
  amount: r.amount,
  status: r.status,
  reason: r.reason ?? '',
  createdAt: r.createdAt ?? new Date(),
  processedAt: r.processedAt ?? null,
}));

async function addOrderNote(orderId, note) {
  await Order.updateOne(
    { _id: orderId },
    { $push: { statusHistory: { status: 'note', at: new Date(), note } } },
  );
}

/**
 * Initiates a gateway refund, full or partial. Never throws into the
 * cancellation path: a failed gateway call is recorded for manual action
 * and leaves the order/cancellation intact.
 *
 * The (refundedAmount, refundInFlight) guard allows only one refund to be
 * arranged at a time and never lets the total exceed the order amount.
 */
export async function refundOrder(order, { amount = null, reason = '' } = {}) {
  if (order.payment.method !== 'razorpay') return { refunded: false, reason: 'not an online order' };
  if (!order.payment.razorpayPaymentId) return { refunded: false, reason: 'no payment id' };

  const current = await Order.findById(order._id);
  if (!current) return { refunded: false, reason: 'order not found' };
  if (current.payment.status !== 'paid') {
    return { refunded: false, reason: current.payment.status === 'refunded' ? 'already fully refunded' : 'not paid' };
  }

  const already = current.payment.refundedAmount ?? 0;
  const remaining = current.amounts.total - already;
  const requested = amount == null ? remaining : Number(amount);

  if (remaining <= 0) return { refunded: false, reason: 'already fully refunded' };
  if (!Number.isInteger(requested) || requested < 1) {
    return { refunded: false, reason: 'refund amount must be a whole number of rupees' };
  }
  if (requested > remaining) {
    return { refunded: false, reason: `refund exceeds the remaining balance of ₹${remaining}` };
  }
  if (!isPaymentConfigured()) {
    await addOrderNote(current._id, `Refund not started — gateway is not configured (₹${requested} due)`);
    return { refunded: false, reason: 'gateway not configured' };
  }

  // Reserve this refund so a double click or cancel+refund race cannot
  // send two refunds against the same remaining balance.
  const claimed = await Order.findOneAndUpdate(
    {
      _id: current._id,
      'payment.status': 'paid',
      'payment.refundInFlight': { $ne: true },
      'payment.refundedAmount': already,
    },
    { $set: { 'payment.refundInFlight': true } },
    { new: true },
  );
  if (!claimed) {
    return { refunded: false, reason: 'another refund is already being processed; refresh and check the order' };
  }

  try {
    const rzp = getRazorpay();
    const refund = await rzp.payments.refund(current.payment.razorpayPaymentId, {
      amount: toPaise(requested),
      speed: 'normal',
      notes: { orderNumber: current.orderNumber, reason },
    });
    const now = new Date();
    const refunds = plainRefunds(current);
    refunds.push({
      refundId: refund?.id ?? null,
      amount: requested,
      status: 'initiated',
      reason,
      createdAt: now,
      processedAt: null,
    });
    const newTotal = refundedTotal(refunds);

    const updated = await Order.findOneAndUpdate(
      { _id: current._id },
      {
        $set: {
          'payment.refundInFlight': false,
          'payment.refundedAmount': newTotal,
          'payment.refunds': refunds,
        },
        $push: {
          statusHistory: {
            status: current.status,
            at: now,
            note: `Refund of ₹${requested} initiated${refund?.id ? ` (${refund.id})` : ''}`,
          },
        },
      },
      { new: true },
    );

    return {
      refunded: true,
      refundId: refund?.id ?? null,
      amount: requested,
      fullyRefunded: newTotal >= current.amounts.total,
      order: updated,
    };
  } catch (err) {
    console.error(`[payment] refund failed for ${current.orderNumber}:`, err.message);
    await Order.updateOne(
      { _id: current._id },
      {
        $set: { 'payment.refundInFlight': false },
        $push: {
          statusHistory: {
            status: current.status,
            at: new Date(),
            note: `Refund FAILED — needs manual action: ${String(err.message).slice(0, 180)}`,
          },
        },
      },
    );
    return { refunded: false, reason: err.message };
  }
}

/** Applies a gateway-confirmed refund. Safe on duplicate deliveries. */
async function markRefundProcessed(order, { refundId = null, amount = null, source }) {
  const current = await Order.findById(order._id);
  if (!current) return { changed: false, reason: 'order not found' };

  const refunds = plainRefunds(current);
  const index = refundId ? refunds.findIndex((r) => r.refundId === refundId) : -1;
  const now = new Date();

  if (index >= 0) {
    if (refunds[index].status === 'processed') return { changed: false, order: current };
    refunds[index] = { ...refunds[index], status: 'processed', processedAt: now };
  } else {
    const value = Number(amount);
    if (!Number.isInteger(value) || value < 1) {
      return { changed: false, order: current, reason: 'refund webhook had no valid amount' };
    }
    refunds.push({
      refundId,
      amount: value,
      status: 'processed',
      reason: 'Gateway refund',
      createdAt: now,
      processedAt: now,
    });
  }

  const total = refundedTotal(refunds);
  if (total > current.amounts.total) {
    console.error(`[webhook] refund total ₹${total} exceeds order ${current.orderNumber} total ₹${current.amounts.total}`);
    return { changed: false, order: current, reason: 'refund exceeds order total' };
  }

  const fully = total >= current.amounts.total;
  const set = {
    'payment.refunds': refunds,
    'payment.refundedAmount': total,
    'payment.refundInFlight': false,
    ...(fully ? { 'payment.status': 'refunded' } : {}),
  };
  const note = fully
    ? `Full refund processed (${source})`
    : `Partial refund of ₹${refunds[index >= 0 ? index : refunds.length - 1]?.amount ?? amount} processed (${source})`;

  const updated = await Order.findOneAndUpdate(
    { _id: current._id },
    {
      $set: set,
      $push: { statusHistory: { status: current.status, at: now, note } },
    },
    { new: true },
  );

  return { changed: true, order: updated, fullyRefunded: fully };
}

/** Records a failed gateway refund and puts the amount back in the refundable balance. */
async function markRefundFailed(order, { refundId = null, reason = 'Refund failed at gateway', source }) {
  const current = await Order.findById(order._id);
  if (!current) return { changed: false, reason: 'order not found' };

  const refunds = plainRefunds(current);
  const index = refundId ? refunds.findIndex((r) => r.refundId === refundId) : -1;
  if (index < 0 || refunds[index].status === 'failed' || refunds[index].status === 'processed') {
    return { changed: false, order: current };
  }

  refunds[index] = {
    ...refunds[index],
    status: 'failed',
    processedAt: new Date(),
    reason: `${refunds[index].reason ? `${refunds[index].reason}: ` : ''}${reason}`,
  };
  const total = refundedTotal(refunds);

  const updated = await Order.findOneAndUpdate(
    { _id: current._id },
    {
      $set: {
        'payment.refunds': refunds,
        'payment.refundedAmount': total,
        'payment.refundInFlight': false,
      },
      $push: {
        statusHistory: {
          status: current.status,
          at: new Date(),
          note: `Refund of ₹${refunds[index].amount} failed — needs manual action (${source})`,
        },
      },
    },
    { new: true },
  );
  return { changed: true, order: updated };
}

/* ------------------------------------------------------------------
   Webhook dispatch
   ------------------------------------------------------------------ */

const findOrderByGatewayId = (razorpayOrderId) =>
  Order.findOne({ 'payment.razorpayOrderId': razorpayOrderId });

const claimWebhookEvent = async ({ eventId, event, payload }) => {
  try {
    return await WebhookEvent.create({
      eventId,
      event,
      paymentId: payload?.payment?.entity?.id ?? payload?.refund?.entity?.payment_id ?? null,
      orderId: payload?.payment?.entity?.order_id ?? null,
      status: 'processing',
      attempts: 1,
      outcome: 'processing',
      payload,
    });
  } catch (err) {
    if (err?.code !== 11000) throw err;
    // Retry a previously failed event, or one left "processing" by a crashed
    // worker. A fresh in-progress delivery and a finished event are duplicates.
    const staleBefore = new Date(Date.now() - 2 * 60 * 1000);
    return WebhookEvent.findOneAndUpdate(
      {
        eventId,
        $or: [
          { status: 'failed' },
          { status: 'processing', processedAt: { $lte: staleBefore } },
        ],
      },
      {
        $set: { status: 'processing', outcome: 'processing', processedAt: new Date(), payload, event },
        $inc: { attempts: 1 },
      },
      { new: true },
    );
  }
};

/**
 * Handles one verified webhook event.
 *
 * The event id is claimed in WebhookEvent as "processing", and marked
 * "processed" only after the business update succeeds. If processing
 * throws, the ledger entry is marked "failed" and the controller returns
 * 5xx, so Razorpay retries and the retry is allowed to run again.
 */
export async function handleWebhookEvent({ eventId, event, payload }) {
  const doc = await claimWebhookEvent({ eventId, event, payload });
  if (!doc) return { duplicate: true, event };

  const finish = async (outcome, result) => {
    await WebhookEvent.updateOne(
      { _id: doc._id },
      { $set: { status: 'processed', outcome: String(outcome).slice(0, 250), processedAt: new Date() } },
    );
    return result;
  };

  try {
    const paymentEntity = payload?.payment?.entity ?? null;
    const refundEntity = payload?.refund?.entity ?? null;

    let order = null;
    if (paymentEntity?.order_id) {
      order = await findOrderByGatewayId(paymentEntity.order_id);
    } else if (refundEntity?.payment_id) {
      order = await Order.findOne({ 'payment.razorpayPaymentId': refundEntity.payment_id });
    } else if (paymentEntity?.id) {
      order = await Order.findOne({ 'payment.razorpayPaymentId': paymentEntity.id });
    }

    if (!order) {
      console.warn(`[webhook] no order for ${event}`);
      return finish('ignored: unknown order', { ignored: true, event, reason: 'unknown order' });
    }

    switch (event) {
      case 'payment.captured': {
        if (!paymentEntity) return finish('ignored: no payment entity', { ignored: true, event });
        // Razorpay sends paise and currency on every captured payment.
        // Never settle a different amount (or currency) than we charged.
        if (paymentEntity.amount !== toPaise(order.amounts.total) || paymentEntity.currency !== 'INR') {
          console.error(
            `[webhook] amount/currency mismatch for ${order.orderNumber}: `
            + `got ${paymentEntity.amount} ${paymentEntity.currency}, expected ${toPaise(order.amounts.total)} INR`,
          );
          return finish('ignored: amount or currency mismatch', {
            ignored: true, event, reason: 'amount or currency mismatch', orderNumber: order.orderNumber,
          });
        }
        const result = await markPaid(order, { paymentId: paymentEntity.id, source: 'webhook' });
        return finish(result.latePayment ? 'processed: late payment auto-refunded' : 'processed', {
          handled: true, event, orderNumber: order.orderNumber, latePayment: Boolean(result.latePayment),
        });
      }

      case 'payment.failed': {
        const result = await markFailed(order, {
          paymentId: paymentEntity?.id ?? null,
          reason: paymentEntity?.error_description || 'Payment failed at gateway',
          source: 'webhook',
        });
        return finish('processed', {
          handled: true, event, orderNumber: order.orderNumber, changed: result.changed,
        });
      }

      case 'refund.processed': {
        const result = await markRefundProcessed(order, {
          refundId: refundEntity?.id ?? paymentEntity?.refund_id ?? null,
          amount: refundEntity?.amount != null ? Math.round(Number(refundEntity.amount) / 100) : null,
          source: 'webhook',
        });
        return finish(result.changed ? 'processed' : `ignored: ${result.reason || 'duplicate'}`, {
          handled: true, event, orderNumber: order.orderNumber, changed: result.changed,
        });
      }

      case 'refund.failed': {
        const result = await markRefundFailed(order, {
          refundId: refundEntity?.id ?? paymentEntity?.refund_id ?? null,
          reason: refundEntity?.error_description || refundEntity?.error_reason || 'Refund failed at gateway',
          source: 'webhook',
        });
        return finish(result.changed ? 'processed' : `ignored: ${result.reason || 'duplicate'}`, {
          handled: true, event, orderNumber: order.orderNumber, changed: result.changed,
        });
      }

      default:
        return finish('ignored: unsupported event', { ignored: true, event });
    }
  } catch (err) {
    await WebhookEvent.updateOne(
      { _id: doc._id },
      {
        $set: {
          status: 'failed',
          outcome: `error: ${String(err.message).slice(0, 220)}`,
          processedAt: new Date(),
        },
      },
    );
    throw err;
  }
}

/* ------------------------------------------------------------------
   Abandoned checkout cleanup
   ------------------------------------------------------------------ */

/**
 * Releases stock held by orders that were never paid.
 *
 * A customer who opens checkout and closes the tab leaves stock
 * reserved against a pending order. The server runs this every minute;
 * npm run expire-orders is kept for manual use and cron deployments.
 */
export async function expireAbandonedOrders({ olderThanMinutes = 30, userId = null } = {}) {
  const cutoff = new Date(Date.now() - olderThanMinutes * 60 * 1000);
  const filter = {
    status: 'pending',
    'payment.method': 'razorpay',
    'payment.status': { $in: ['pending', 'failed'] },
    stockReserved: true,
    placedAt: { $lt: cutoff },
  };
  if (userId) filter.user = userId;

  const stale = await Order.find(filter).select('_id');
  let released = 0;

  for (const candidate of stale) {
    // Atomic flip: a payment or a manual cancel that won the race makes
    // this update miss, and this worker then does nothing.
    const previous = await Order.findOneAndUpdate(
      {
        _id: candidate._id,
        status: 'pending',
        stockReserved: true,
        'payment.status': { $in: ['pending', 'failed'] },
        placedAt: { $lt: cutoff },
      },
      {
        $set: {
          status: 'cancelled',
          stockReserved: false,
          cancelledAt: new Date(),
          cancellationReason: 'Payment not completed',
        },
        $push: {
          statusHistory: {
            status: 'cancelled', at: new Date(), note: 'Expired — payment not completed',
          },
        },
      },
      { new: false },
    );
    if (!previous) continue;

    await releaseStock(previous.items.map((i) => ({
      productId: i.product, sku: i.sku, quantity: i.quantity,
    })));
    await releaseCoupon(previous.coupon?.code);
    released += 1;
  }

  return { scanned: stale.length, released };
}

/** Starts the in-process expiry sweep. Returns the timer (unref'd for tests/CLI). */
export function startOrderExpiryScheduler({ intervalMs = 60_000 } = {}) {
  const timer = setInterval(() => {
    expireAbandonedOrders().catch((err) => {
      console.error('[expiry] sweep failed:', err.message);
    });
  }, intervalMs);
  timer.unref?.();
  return timer;
}
