import crypto from 'node:crypto';

import Order from '../models/Order.js';
import Cart from '../models/Cart.js';
import User from '../models/User.js';
import ApiError from '../utils/ApiError.js';
import { nextSequence } from '../models/Counter.js';
import { buildCartView, getOrCreateCart } from './cart.service.js';
import {
  evaluateCoupon, claimCoupon, releaseCoupon,
} from './coupon.service.js';
import { reserveStock, releaseStock } from './inventory.service.js';
import { checkServiceability } from './serviceability.service.js';
import { refundOrder, expireAbandonedOrders } from './payment.service.js';
import {
  COD, CUSTOMER_CANCELLABLE, ORDER_TRANSITIONS, PAYMENT_METHODS,
  MAX_PENDING_ONLINE_ORDERS,
} from '../config/commerce.js';

const CHECKOUT_LOCK_MS = 60_000;
const CHECKOUT_LOCK_WAIT_ATTEMPTS = 20;
const CHECKOUT_LOCK_WAIT_MS = 50;

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** SLG-26-000123 — sequential, human-readable, collision-free. */
async function generateOrderNumber() {
  const year = new Date().getFullYear();
  const seq = await nextSequence(`order:${year}`);
  return `SLG-${String(year).slice(-2)}-${String(seq).padStart(6, '0')}`;
}

/** Picks the address out of the user's book and snapshots it. */
function snapshotAddress(user, addressId) {
  const address = user.addresses.id(addressId);
  if (!address) throw ApiError.badRequest('That delivery address was not found');

  return {
    fullName: address.fullName,
    phone: address.phone,
    line1: address.line1,
    line2: address.line2,
    city: address.city,
    state: address.state,
    pincode: address.pincode,
    country: address.country,
  };
}

/**
 * A short-lived per-account lease. Concurrent checkouts from the same
 * customer queue behind it, even when they hit different API instances.
 */
async function acquireCheckoutLock(userId) {
  const token = crypto.randomUUID();
  for (let attempt = 0; attempt < CHECKOUT_LOCK_WAIT_ATTEMPTS; attempt += 1) {
    const now = new Date();
    const until = new Date(now.getTime() + CHECKOUT_LOCK_MS);
    const locked = await User.findOneAndUpdate(
      {
        _id: userId,
        $or: [
          { checkoutLockUntil: null },
          { checkoutLockUntil: { $exists: false } },
          { checkoutLockUntil: { $lte: now } },
        ],
      },
      { $set: { checkoutLockToken: token, checkoutLockUntil: until } },
      { new: true },
    );
    if (locked) return token;
    await sleep(CHECKOUT_LOCK_WAIT_MS);
  }
  throw ApiError.conflict('Another checkout is already in progress. Please wait a moment and try again.');
}

async function releaseCheckoutLock(userId, token) {
  await User.updateOne(
    { _id: userId, checkoutLockToken: token },
    { $unset: { checkoutLockToken: '', checkoutLockUntil: '' } },
  );
}

const normalizedKey = (value) => {
  const key = typeof value === 'string' ? value.trim() : '';
  return key ? key.slice(0, 128) : null;
};

/**
 * Places an order from the user's current cart.
 *
 * The whole placement runs under a per-account database lease, so a
 * double tap cannot spend the same coupon or stock reservation twice.
 * Coupon usage and stock are still claimed with guarded atomic updates,
 * which protects against traffic from different accounts as well.
 *
 * If the order is not created, every earlier step is compensated.
 */
