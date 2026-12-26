/**
 * Suite — money, stock and webhook hardening.
 *
 * These are the boundary cases that only show up under concurrency or
 * out-of-order gateway events: double checkout, double cancel, coupon
 * limits, late capture, partial refunds, refund failure and webhook retry.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

vi.mock('../../src/config/razorpay.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, getRazorpay: vi.fn() };
});

import { connectTestDb, clearTestDb, disconnectTestDb } from '../helpers/db.js';
import {
  buildBrand, buildProduct, buildUser, buildCoupon, resetFactories,
} from '../helpers/factory.js';
import Brand from '../../src/models/Brand.js';
import Product from '../../src/models/Product.js';
import User from '../../src/models/User.js';
import Cart from '../../src/models/Cart.js';
import Coupon from '../../src/models/Coupon.js';
import Order from '../../src/models/Order.js';
import WebhookEvent from '../../src/models/WebhookEvent.js';
import { getRazorpay, toPaise } from '../../src/config/razorpay.js';
import { SERVICEABILITY } from '../../src/config/commerce.js';
import {
  placeOrder, cancelOrder, advanceOrder,
} from '../../src/services/order.service.js';
import {
  markPaid, refundOrder, handleWebhookEvent,
} from '../../src/services/payment.service.js';

async function createCart({ user, product, quantity = 2, couponCode = null, priceAtAdd = null }) {
  const variant = product.variants[0];
  await Cart.create({
    user: user._id,
    items: [{
      product: product._id,
      sku: variant.sku,
      quantity,
      priceAtAdd: priceAtAdd ?? variant.price,
    }],
    couponCode,
  });
  return variant;
}

async function setup({ coupon = null, quantity = 2 } = {}) {
  const brand = await Brand.create(buildBrand());
  const product = await Product.create(buildProduct(brand._id, brand.name));
  const user = await User.create(buildUser());
  if (coupon) await Coupon.create(coupon);
  const variant = await createCart({
    user, product, quantity, couponCode: coupon?.code ?? null,
  });
  return {
    brand, product, user, variant, addressId: user.addresses[0]._id,
  };
}

const stockOf = async (productId, sku) =>
  (await Product.findById(productId).lean()).variants.find((v) => v.sku === sku).stock;

async function onlineOrder(gatewayId) {
  const ctx = await setup({ quantity: 1 });
  const order = await placeOrder({
    user: ctx.user, addressId: ctx.addressId, paymentMethod: 'razorpay',
  });
  await Order.updateOne(
    { _id: order._id },
    { $set: { 'payment.razorpayOrderId': gatewayId } },
  );
  return { ...ctx, order };
}

const refundProcessed = ({ eventId, gatewayId, paymentId, refundId, amountPaise }) => ({
  eventId,
  event: 'refund.processed',
  payload: {
    payment: { entity: { id: paymentId, order_id: gatewayId, amount: amountPaise, currency: 'INR' } },
    refund: { entity: { id: refundId, payment_id: paymentId, amount: amountPaise } },
  },
});

let refundMock;

describe('Money and stock hardening', () => {
  beforeAll(connectTestDb);
  afterAll(disconnectTestDb);
  beforeEach(async () => {
    await clearTestDb();
    resetFactories();
    refundMock = vi.fn();
    getRazorpay.mockReturnValue({ payments: { refund: refundMock } });
  });

  it('parallel cancels release stock exactly once', async () => {
    const { product, user, variant, addressId } = await setup({ quantity: 2 });
    const initialStock = variant.stock;
    const order = await placeOrder({ user, addressId, paymentMethod: 'cod' });
    expect(await stockOf(product._id, variant.sku)).toBe(initialStock - 2);

    const results = await Promise.allSettled([
      cancelOrder({ order, reason: 'double tap' }),
      cancelOrder({ order, reason: 'double tap' }),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(await stockOf(product._id, variant.sku)).toBe(initialStock);
  });

  it('a capped coupon can be claimed by only one of two parallel checkouts', async () => {
    const brand = await Brand.create(buildBrand());
    const product = await Product.create(buildProduct(brand._id, brand.name));
    const coupon = await Coupon.create(buildCoupon({ usageLimit: 1, value: 10 }));
    const a = await User.create(buildUser({ email: 'a@example.com' }));
    const b = await User.create(buildUser({ email: 'b@example.com' }));
    await createCart({ user: a, product, quantity: 1, couponCode: coupon.code });
    await createCart({ user: b, product, quantity: 1, couponCode: coupon.code });

    const results = await Promise.allSettled([
      placeOrder({ user: a, addressId: a.addresses[0]._id, paymentMethod: 'cod' }),
      placeOrder({ user: b, addressId: b.addresses[0]._id, paymentMethod: 'cod' }),
    ]);

    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect((await Coupon.findById(coupon._id).lean()).usedCount).toBe(1);
    expect((await Order.countDocuments({ coupon: { $exists: true } }))).toBe(1);
    // One bottle was sold; the failed checkout must not have taken the second.
    expect(await stockOf(product._id, product.variants[0].sku)).toBe(product.variants[0].stock - 1);
  });

  it('a retried checkout with the same Idempotency-Key creates one order', async () => {
    const { product, user, variant, addressId } = await setup({ quantity: 1 });
    const initialStock = variant.stock;
    const key = 'checkout-retry-0001';

    const [a, b] = await Promise.all([
      placeOrder({ user, addressId, paymentMethod: 'cod', idempotencyKey: key }),
      placeOrder({ user, addressId, paymentMethod: 'cod', idempotencyKey: key }),
    ]);

    expect(a.orderNumber).toBe(b.orderNumber);
    expect(await Order.countDocuments({ user: user._id })).toBe(1);
    expect(await stockOf(product._id, variant.sku)).toBe(initialStock - 1);
  });

  it('rejects a blocked pincode even when the API is called directly', async () => {
    const { product, user, variant, addressId } = await setup({ quantity: 1 });
    SERVICEABILITY.blockedPrefixes.push('110');
    try {
      await expect(placeOrder({ user, addressId, paymentMethod: 'cod' }))
        .rejects.toThrow(/do not deliver/i);
      expect(await Order.countDocuments()).toBe(0);
      expect(await stockOf(product._id, variant.sku)).toBe(variant.stock);
    } finally {
      SERVICEABILITY.blockedPrefixes.pop();
    }
  });

  it('will not move an unpaid online order forward', async () => {
    const { order } = await onlineOrder('order_UNPAID');
    await expect(advanceOrder({ order, to: 'confirmed' }))
      .rejects.toMatchObject({ statusCode: 409 });
    expect((await Order.findById(order._id).lean()).status).toBe('pending');
  });

  it('capture after cancellation records the payment and auto-refunds it', async () => {
    const { order, product, variant } = await onlineOrder('order_LATE');
    await cancelOrder({ order, reason: 'customer changed mind' });
    expect(await stockOf(product._id, variant.sku)).toBe(variant.stock);

    const total = (await Order.findById(order._id).lean()).amounts.total;
    refundMock.mockResolvedValue({ id: 'rfnd_LATE' });

    const result = await markPaid(order, { paymentId: 'pay_LATE', source: 'webhook' });
    expect(result.latePayment).toBe(true);
    expect(result.refunded).toBe(true);
    expect(refundMock).toHaveBeenCalledWith('pay_LATE', expect.objectContaining({
      amount: toPaise(total),
    }));

    let saved = await Order.findById(order._id).lean();
    expect(saved.status).toBe('cancelled');
    expect(saved.payment.status).toBe('paid');
    expect(saved.payment.refundedAmount).toBe(total);
    expect(saved.payment.refunds[0]).toMatchObject({
      refundId: 'rfnd_LATE', amount: total, status: 'initiated',
    });

    const webhook = await handleWebhookEvent(refundProcessed({
      eventId: 'evt_rfnd_LATE',
      gatewayId: 'order_LATE',
      paymentId: 'pay_LATE',
      refundId: 'rfnd_LATE',
      amountPaise: toPaise(total),
    }));
    expect(webhook.handled).toBe(true);

    saved = await Order.findById(order._id).lean();
    expect(saved.payment.status).toBe('refunded');
    expect(saved.payment.refunds[0].status).toBe('processed');
  });

  it('will not flip a refunded order back to failed or paid', async () => {
    const { order } = await onlineOrder('order_TERMINAL');
    const paid = await markPaid(order, { paymentId: 'pay_TERMINAL', source: 'callback' });
    const total = paid.order.amounts.total;
    refundMock.mockResolvedValue({ id: 'rfnd_TERMINAL' });
    expect((await refundOrder(paid.order)).refunded).toBe(true);

    await handleWebhookEvent({
      eventId: 'evt_rfnd_TERMINAL',
      event: 'refund.processed',
      payload: {
        payment: { entity: { id: 'pay_TERMINAL', order_id: 'order_TERMINAL', amount: toPaise(total), currency: 'INR' } },
        refund: { entity: { id: 'rfnd_TERMINAL', payment_id: 'pay_TERMINAL', amount: toPaise(total) } },
      },
    });

    const failed = await handleWebhookEvent({
      eventId: 'evt_late_failed',
      event: 'payment.failed',
      payload: { payment: { entity: { id: 'pay_TERMINAL', order_id: 'order_TERMINAL', error_description: 'late failure' } } },
    });
    expect(failed.changed).toBe(false);
    expect((await Order.findById(order._id).lean()).payment.status).toBe('refunded');
  });

  it('tracks partial refunds and blocks over-refunding', async () => {
    const { order } = await onlineOrder('order_PARTIAL');
    const paid = await markPaid(order, { paymentId: 'pay_PARTIAL', source: 'callback' });
    const total = paid.order.amounts.total;
    refundMock.mockResolvedValueOnce({ id: 'rfnd_1' });

    const first = await refundOrder(paid.order, { amount: 400, reason: 'partial' });
    expect(first.refunded).toBe(true);
    expect(first.fullyRefunded).toBe(false);

    let saved = await Order.findById(order._id).lean();
    expect(saved.payment.status).toBe('paid');
    expect(saved.payment.refundedAmount).toBe(400);

    const tooMuch = await refundOrder(saved, { amount: total });
    expect(tooMuch.refunded).toBe(false);
    expect(tooMuch.reason).toMatch(/exceeds/i);
    expect(refundMock).toHaveBeenCalledTimes(1);

    await handleWebhookEvent(refundProcessed({
      eventId: 'evt_partial_1', gatewayId: 'order_PARTIAL', paymentId: 'pay_PARTIAL',
      refundId: 'rfnd_1', amountPaise: 40000,
    }));
    saved = await Order.findById(order._id).lean();
    expect(saved.payment.refunds[0].status).toBe('processed');
    expect(saved.payment.status).toBe('paid');       // still partially refunded

    refundMock.mockResolvedValueOnce({ id: 'rfnd_2' });
    const second = await refundOrder(saved, { amount: total - 400, reason: 'rest' });
    expect(second.refunded).toBe(true);
    expect(second.fullyRefunded).toBe(true);

    await handleWebhookEvent(refundProcessed({
      eventId: 'evt_partial_2', gatewayId: 'order_PARTIAL', paymentId: 'pay_PARTIAL',
      refundId: 'rfnd_2', amountPaise: toPaise(total - 400),
    }));
    saved = await Order.findById(order._id).lean();
    expect(saved.payment.refundedAmount).toBe(total);
    expect(saved.payment.status).toBe('refunded');
  });

  it('restores the refundable balance when a gateway refund fails', async () => {
    const { order } = await onlineOrder('order_RFAIL');
    const paid = await markPaid(order, { paymentId: 'pay_RFAIL', source: 'callback' });
    const total = paid.order.amounts.total;
    refundMock.mockResolvedValueOnce({ id: 'rfnd_FAIL' });

    const result = await refundOrder(paid.order, { amount: 250 });
    expect(result.refunded).toBe(true);
    expect((await Order.findById(order._id).lean()).payment.refundedAmount).toBe(250);

    const failed = await handleWebhookEvent({
      eventId: 'evt_rfnd_failed',
      event: 'refund.failed',
      payload: {
        payment: { entity: { id: 'pay_RFAIL', order_id: 'order_RFAIL', amount: toPaise(total), currency: 'INR' } },
        refund: { entity: { id: 'rfnd_FAIL', payment_id: 'pay_RFAIL', amount: 25000, error_description: 'bank rejected' } },
      },
    });
    expect(failed.handled).toBe(true);

    const saved = await Order.findById(order._id).lean();
    expect(saved.payment.refundedAmount).toBe(0);
    expect(saved.payment.refunds[0].status).toBe('failed');
    expect(saved.payment.status).toBe('paid');

    refundMock.mockResolvedValueOnce({ id: 'rfnd_RETRY' });
    const retry = await refundOrder(saved, { amount: total });
    expect(retry.refunded).toBe(true);
  });

  it('allows only one refund in flight at a time', async () => {
    const { order } = await onlineOrder('order_RACE');
    const paid = await markPaid(order, { paymentId: 'pay_RACE', source: 'callback' });
    refundMock.mockImplementation(async () => {
      await new Promise((resolve) => { setTimeout(resolve, 40); });
      return { id: 'rfnd_RACE' };
    });

    const results = await Promise.all([
      refundOrder(paid.order, { amount: 100 }),
      refundOrder(paid.order, { amount: 100 }),
    ]);

    expect(results.filter((r) => r.refunded)).toHaveLength(1);
    expect(refundMock).toHaveBeenCalledTimes(1);
  });

  it('ignores a captured webhook whose amount or currency does not match', async () => {
    const { order } = await onlineOrder('order_MISMATCH');
    const wrong = await handleWebhookEvent({
      eventId: 'evt_mismatch',
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_BAD', order_id: 'order_MISMATCH', amount: 100, currency: 'INR' } } },
    });
    expect(wrong.ignored).toBe(true);
    expect((await Order.findById(order._id).lean()).payment.status).toBe('pending');
  });

  it('lets Razorpay retry a webhook after a transient processing failure', async () => {
    const { order } = await onlineOrder('order_RETRY');
    const total = order.amounts.total;
    const event = {
      eventId: 'evt_RETRY',
      event: 'payment.captured',
      payload: {
        payment: { entity: { id: 'pay_RETRY', order_id: 'order_RETRY', amount: toPaise(total), currency: 'INR' } },
      },
    };

    const spy = vi.spyOn(Order, 'findOneAndUpdate').mockRejectedValueOnce(new Error('transient db error'));
    await expect(handleWebhookEvent(event)).rejects.toThrow('transient db error');
    spy.mockRestore();

    const failed = await WebhookEvent.findOne({ eventId: 'evt_RETRY' }).lean();
    expect(failed.status).toBe('failed');
    expect((await Order.findById(order._id).lean()).payment.status).toBe('pending');

    const retry = await handleWebhookEvent(event);
    expect(retry.handled).toBe(true);
    expect((await Order.findById(order._id).lean()).payment.status).toBe('paid');
    expect((await WebhookEvent.findOne({ eventId: 'evt_RETRY' }).lean()).status).toBe('processed');
  });
});
