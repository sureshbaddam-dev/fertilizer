import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';

const { subscriptionService: service } = await import('../src/modules/subscription/subscription.service.js');
const { razorpayService } = await import('../src/modules/subscription/razorpay.service.js');
const { PaymentOrder } = await import('../src/modules/subscription/paymentOrder.model.js');
const { UserSubscription } = await import('../src/modules/subscription/userSubscription.model.js');
const { Coupon } = await import('../src/modules/subscription/coupon.model.js');
const { SubscriptionHistory } = await import('../src/modules/admin/models/subscriptionHistory.model.js');
const { User } = await import('../src/modules/auth/user.model.js');

const original = { ...razorpayService };
const hmac = (secret, body) => crypto.createHmac('sha256', secret).update(body).digest('hex');
let n = 0;

const newUser = () => {
  n += 1;
  return User.create({ ownerName: `Shop ${n}`, mobile: `9${String(n).padStart(9, '0')}`, email: `s${n}@example.test` });
};
const newOrder = (userId, extra = {}) => {
  n += 1;
  return PaymentOrder.create({
    userId, razorpayOrderId: `order_${n}`, planCode: '1_MONTH', planName: '1 Month', months: 1, amount: 149, ...extra,
  });
};
const payFor = (order) => `pay_for_${order.razorpayOrderId}`;
const verify = (order, { userId = order.userId, paymentId = payFor(order), signature } = {}) =>
  service.verifyAndActivateSubscription(userId, {
    razorpayOrderId: order.razorpayOrderId,
    razorpayPaymentId: paymentId,
    razorpaySignature: signature || hmac(process.env.RAZORPAY_KEY_SECRET, `${order.razorpayOrderId}|${paymentId}`),
  });
const entity = (order, extra = {}) => ({
  id: payFor(order), order_id: order.razorpayOrderId, amount: order.amount * 100, currency: 'INR', status: 'captured', ...extra,
});
const webhook = (event, payment, signature) => {
  const body = JSON.stringify({ event, payload: { payment: { entity: payment } } });
  return service.handleRazorpayWebhook(Buffer.from(body), signature || hmac(process.env.RAZORPAY_WEBHOOK_SECRET, body));
};
const monthsFrom = (from, to) => Math.round((new Date(to) - new Date(from)) / (30.44 * 86400000));
const paidMonths = async (userId) => {
  const sub = await UserSubscription.findOne({ userId }).lean();
  return sub ? monthsFrom(Date.now(), sub.expiryDate) : 0;
};
const status = (code) => (err) => err.statusCode === code;

before(() => connectTestDb());
after(closeTestDb);
beforeEach(() => {
  Object.assign(razorpayService, original, {
    getOrderPayments: async () => { throw new Error('gateway offline'); },
    getOrderDetails: async () => { throw new Error('gateway offline'); },
  });
});

test('a valid payment activates once and records one history row', async () => {
  const user = await newUser();
  const order = await newOrder(user._id);
  const sub = await verify(order);
  assert.equal(sub.status, 'ACTIVE');
  assert.equal(await paidMonths(user._id), 1);
  const saved = await PaymentOrder.findById(order._id);
  assert.deepEqual([saved.status, saved.fulfillmentState, saved.razorpayPaymentId], ['PAID', 'DONE', payFor(order)]);
  assert.equal(await SubscriptionHistory.countDocuments({ userId: user._id }), 1);
});

test('replaying two paid orders never extends the subscription', async () => {
  const user = await newUser();
  const a = await newOrder(user._id);
  const b = await newOrder(user._id);
  await verify(a);
  const { expiryDate } = await verify(b);
  for (const order of [a, b, a, b, a, a]) {
    await verify(order);
    await webhook('payment.captured', entity(order));
    await service.checkPaymentOrderStatus(user._id, order.razorpayOrderId);
  }
  const sub = await UserSubscription.findOne({ userId: user._id });
  assert.equal(sub.expiryDate.getTime(), expiryDate.getTime());
  assert.equal(await paidMonths(user._id), 2);
  assert.equal(await SubscriptionHistory.countDocuments({ userId: user._id }), 2);
});

test('replay does not re-activate a subscription an admin has revoked', async () => {
  const user = await newUser();
  const order = await newOrder(user._id);
  await verify(order);
  await UserSubscription.updateOne({ userId: user._id }, { status: 'REVOKED' });
  await verify(order);
  assert.equal((await UserSubscription.findOne({ userId: user._id })).status, 'REVOKED');
});

