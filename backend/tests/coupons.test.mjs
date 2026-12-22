import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { connectTestDb, closeTestDb } from './helpers/testEnv.mjs';

const { startServer } = await import('./helpers/http.mjs');
const { adminAs } = await import('./helpers/adminClient.mjs');
const { subscriptionService: service } = await import('../src/modules/subscription/subscription.service.js');
const { couponService, computeCouponDiscount, COUPON_RESERVATION_TTL_MS } = await import('../src/modules/subscription/coupon.service.js');
const { razorpayService } = await import('../src/modules/subscription/razorpay.service.js');
const { PaymentOrder } = await import('../src/modules/subscription/paymentOrder.model.js');
const { Coupon } = await import('../src/modules/subscription/coupon.model.js');
const { CouponUserUsage } = await import('../src/modules/subscription/couponUserUsage.model.js');
const { CouponRedemption } = await import('../src/modules/subscription/couponRedemption.model.js');
const { UserSubscription } = await import('../src/modules/subscription/userSubscription.model.js');
const { AdminAuditLog } = await import('../src/modules/admin/models/adminAuditLog.model.js');
const { User } = await import('../src/modules/auth/user.model.js');

const original = { ...razorpayService };
const hmac = (secret, body) => crypto.createHmac('sha256', secret).update(body).digest('hex');
const status = (code, pattern) => (err) => err.statusCode === code && (!pattern || pattern.test(err.message));
let n = 0;
let gatewayOrders = [];

const newShop = () => {
  n += 1;
  return User.create({ ownerName: `Coupon Shop ${n}`, mobile: `8${String(n).padStart(9, '0')}`, email: `c${n}@example.test` });
};
const coupon = (fields) => Coupon.create({ discountType: 'PERCENTAGE', discountValue: 10, isActive: true, ...fields });
const plans = async () => Object.fromEntries((await service.getAllPlans()).map((p) => [p.code, p]));
const checkout = (user, planCode, couponCode, extra = {}) =>
  service.createRazorpayOrder(user._id, { planCode, couponCode, ...extra });
const payload = (event, order, extra = {}) => JSON.stringify({
  event,
  payload: { payment: { entity: { id: `pay_${order.orderId || order.razorpayOrderId}`, order_id: order.orderId || order.razorpayOrderId, amount: order.amount, currency: 'INR', status: 'captured', ...extra } } },
});
const webhook = (body) => service.handleRazorpayWebhook(Buffer.from(body), hmac(process.env.RAZORPAY_WEBHOOK_SECRET, body));
const usage = async (couponDoc, user) => (await CouponUserUsage.findOne({ couponId: couponDoc._id, userId: user._id }).lean())?.usedCount || 0;
const used = async (code) => (await Coupon.findOne({ code }).lean()).usedCount;

let server;
before(async () => {
  await connectTestDb();
  server = await startServer();
});
after(async () => { await server.close(); await closeTestDb(); });
beforeEach(() => {
  gatewayOrders = [];
  Object.assign(razorpayService, original, {
    // Local stand-in for Razorpay: records what amount the server asked for
    createOrder: async ({ amountInRupees, notes }) => {
      n += 1;
      const order = { orderId: `order_c${n}`, amount: Math.round(amountInRupees * 100), currency: 'INR', keyId: 'rzp_test_local', notes };
      gatewayOrders.push(order);
      return order;
    },
    getOrderPayments: async () => { throw new Error('gateway offline'); },
    getOrderDetails: async () => { throw new Error('gateway offline'); },
  });
});

test('discount maths: percentage cap, fixed amount, and a payable amount of at least 1 rupee', () => {
  assert.deepEqual(computeCouponDiscount({ discountType: 'PERCENTAGE', discountValue: 20 }, 399), { originalAmount: 399, discountAmount: 80, finalAmount: 319 });
  assert.deepEqual(computeCouponDiscount({ discountType: 'PERCENTAGE', discountValue: 50, maxDiscountAmount: 100 }, 699), { originalAmount: 699, discountAmount: 100, finalAmount: 599 });
  assert.deepEqual(computeCouponDiscount({ discountType: 'FLAT', discountValue: 50 }, 149), { originalAmount: 149, discountAmount: 50, finalAmount: 99 });
  assert.deepEqual(computeCouponDiscount({ discountType: 'FLAT', discountValue: 500 }, 149), { originalAmount: 149, discountAmount: 148, finalAmount: 1 });
  assert.deepEqual(computeCouponDiscount({ discountType: 'PERCENTAGE', discountValue: 100 }, 149), { originalAmount: 149, discountAmount: 148, finalAmount: 1 });
});

