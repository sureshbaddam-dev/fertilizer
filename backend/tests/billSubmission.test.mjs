import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';
import { createBillKeyTracker } from '../../frontend/src/utils/billSubmission.js';
import { buildWhatsAppStatementMessage } from '../../frontend/src/utils/statementCalculator.js';

const { salesInvoiceService } = await import('../src/modules/sales/services/salesInvoice.service.js');
const { customerService } = await import('../src/modules/customers/services/customer.service.js');
const model = (name) => mongoose.model(name);
let shop;
before(async () => { await connectTestDb(); shop = await createShop('Submit'); });
after(closeTestDb);

const setup = async () => {
  const product = await shop.product(`P${Math.random()}`);
  await shop.buy(product, 100);
  const customer = await shop.customer('Farmer');
  const body = (idempotencyKey, qty = 2) => ({
    idempotencyKey, customerId: String(customer._id), customerName: customer.name, customerMobile: customer.mobile, paidAmount: 50,
    items: [{ productId: String(product._id), qty, price: 100, gstRate: 0 }],
  });
  const send = async (...args) => (await salesInvoiceService.createInvoice(body(...args), shop.userId)).invoice;
  const state = async () => ({
    bills: await model('SalesInvoice').countDocuments({ customerId: customer._id }),
    stock: (await model('Product').findById(product._id)).totalStock,
    batch: (await model('ProductBatch').findOne({ productId: product._id })).currentStock,
    stockRows: await model('StockLedger').countDocuments({ productId: product._id, transactionType: 'SALE' }),
    payments: await model('CustomerPayment').countDocuments({ customer: customer._id }),
    due: (await customerService.getCustomerById(customer._id, shop.userId)).customer.outstandingBalance,
  });
  return { send, state };
};
const ONCE = { bills: 1, stock: 98, batch: 98, stockRows: 1, payments: 1, due: 150 };

test('the same submission sent again returns the saved bill', async () => {
  const { send, state } = await setup();
  const first = await send('KEY-1');
  const again = await send('KEY-1');
  assert.equal(String(first._id), String(again._id));
  assert.deepEqual(await state(), ONCE);
});

test('the same submission arriving at the same moment is saved once', async () => {
  for (let round = 0; round < 8; round += 1) {
    const { send, state } = await setup();
    await Promise.allSettled([send(`R${round}`), send(`R${round}`), send(`R${round}`)]);
    assert.deepEqual(await state(), ONCE);
  }
});

test('different submissions and other shops are separate bills', async () => {
  const { send, state } = await setup();
  await send('A');
  await send('B');
  await send(undefined);
  await send(undefined);
  assert.equal((await state()).bills, 4);
  const other = await createShop('Other');
  const product = await other.product('P');
  await other.buy(product, 5);
  const bill = await other.sell(product, 1, { idempotencyKey: 'A' });
  assert.equal(String(bill.userId), String(other.userId));
});

test('a failing balance refresh after saving does not report a failed bill', async () => {
  const { send, state } = await setup();
  const original = customerService.calculateCustomerBalance;
  customerService.calculateCustomerBalance = async () => { throw new Error('timeout'); };
  try {
    assert.ok((await send('C')).invoiceNumber);
  } finally {
    customerService.calculateCustomerBalance = original;
  }
  assert.deepEqual(await state(), ONCE);
});

test('website: one key per bill, a new one after changes and after a saved bill', () => {
  const tracker = createBillKeyTracker();
  const key = tracker.keyFor({ items: [1] });
  assert.equal(tracker.keyFor({ items: [1] }), key);
  const changed = tracker.keyFor({ items: [1, 2] });
  assert.notEqual(changed, key);
  tracker.clear();
  assert.notEqual(tracker.keyFor({ items: [1, 2] }), changed);
});

test('website: the WhatsApp message names the saved bill', () => {
  const message = buildWhatsAppStatementMessage({ monthLabel: 'May 2026', invoiceNumber: 'V260507', newPurchases: 200, totalPurchases: 500, due: 150, isFromBillDrawer: true });
  assert.match(message, /Bill No: V260507 \(₹200\)/);
  assert.doesNotMatch(buildWhatsAppStatementMessage({ totalPurchases: 500 }), /Bill No/);
});
