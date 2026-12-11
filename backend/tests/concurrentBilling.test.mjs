import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';

const { salesInvoiceService } = await import('../src/modules/sales/services/salesInvoice.service.js');
const { customerService } = await import('../src/modules/customers/services/customer.service.js');
const { runExclusive } = await import('../src/utils/exclusive.utils.js');
const model = (name) => mongoose.model(name);
before(() => connectTestDb());
after(closeTestDb);

const line = (product, qty = 1) => ({ productId: String(product._id), qty, price: 100, gstRate: 0 });
const billFor = (product, customer, extra = {}) => ({
  customerId: customer ? String(customer._id) : undefined, customerName: customer?.name || 'Walk-in', customerMobile: customer?.mobile || '9000000000',
  items: [line(product)], paidAmount: 100, ...extra,
});
const save = (bill, shop) => salesInvoiceService.createInvoice(bill, shop.userId);
const stock = async (product) => [
  (await model('Product').findById(product._id)).totalStock,
  (await model('ProductBatch').find({ productId: product._id })).reduce((sum, b) => sum + b.currentStock, 0),
];
const assertGapFree = async (shop, count) => {
  const bills = await model('SalesInvoice').find({ userId: shop.userId }).lean();
  const serials = bills.map((b) => Number(b.invoiceNumber.slice(5))).sort((x, y) => x - y);
  assert.deepEqual(serials, Array.from({ length: count }, (_, i) => i + 1));
};

test('10 simultaneous bills for different products all succeed, as the first bills of the month', async () => {
  const shop = await createShop('Ten');
  const products = await Promise.all(Array.from({ length: 10 }, (_, i) => shop.product(`P${i}`)));
  for (const p of products) await shop.buy(p, 10);
  const results = await Promise.all(products.map((p) => save(billFor(p), shop)));
  assert.equal(new Set(results.map((r) => r.invoice.invoiceNumber)).size, 10);
  await assertGapFree(shop, 10);
  for (const p of products) assert.deepEqual(await stock(p), [9, 9]);
  assert.equal(await model('StockLedger').countDocuments({ userId: shop.userId, transactionType: 'SALE' }), 10);
});

test('10 simultaneous bills for one product and one customer: stock, due and payments add up', async () => {
  const shop = await createShop('Same');
  const product = await shop.product('P');
  await shop.buy(product, 6);
  await shop.buy(product, 50);
  const farmer = await shop.customer('Farmer');
  await Promise.all(Array.from({ length: 10 }, () => save(billFor(product, farmer, { paidAmount: 40 }), shop)));
  await assertGapFree(shop, 10);
  assert.deepEqual(await stock(product), [46, 46]);
  assert.equal((await model('Customer').findById(farmer._id)).outstandingBalance, 600);
  const payments = await model('CustomerPayment').find({ customer: farmer._id });
  assert.equal(new Set(payments.map((p) => p.refNo)).size, 10);
});

test('an advance is used only once by simultaneous bills', async () => {
  const shop = await createShop('Advance');
  const product = await shop.product('P');
  await shop.buy(product, 50);
  const farmer = await shop.customer('Farmer');
  await customerService.recordPayment(farmer._id, { amount: 150, paymentType: 'ADVANCE' }, shop.userId);
  await Promise.all(Array.from({ length: 4 }, () => save(billFor(product, farmer, { paidAmount: 0 }), shop)));
  const saved = await model('Customer').findById(farmer._id);
  assert.deepEqual([saved.outstandingBalance, saved.advanceBalance], [250, 0]);
  const dues = (await model('SalesInvoice').find({ customerId: farmer._id })).map((i) => i.dueAmount);
  assert.equal(dues.reduce((x, y) => x + y, 0), 250);
});