test('the server prices the plan itself; prices and discounts sent by the browser are ignored', async () => {
  const shop = await newShop();
  const p = await plans();
  await coupon({ code: 'TWENTY', discountValue: 20, maxDiscountAmount: 100 });

  const quote = await service.validateCoupon(shop._id, { code: ' twenty ', planCode: '3_MONTHS', price: 1 });
  assert.equal(quote.originalAmount, p['3_MONTHS'].price);
  assert.equal(quote.discountAmount, Math.round(p['3_MONTHS'].price * 0.2));
  assert.equal(quote.finalAmount, p['3_MONTHS'].price - quote.discountAmount);
  assert.equal(quote.coupon.code, 'TWENTY');
  assert.equal(quote.coupon.usedCount, undefined, 'shops do not see usage counters');

  // The 6-month plan hits the 100 rupee cap
  assert.equal((await service.validateCoupon(shop._id, { code: 'TWENTY', planCode: '6_MONTHS' })).discountAmount, 100);

  // Order: the Razorpay amount is the server's discounted amount, whatever the body claims
  const order = await checkout(shop, '3_MONTHS', 'TWENTY', { amount: 1, finalAmount: 1, discountAmount: 999, price: 1 });
  assert.equal(order.finalAmount, quote.finalAmount);
  assert.equal(gatewayOrders.at(-1).amount, Math.round(quote.finalAmount * 100));
  assert.equal(gatewayOrders.at(-1).notes.couponCode, 'TWENTY');
  const saved = await PaymentOrder.findOne({ razorpayOrderId: order.orderId }).lean();
  assert.equal(saved.amount, quote.finalAmount);
  assert.equal(saved.originalAmount, p['3_MONTHS'].price);
  assert.equal(saved.discountAmount, quote.discountAmount);
  assert.equal(saved.couponReserved, true);
  assert.equal(saved.couponUserReserved, true);

  // Old website builds send only a price: it must match a real plan
  assert.equal((await service.validateCoupon(shop._id, { code: 'TWENTY', price: p['1_MONTH'].price })).planCode, '1_MONTH');
  await assert.rejects(service.validateCoupon(shop._id, { code: 'TWENTY', price: 5 }), status(400, /Select a subscription plan/));
  await assert.rejects(service.validateCoupon(shop._id, { code: 'TWENTY', planCode: 'NOPE' }), status(400, /valid subscription plan/));
  await assert.rejects(checkout(shop, '1_MONTH', { $gt: '' }), status(400, /must be text/));
});

test('expired, inactive, not-yet-started, wrong-plan and below-minimum coupons are refused with clear messages', async () => {
  const shop = await newShop();
  const day = 86400000;
  await coupon({ code: 'OLD', validUntil: new Date(Date.now() - day) });
  await coupon({ code: 'OFF', isActive: false });
  await coupon({ code: 'LATER', startsAt: new Date(Date.now() + day) });
  await coupon({ code: 'LONGONLY', applicablePlanCodes: ['6_MONTHS', '12_MONTHS'] });
  await coupon({ code: 'BIGBUY', minAmount: 500 });

  const tries = [['OLD', /expired/], ['OFF', /not valid/], ['LATER', /not active yet/], ['LONGONLY', /cannot be used with the 1 Month plan/], ['BIGBUY', /at least ₹500/], ['MISSING', /not valid/]];
  for (const [code, message] of tries) {
    await assert.rejects(service.validateCoupon(shop._id, { code, planCode: '1_MONTH' }), status(400, message), code);
    await assert.rejects(checkout(shop, '1_MONTH', code), status(400, message), code);
  }
  assert.equal((await service.validateCoupon(shop._id, { code: 'LONGONLY', planCode: '6_MONTHS' })).planCode, '6_MONTHS');
  assert.equal(gatewayOrders.length, 0, 'no Razorpay order for a refused coupon');
  assert.equal(await PaymentOrder.countDocuments({ couponCode: { $in: ['OLD', 'OFF', 'LATER', 'BIGBUY'] } }), 0);
  for (const code of ['OLD', 'OFF', 'LATER', 'LONGONLY', 'BIGBUY']) assert.equal(await used(code), 0, code);
});