export async function placeOrder({
  user, addressId, paymentMethod, customerNote = '', idempotencyKey = null,
}) {
  if (!PAYMENT_METHODS.includes(paymentMethod)) {
    throw ApiError.badRequest('Unsupported payment method');
  }

  const key = normalizedKey(idempotencyKey);
  if (key) {
    const existing = await Order.findOne({ user: user._id, idempotencyKey: key });
    if (existing) return existing;
  }

  const lockToken = await acquireCheckoutLock(user._id);
  try {
    if (key) {
      const existing = await Order.findOne({ user: user._id, idempotencyKey: key });
      if (existing) return existing;
    }

    const shippingAddress = snapshotAddress(user, addressId);

    const cart = await getOrCreateCart(user._id);
    const view = await buildCartView(cart);

    if (!view.lines.length) throw ApiError.badRequest('Your cart is empty');

    /* Blocking issues must stop the placement. A quantity_reduced or
       price_changed notice is informational and already reflected in the
       re-priced view, but the customer should see the new total first. */
    const blocking = view.issues.filter((i) =>
      ['unavailable', 'out_of_stock', 'quantity_reduced', 'price_changed'].includes(i.type));
    if (blocking.length) {
      throw ApiError.conflict(
        'Your cart changed since you last viewed it. Please review it and try again.',
        blocking,
      );
    }

    // Re-evaluate rather than trusting the view's cached discount.
    let coupon = null;
    let couponDiscount = 0;
    if (view.couponCode) {
      const result = await evaluateCoupon({
        code: view.couponCode, lines: view.lines, subtotal: view.subtotal, userId: user._id,
      });
      coupon = result.coupon;
      couponDiscount = result.discount;
    }

    const goods = view.subtotal - couponDiscount;
    const mode = view.lines.some((l) => l.shippingClass === 'flammable_liquid') ? 'surface' : 'air';
    const delivery = checkServiceability({
      pincode: shippingAddress.pincode, subtotal: goods, mode,
    });
    if (!delivery.serviceable) throw ApiError.badRequest(delivery.reason);
    if (paymentMethod === 'cod') {
      if (!delivery.codAvailable) {
        throw ApiError.badRequest(delivery.codReason || 'Cash on delivery is not available for this order');
      }
    }

    if (paymentMethod === 'razorpay') {
      // Release expired stock locks first so they do not count against the cap.
      await expireAbandonedOrders({ userId: user._id });
      const pending = await Order.countDocuments({
        user: user._id, status: 'pending', 'payment.method': 'razorpay',
      });
      if (pending >= MAX_PENDING_ONLINE_ORDERS) {
        throw ApiError.conflict(
          'You already have several unpaid orders. Complete or cancel one before starting another.',
        );
      }
    }

    const codFee = paymentMethod === 'cod' ? COD.fee : 0;
    const total = Math.max(0, goods) + view.shipping + codFee;
    const reservations = view.lines.map((l) => ({
      productId: l.productId, sku: l.sku, quantity: l.quantity,
    }));

    // Claim the coupon first. The guarded increment is the authority on
    // the usage limit; evaluation above only provides a friendly message.
    let couponClaimed = false;
    if (coupon?.code) {
      await claimCoupon(coupon.code);
      couponClaimed = true;
    }

    const reservation = await reserveStock(reservations);
    if (!reservation.ok) {
      if (couponClaimed) await releaseCoupon(coupon.code);
      const line = view.lines.find((l) => l.sku === reservation.failedSku);
      throw ApiError.conflict(
        `${line ? `${line.name} ${line.volumeMl} ml` : 'An item'} sold out while you were checking out.`,
      );
    }

    let order;
    try {
      order = await Order.create({
        orderNumber: await generateOrderNumber(),
        user: user._id,
        idempotencyKey: key,
        items: view.lines.map((l) => ({
          product: l.productId,
          sku: l.sku,
          name: l.name,
          brand: l.brand,
          slug: l.slug,
          imageUrl: l.image?.url ?? '',
          volumeMl: l.volumeMl,
          packType: l.packType,
          mrp: l.mrp,
          price: l.price,
          quantity: l.quantity,
          lineTotal: l.lineTotal,
        })),
        shippingAddress,
        amounts: {
          subtotal: view.subtotal,
          productDiscount: view.productDiscount,
          couponDiscount,
          shipping: view.shipping,
          codFee,
          total,
        },
        coupon: coupon
          ? { code: coupon.code, type: coupon.type, value: coupon.value, discount: couponDiscount }
          : { code: null, type: null, value: 0, discount: 0 },
        payment: {
          method: paymentMethod,
          // COD is accepted immediately. Razorpay stays pending until verified.
          status: 'pending',
        },
        status: 'pending',
        statusHistory: [{ status: 'pending', at: new Date(), note: 'Order created' }],
        stockReserved: true,
        shipment: { mode },
        customerNote,
      });
    } catch (err) {
      await releaseStock(reservations);
      if (couponClaimed) await releaseCoupon(coupon.code);
      throw err;
    }

    if (paymentMethod === 'cod') {
      order.pushStatus('confirmed', 'Cash on delivery accepted');
      await order.save();
    }

    // Empty the cart only once the order is safely persisted.
    await Cart.updateOne({ _id: cart._id }, { $set: { items: [], couponCode: null } });

    return order;
  } finally {
    await releaseCheckoutLock(user._id, lockToken);
  }
}