test("another user's order and forged signatures are refused", async () => {
  const [owner, thief] = [await newUser(), await newUser()];
  const order = await newOrder(owner._id);
  await assert.rejects(verify(order, { userId: thief._id }), status(403));
  await assert.rejects(verify(order, { signature: 'f'.repeat(64) }), status(400));
  await assert.rejects(webhook('payment.captured', entity(order), 'f'.repeat(64)), status(400));
  await assert.rejects(service.checkPaymentOrderStatus(thief._id, order.razorpayOrderId), status(404));
  await assert.rejects(
    service.verifyAndActivateSubscription(owner._id, { razorpayOrderId: { $ne: null }, razorpayPaymentId: 'x', razorpaySignature: 'x' }),
    status(400)
  );
  assert.equal(await UserSubscription.countDocuments({ userId: { $in: [owner._id, thief._id] } }), 0);
});

test('one payment ID cannot pay for a second order', async () => {
  const [user, other] = [await newUser(), await newUser()];
  const first = await newOrder(user._id);
  await verify(first);
  for (const owner of [user, other]) {
    const second = await newOrder(owner._id);
    await assert.rejects(verify(second, { paymentId: payFor(first) }), status(409));
    assert.equal((await PaymentOrder.findById(second._id)).status, 'CREATED');
  }
  assert.equal(await paidMonths(user._id), 1);
  assert.equal(await paidMonths(other._id), 0);
});

test('two orders racing with the same payment ID: only one wins', async () => {
  const user = await newUser();
  const [a, b] = [await newOrder(user._id), await newOrder(user._id)];
  const results = await Promise.allSettled([verify(a, { paymentId: 'pay_shared' }), verify(b, { paymentId: 'pay_shared' })]);
  assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find((r) => r.status === 'rejected').reason.statusCode, 409);
  assert.equal(await paidMonths(user._id), 1);
});

test('the webhook activates on its own and is idempotent', async () => {
  const user = await newUser();
  const order = await newOrder(user._id);
  await webhook('payment.captured', entity(order));
  await webhook('order.paid', entity(order));
  assert.equal(await paidMonths(user._id), 1);
  assert.equal((await UserSubscription.findOne({ userId: user._id })).activationType, 'ONLINE_PAYMENT');
});

test('wrong amount, currency or status is refused', async () => {
  const user = await newUser();
  const order = await newOrder(user._id);
  for (const bad of [{ amount: 100 }, { amount: 99999 }, { amount: undefined }, { currency: 'USD' }, { status: 'failed' }, { status: 'authorized' }]) {
    await assert.rejects(webhook('payment.captured', entity(order, bad)), status(400));
  }
  for (const bad of [{ amount: 100 }, { currency: 'USD' }, { status: 'refunded' }]) {
    razorpayService.getOrderPayments = async () => ({ items: [entity(order, bad)] });
    await assert.rejects(verify(order), status(400));
  }
  assert.equal((await PaymentOrder.findById(order._id)).status, 'CREATED');
  assert.equal(await paidMonths(user._id), 0);
});

test('webhook, browser and polling arriving together activate once', async () => {
  for (let round = 0; round < 5; round += 1) {
    const user = await newUser();
    const order = await newOrder(user._id);
    razorpayService.getOrderDetails = async () => ({ status: 'paid' });
    razorpayService.getOrderPayments = async () => ({ items: [entity(order)] });
    await Promise.all([
      verify(order), verify(order), webhook('payment.captured', entity(order)), webhook('order.paid', entity(order)),
      service.checkPaymentOrderStatus(user._id, order.razorpayOrderId),
    ]);
    assert.equal(await paidMonths(user._id), 1);
    assert.equal(await SubscriptionHistory.countDocuments({ userId: user._id }), 1);
  }
});

test('two different orders paid at the same moment both count', async () => {
  const user = await newUser();
  const orders = [await newOrder(user._id), await newOrder(user._id), await newOrder(user._id)];
  await Promise.all(orders.map((o) => verify(o)));
  assert.equal(await paidMonths(user._id), 3);
});

test('polling activates only for a captured payment', async () => {
  const user = await newUser();
  const order = await newOrder(user._id);
  razorpayService.getOrderDetails = async () => ({ status: 'paid' });
  razorpayService.getOrderPayments = async () => ({ items: [entity(order, { status: 'failed' })] });
  assert.equal((await service.checkPaymentOrderStatus(user._id, order.razorpayOrderId)).isPaid, false);
  assert.equal(await paidMonths(user._id), 0);
  razorpayService.getOrderPayments = async () => ({ items: [entity(order, { id: 'pay_x', status: 'failed' }), entity(order)] });
  assert.equal((await service.checkPaymentOrderStatus(user._id, order.razorpayOrderId)).isPaid, true);
  assert.equal(await paidMonths(user._id), 1);
});