test('concurrent checkouts cannot pass the total limit or the per-shop limit', async () => {
  const shops = await Promise.all(Array.from({ length: 8 }, newShop));
  await coupon({ code: 'ONLYTWO', maxUses: 2 });
  const results = await Promise.allSettled(shops.map((s) => checkout(s, '1_MONTH', 'ONLYTWO')));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 2);
  for (const r of results.filter((x) => x.status === 'rejected')) assert.match(r.reason.message, /usage limit/);
  assert.equal(await used('ONLYTWO'), 2);
  assert.equal(gatewayOrders.length, 2);

  const one = await coupon({ code: 'ONCEEACH', perUserLimit: 1 });
  const shop = await newShop();
  const same = await Promise.allSettled(Array.from({ length: 6 }, () => checkout(shop, '1_MONTH', 'ONCEEACH')));
  assert.equal(same.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(await usage(one, shop), 1);
  assert.equal(await used('ONCEEACH'), 1);
  assert.equal(await PaymentOrder.countDocuments({ couponCode: 'ONCEEACH', couponReserved: true }), 1);
});

test('an abandoned checkout does not use up the coupon', async () => {
  const shop = await newShop();
  const other = await newShop();
  const c = await coupon({ code: 'RETRY', maxUses: 1, perUserLimit: 1 });

  const first = await checkout(shop, '1_MONTH', 'RETRY');
  // The shop closes Razorpay and tries again: the new checkout replaces the old one
  const second = await checkout(shop, '3_MONTHS', 'RETRY');
  assert.equal(await used('RETRY'), 1);
  assert.equal(await usage(c, shop), 1);
  assert.equal((await PaymentOrder.findOne({ razorpayOrderId: first.orderId })).couponReserved, false);
  assert.equal((await PaymentOrder.findOne({ razorpayOrderId: second.orderId })).couponReserved, true);

  // Another shop is blocked while the checkout is open...
  await assert.rejects(checkout(other, '1_MONTH', 'RETRY'), status(400, /usage limit/));
  // ...and gets the use once the checkout is older than the reservation time
  await PaymentOrder.collection.updateOne({ razorpayOrderId: second.orderId }, { $set: { createdAt: new Date(Date.now() - COUPON_RESERVATION_TTL_MS - 1000) } });
  await checkout(other, '1_MONTH', 'RETRY');
  assert.equal(await used('RETRY'), 1);
  assert.equal(await usage(c, shop), 0);
  assert.equal(await usage(c, other), 1);
});

test('a failed payment gives the use back; a later success counts it once and records one redemption', async () => {
  const shop = await newShop();
  const c = await coupon({ code: 'FAILOK', discountType: 'FLAT', discountValue: 30, maxUses: 5, perUserLimit: 1 });
  const order = await checkout(shop, '1_MONTH', 'FAILOK');

  await webhook(payload('payment.failed', order, { id: 'pay_failed_1', status: 'failed' }));
  assert.equal(await used('FAILOK'), 0);
  assert.equal(await usage(c, shop), 0);
  const failed = await PaymentOrder.findOne({ razorpayOrderId: order.orderId }).lean();
  assert.equal(failed.status, 'FAILED');
  // A repeated failure event releases nothing more
  await webhook(payload('payment.failed', order, { id: 'pay_failed_2', status: 'failed' }));
  assert.equal(await used('FAILOK'), 0);

  // The customer retries on the same Razorpay order and pays
  const captured = payload('payment.captured', order);
  await webhook(captured);
  await webhook(captured);
  const paymentId = `pay_${order.orderId}`;
  await service.verifyAndActivateSubscription(shop._id, {
    razorpayOrderId: order.orderId,
    razorpayPaymentId: paymentId,
    razorpaySignature: hmac(process.env.RAZORPAY_KEY_SECRET, `${order.orderId}|${paymentId}`),
  });
  assert.equal(await used('FAILOK'), 1);
  assert.equal(await usage(c, shop), 1);
  const redemptions = await CouponRedemption.find({ code: 'FAILOK' }).lean();
  assert.equal(redemptions.length, 1);
  const sub = await UserSubscription.findOne({ userId: shop._id }).lean();
  assert.equal(String(redemptions[0].subscriptionId), String(sub._id));
  assert.equal(redemptions[0].finalAmount, order.finalAmount);
  assert.equal(redemptions[0].discountAmount, 30);
  assert.equal(sub.couponCode, 'FAILOK');

  // The per-shop limit is now used up for good
  await assert.rejects(service.validateCoupon(shop._id, { code: 'FAILOK', planCode: '1_MONTH' }), status(400, /maximum number of times/));
  await assert.rejects(checkout(shop, '1_MONTH', 'FAILOK'), status(400, /maximum number of times/));
});