test('20 buyers for 5 bags: exactly 5 sold, the others are told and change nothing', async () => {
  const shop = await createShop('Few');
  const product = await shop.product('P');
  await shop.buy(product, 5);
  const results = await Promise.allSettled(Array.from({ length: 20 }, () => save(billFor(product), shop)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 5);
  for (const r of results.filter((x) => x.status === 'rejected')) assert.match(r.reason.message, /Insufficient stock/);
  assert.deepEqual(await stock(product), [0, 0]);
  await assertGapFree(shop, 5);
});

test('a bill that fails half-way leaves no trace and no gap in the numbers', async () => {
  const shop = await createShop('Fail');
  const product = await shop.product('P');
  await shop.buy(product, 50);
  const StockLedger = model('StockLedger');
  const { insertMany } = StockLedger;
  let calls = 0;
  StockLedger.insertMany = function patched(...args) {
    calls += 1;
    if (calls % 3 === 0) throw new Error('injected failure');
    return insertMany.apply(this, args);
  };
  let results;
  try {
    results = await Promise.allSettled(Array.from({ length: 10 }, () => save(billFor(product), shop)));
  } finally {
    StockLedger.insertMany = insertMany;
  }
  const saved = results.filter((r) => r.status === 'fulfilled').length;
  assert.equal(saved, 7);
  await assertGapFree(shop, saved);
  assert.deepEqual(await stock(product), [50 - saved, 50 - saved]);
  assert.equal(await StockLedger.countDocuments({ userId: shop.userId, transactionType: 'SALE' }), saved);
});

test('the same bill from several places at the same moment: everyone gets the one saved bill', async () => {
  const shop = await createShop('Key');
  const product = await shop.product('P');
  await shop.buy(product, 50);
  const results = await Promise.all(Array.from({ length: 5 }, () => save(billFor(product, null, { idempotencyKey: 'K' }), shop)));
  assert.equal(new Set(results.map((r) => String(r.invoice._id))).size, 1);
  assert.deepEqual(await stock(product), [49, 49]);
});

test('two servers billing for the same shop, product and customer at once', async () => {
  const shop = await createShop('Two');
  const product = await shop.product('P');
  await shop.buy(product, 100);
  const farmer = await shop.customer('Farmer');
  const child = fork(new URL('./helpers/secondServer.mjs', import.meta.url), { env: process.env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const next = () => new Promise((resolve, reject) => { child.once('message', resolve); child.once('exit', (code) => reject(new Error(`second server ended: ${code}`))); });
  await next();
  const bills = (n, prefix) => Array.from({ length: n }, (_, i) => billFor(product, farmer, { paidAmount: 40, idempotencyKey: i < 3 ? `SHARED-${i}` : `${prefix}-${i}` }));
  const reply = next();
  child.send({ bills: bills(10, 'B'), userId: String(shop.userId) });
  const own = await Promise.allSettled(bills(10, 'A').map((b) => save(b, shop)));
  const other = await reply;
  child.kill();
  assert.deepEqual([...own.filter((r) => r.status === 'rejected').map((r) => r.reason.message), ...other.filter((r) => r.error)], []);
  await assertGapFree(shop, 17); // 20 requests, 3 of them sent to both servers
  assert.deepEqual(await stock(product), [83, 83]);
  assert.equal((await customerService.getCustomerById(farmer._id, shop.userId)).customer.outstandingBalance, 17 * 60);
});

test('a shop that already has more than 99 bills this month continues after the highest number', async () => {
  const shop = await createShop('Many');
  const product = await shop.product('P');
  await shop.buy(product, 10);
  const first = await shop.sell(product, 1);
  const prefix = first.invoiceNumber.slice(0, 5);
  await model('SalesInvoice').collection.insertMany(['99', '100', '104'].map((n) => ({ userId: shop.userId, invoiceNumber: prefix + n })));
  await model('InvoiceCounter').deleteMany({ userId: shop.userId });
  assert.equal((await shop.sell(product, 1)).invoiceNumber, `${prefix}105`);
});

test('queue: same key in order, other keys independent, a failure does not block', async () => {
  const log = [];
  const job = (name, ms, fail) => async () => { await new Promise((r) => { setTimeout(r, ms); }); log.push(name); if (fail) throw new Error(name); };
  await Promise.allSettled([runExclusive('a', job('a1', 60, true)), runExclusive('a', job('a2', 1)), runExclusive('b', job('b1', 10))]);
  assert.deepEqual(log, ['b1', 'a1', 'a2']);
});