test('a failure during activation leaves nothing half-done and can be retried', async () => {
  const user = await newUser();
  const order = await newOrder(user._id);
  const create = SubscriptionHistory.create;
  SubscriptionHistory.create = async () => { throw new Error('injected failure'); };
  try {
    await assert.rejects(verify(order), /injected failure/);
  } finally {
    SubscriptionHistory.create = create;
  }
  assert.equal((await PaymentOrder.findById(order._id)).status, 'CREATED');
  assert.equal(await paidMonths(user._id), 0);
  await verify(order);
  assert.equal(await paidMonths(user._id), 1);
});

test('without transactions an interrupted activation resumes without extending twice', async () => {
  const startSession = mongoose.startSession;
  mongoose.startSession = async () => ({
    withTransaction: async () => { throw new Error('Transaction numbers are only allowed on a replica set member or mongos'); },
    endSession: async () => {},
  });
  const create = SubscriptionHistory.create;
  const update = UserSubscription.create;
  try {
    const user = await newUser();
    const order = await newOrder(user._id);
    UserSubscription.create = async () => { throw new Error('stopped before activation'); };
    await assert.rejects(verify(order), /stopped before activation/);
    UserSubscription.create = update;
    SubscriptionHistory.create = async () => { throw new Error('stopped after activation'); };
    await assert.rejects(verify(order), /stopped after activation/);
    SubscriptionHistory.create = create;
    assert.equal((await PaymentOrder.findById(order._id)).fulfillmentState, 'PENDING');
    const result = await service.checkPaymentOrderStatus(user._id, order.razorpayOrderId);
    assert.equal(result.isPaid, true);
    await Promise.all([verify(order), verify(order)]);
    assert.equal(await paidMonths(user._id), 1);
    assert.equal((await PaymentOrder.findById(order._id)).fulfillmentState, 'DONE');
  } finally {
    mongoose.startSession = startSession;
    SubscriptionHistory.create = create;
    UserSubscription.create = update;
  }
});

test('orders paid before this fix cannot be replayed', async () => {
  const user = await newUser();
  const expiryDate = new Date(Date.now() + 20 * 86400000);
  const old = [await newOrder(user._id), await newOrder(user._id)];
  await PaymentOrder.collection.updateMany(
    { _id: { $in: old.map((o) => o._id) } },
    { $set: { status: 'PAID', paidAt: new Date() }, $unset: { fulfilledAt: '' } }
  );
  await UserSubscription.create({ userId: user._id, planCode: '1_MONTH', planName: '1 Month', expiryDate, razorpayOrderId: old[1].razorpayOrderId });
  await UserSubscription.collection.updateOne({ userId: user._id }, { $unset: { appliedOrderIds: '' } });
  for (const order of [...old, ...old]) {
    await verify(order);
    await webhook('payment.captured', entity(order));
  }
  assert.equal((await UserSubscription.findOne({ userId: user._id })).expiryDate.getTime(), expiryDate.getTime());
  // A genuine new payment still renews the old record
  await verify(await newOrder(user._id));
  assert.equal(monthsFrom(expiryDate, (await UserSubscription.findOne({ userId: user._id })).expiryDate), 1);
});

test('a failed attempt followed by a successful one activates; coupon is counted once', async () => {
  const user = await newUser();
  await Coupon.create({ code: 'SAVE', discountType: 'FLAT', discountValue: 1, maxUses: 5, usedCount: 1, isActive: true });
  const order = await newOrder(user._id, { couponCode: 'SAVE', couponReserved: true });
  await webhook('payment.failed', entity(order, { id: 'pay_failed', status: 'failed' }));
  assert.equal((await Coupon.findOne({ code: 'SAVE' })).usedCount, 0);
  await webhook('payment.captured', entity(order));
  await verify(order);
  await webhook('payment.failed', entity(order, { id: 'pay_failed', status: 'failed' }));
  assert.equal((await PaymentOrder.findById(order._id)).status, 'PAID');
  assert.equal((await Coupon.findOne({ code: 'SAVE' })).usedCount, 1);
  assert.equal(await paidMonths(user._id), 1);
});

test('order creation refuses a gateway order with a different amount', async () => {
  const user = await newUser();
  const plan = (await service.getAllPlans())[0];
  razorpayService.createOrder = async () => ({ orderId: 'order_bad', amount: 100, currency: 'INR', keyId: 'k' });
  await assert.rejects(service.createRazorpayOrder(user._id, { planCode: plan.code }), status(503));
  assert.equal(await PaymentOrder.countDocuments({ razorpayOrderId: 'order_bad' }), 0);
  razorpayService.createOrder = async ({ amountInRupees }) => ({ orderId: 'order_ok', amount: amountInRupees * 100, currency: 'INR', keyId: 'k' });
  assert.equal((await service.createRazorpayOrder(user._id, { planCode: plan.code })).orderId, 'order_ok');
});