test('a normal paid checkout keeps its reservation as the redemption', async () => {
  const shop = await newShop();
  const c = await coupon({ code: 'PAIDNOW', maxUses: 3 });
  const order = await checkout(shop, '1_MONTH', 'PAIDNOW');
  await webhook(payload('payment.captured', order));
  assert.equal(await used('PAIDNOW'), 1);
  assert.equal(await usage(c, shop), 1);
  assert.equal(await CouponRedemption.countDocuments({ code: 'PAIDNOW' }), 1);
  // A paid order can no longer be released
  assert.equal(await service.releaseOrderCouponReservation({ razorpayOrderId: order.orderId }), false);
  assert.equal(await used('PAIDNOW'), 1);
});

test('the gateway refusing the order rolls the reservation back', async () => {
  const shop = await newShop();
  const c = await coupon({ code: 'ROLLBACK', maxUses: 1, perUserLimit: 1 });
  razorpayService.createOrder = async () => { throw Object.assign(new Error('gateway down'), { statusCode: 503 }); };
  await assert.rejects(checkout(shop, '1_MONTH', 'ROLLBACK'));
  assert.equal(await used('ROLLBACK'), 0);
  assert.equal(await usage(c, shop), 0);
});

// ---- Admin API ----

test('admin coupon API: roles, validation, edits, deactivation, filters and usage history', async () => {
  const [superAdmin, finance, support] = [
    await adminAs(server, 'super_admin', 1), await adminAs(server, 'finance_admin', 2), await adminAs(server, 'support_admin', 3),
  ];
  const shop = await newShop();
  const merchant = await server.signIn(shop);

  // Shops and support admins cannot manage coupons
  assert.equal((await merchant('GET', '/subscriptions/admin/coupons')).status, 401);
  assert.equal((await support('GET', '/subscriptions/admin/coupons')).status, 403);
  assert.equal((await support('POST', '/subscriptions/admin/coupons', { code: 'NOPE1', discountType: 'FLAT', discountValue: 5 })).status, 403);

  const bad = [
    [{ code: 'x', discountType: 'FLAT', discountValue: 5 }, /3–30 characters/],
    [{ code: 'BAD1', discountType: 'OTHER', discountValue: 5 }, /percentage or fixed/],
    [{ code: 'BAD2', discountType: 'PERCENTAGE', discountValue: 120 }, /more than 100%/],
    [{ code: 'BAD3', discountType: 'FLAT', discountValue: 0 }, /greater than 0/],
    [{ code: 'BAD4', discountType: 'FLAT', discountValue: 50, maxDiscountAmount: 10 }, /only to percentage/],
    [{ code: 'BAD5', discountType: 'FLAT', discountValue: 5, maxUses: 1.5 }, /whole number/],
    [{ code: 'BAD6', discountType: 'FLAT', discountValue: 5, startsAt: '2026-12-10', validUntil: '2026-12-01' }, /after the start date/],
    [{ code: 'BAD7', discountType: 'FLAT', discountValue: 5, applicablePlanCodes: ['FOREVER'] }, /Unknown plan code/],
    [{ code: 'BAD8', discountType: 'FLAT', discountValue: 5, validUntil: 'soon' }, /not a valid date/],
  ];
  for (const [body, message] of bad) {
    const res = await finance('POST', '/subscriptions/admin/coupons', body);
    assert.equal(res.status, 400, body.code);
    assert.match(res.json.message, message, body.code);
  }

  const created = await finance('POST', '/subscriptions/admin/coupons', {
    code: 'diwali-25', description: 'Festival offer', discountType: 'PERCENTAGE', discountValue: 25, maxDiscountAmount: 150,
    minAmount: 300, maxUses: 50, perUserLimit: 1, applicablePlanCodes: ['3_months', '6_MONTHS'], validUntil: '2027-01-31T23:59:59.000Z',
  });
  assert.equal(created.status, 201, created.text);
  const c = created.data.coupon;
  assert.equal(c.code, 'DIWALI-25');
  assert.deepEqual(c.applicablePlanCodes, ['3_MONTHS', '6_MONTHS']);
  assert.equal(c.state, 'ACTIVE');
  assert.equal((await finance('POST', '/subscriptions/admin/coupons', { code: 'DIWALI-25', discountType: 'FLAT', discountValue: 5 })).status, 409);

  // Edits: code is fixed; the limit cannot drop below uses already made
  assert.match((await superAdmin('PATCH', `/subscriptions/admin/coupons/${c._id}`, { code: 'OTHER' })).json.message, /cannot be changed/);
  const edited = await superAdmin('PATCH', `/subscriptions/admin/coupons/${c._id}`, { discountValue: 30, description: 'Bigger offer' });
  assert.equal(edited.status, 200, edited.text);
  assert.equal(edited.data.coupon.discountValue, 30);
  assert.equal(edited.data.coupon.maxDiscountAmount, 150);

  // The shop uses it, so it shows in the usage history
  const order = await merchant('POST', '/subscriptions/create-razorpay-order', { planCode: '3_MONTHS', couponCode: 'DIWALI-25' });
  assert.equal(order.status, 201, order.text);
  await Coupon.updateOne({ _id: c._id }, { $set: { usedCount: 1 } });
  assert.match((await superAdmin('PATCH', `/subscriptions/admin/coupons/${c._id}`, { maxUses: 0 })).json.message, /at least 1/);

  const detail = await finance('GET', `/subscriptions/admin/coupons/${c._id}`);
  assert.equal(detail.data.stats.pendingCheckouts, 1);
  const history = await finance('GET', `/subscriptions/admin/coupons/${c._id}/usage`);
  assert.equal(history.status, 200);
  assert.equal(history.data.usage.length, 1);
  assert.equal(history.data.usage[0].ownerName, shop.ownerName);
  assert.equal(history.data.usage[0].status, 'CREATED');
  assert.equal(history.data.usage[0].finalAmount + history.data.usage[0].discountAmount, history.data.usage[0].originalAmount);
  assert.ok(!history.text.includes('razorpaySignature'));

  // Deactivate: list filters follow, and the shop is refused
  const off = await finance('PATCH', `/subscriptions/admin/coupons/${c._id}/status`, { isActive: false });
  assert.equal(off.status, 200);
  assert.equal(off.data.coupon.state, 'INACTIVE');
  assert.equal((await finance('PATCH', `/subscriptions/admin/coupons/${c._id}/status`, { isActive: 'no' })).status, 400);
  const quote = await merchant('POST', '/subscriptions/validate-coupon', { code: 'DIWALI-25', planCode: '3_MONTHS' });
  assert.equal(quote.status, 400);
  assert.match(quote.json.message, /not valid/);

  await finance('POST', '/subscriptions/admin/coupons', { code: 'FLAT10', discountType: 'FLAT', discountValue: 10 });
  const list = (q) => finance('GET', `/subscriptions/admin/coupons${q}`);
  assert.ok((await list('?status=inactive')).data.coupons.every((x) => x.state === 'INACTIVE'));
  assert.ok((await list('?status=inactive')).data.coupons.some((x) => x.code === 'DIWALI-25'));
  assert.ok((await list('?status=active')).data.coupons.some((x) => x.code === 'FLAT10'));
  assert.ok(!(await list('?status=active')).data.coupons.some((x) => x.code === 'DIWALI-25'));
  assert.deepEqual((await list('?search=diwa')).data.coupons.map((x) => x.code), ['DIWALI-25']);
  assert.ok((await list('?type=FLAT')).data.coupons.every((x) => x.discountType === 'FLAT'));
  const paged = await list('?limit=1&page=2');
  assert.equal(paged.data.coupons.length, 1);
  assert.equal(paged.data.pagination.page, 2);
  assert.ok(paged.data.pagination.total >= 2);
  assert.equal((await list('?status=weird')).status, 400);
  assert.equal((await list('?search=(a+)+$')).status, 200, 'search text is matched literally');
  assert.equal((await finance('GET', '/subscriptions/admin/coupons/not-an-id')).status, 404);

  // Every change is in the audit log
  const actions = (await AdminAuditLog.find({ targetType: 'COUPON', targetName: 'DIWALI-25' }).lean()).map((a) => a.action).sort();
  assert.deepEqual(actions, ['COUPON_CREATED', 'COUPON_DEACTIVATED', 'COUPON_UPDATED']);
});

test('shop coupon check over HTTP needs sign-in and uses the plan code', async () => {
  const shop = await newShop();
  const merchant = await server.signIn(shop);
  await coupon({ code: 'HTTP15', discountValue: 15 });
  assert.ok([401, 403].includes((await server.request('POST', '/subscriptions/validate-coupon', { body: { code: 'HTTP15', planCode: '1_MONTH' } })).status));
  const res = await merchant('POST', '/subscriptions/validate-coupon', { code: 'HTTP15', planCode: '1_MONTH' });
  assert.equal(res.status, 200, res.text);
  const p = (await plans())['1_MONTH'];
  assert.equal(res.data.originalAmount, p.price);
  assert.equal(res.data.finalAmount, p.price - Math.round(p.price * 0.15));
  assert.equal(await couponService.releaseStaleReservations(await Coupon.findOne({ code: 'HTTP15' })), 0);
});