/** Customer-initiated cancellation. Returns stock and the coupon allowance. */
export async function cancelOrder({ order, reason = '', byAdmin = false }) {
  if (!byAdmin && !CUSTOMER_CANCELLABLE.includes(order.status)) {
    throw ApiError.conflict(`An order that is already ${order.status} cannot be cancelled here`);
  }
  if (!ORDER_TRANSITIONS[order.status]?.includes('cancelled')) {
    throw ApiError.conflict(`Cannot cancel an order in status "${order.status}"`);
  }

  const now = new Date();
  const note = reason || (byAdmin ? 'Cancelled by store' : 'Cancelled by customer');

  /* The status flip is the idempotence guard. Only the request that moves
     the order into "cancelled" receives the previous document; a parallel
     cancel or admin click finds no matching order and cannot release twice. */
  const previous = await Order.findOneAndUpdate(
    { _id: order._id, status: order.status },
    {
      $set: {
        status: 'cancelled',
        stockReserved: false,
        cancelledAt: now,
        cancellationReason: reason,
      },
      $push: { statusHistory: { status: 'cancelled', at: now, note } },
    },
    { new: false },
  );
  if (!previous) {
    throw ApiError.conflict('This order was already updated. Refresh it and try again.');
  }

  if (previous.stockReserved) {
    await releaseStock(previous.items.map((i) => ({
      productId: i.product, sku: i.sku, quantity: i.quantity,
    })));
  }
  await releaseCoupon(previous.coupon?.code);

  let fresh = await Order.findById(previous._id);

  /* A refund failure must never block the cancellation or the stock
     return. refundOrder() records a "needs manual action" note and
     leaves the order visible to the admin for a retry. */
  if (fresh?.payment.method === 'razorpay' && fresh.payment.status === 'paid') {
    const remaining = fresh.amounts.total - (fresh.payment.refundedAmount ?? 0);
    if (remaining > 0) {
      await refundOrder(fresh, { reason: reason || 'Order cancelled' });
      fresh = await Order.findById(previous._id);
    }
  }

  if (typeof order.set === 'function' && fresh) {
    order.set(fresh.toObject());
    return order;
  }
  return fresh;
}

/** Admin-side forward transition, validated against the state machine. */
export async function advanceOrder({ order, to, note = '' }) {
  const allowed = ORDER_TRANSITIONS[order.status] ?? [];
  if (!allowed.includes(to)) {
    throw ApiError.conflict(`Cannot move an order from "${order.status}" to "${to}"`);
  }

  if (to === 'cancelled') {
    return cancelOrder({ order, reason: note || 'Cancelled by store', byAdmin: true });
  }

  if (order.payment.method === 'razorpay' && order.payment.status !== 'paid') {
    throw ApiError.conflict('This online order cannot move forward until its payment is confirmed');
  }

  const updates = { status: to };
  const historyNote = note || '';
  if (to === 'shipped') updates['shipment.shippedAt'] = new Date();
  if (to === 'delivered') {
    updates['shipment.deliveredAt'] = new Date();
    if (order.payment.method === 'cod') updates['payment.status'] = 'paid';
  }

  const fresh = await Order.findOneAndUpdate(
    { _id: order._id, status: order.status },
    {
      $set: updates,
      $push: { statusHistory: { status: to, at: new Date(), note: historyNote } },
    },
    { new: true },
  );
  if (!fresh) {
    throw ApiError.conflict('This order was already updated. Refresh it and try again.');
  }

  if (typeof order.set === 'function') {
    order.set(fresh.toObject());
    return order;
  }
  return fresh;
}
