import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';

const { customerService } = await import('../src/modules/customers/services/customer.service.js');
const { supplierService } = await import('../src/modules/suppliers/services/supplier.service.js');
const { salesInvoiceService } = await import('../src/modules/sales/services/salesInvoice.service.js');
const model = (name) => mongoose.model(name);
let shop;
let product;
before(async () => {
  await connectTestDb();
  shop = await createShop('Ledger');
  product = await shop.product('Urea');
  await shop.buy(product, 100000);
});
after(closeTestDb);

const bill = (customer, qty, paidAmount, extra = {}) => shop.sell(product, qty, {
  customerId: String(customer._id), customerName: customer.name, customerMobile: customer.mobile, paidAmount, ...extra,
});
const view = async (customer) => (await customerService.getCustomerById(customer._id, shop.userId));
const balances = async (customer) => {
  const { customer: c } = await view(customer);
  return [c.outstandingBalance, c.advanceBalance];
};
/** Every bill: total = paid + advance adjusted + due. */
const assertBillsAddUp = async (customer) => {
  for (const inv of await model('SalesInvoice').find({ customerId: customer._id, status: { $ne: 'Cancelled' } })) {
    assert.equal(inv.paidAmount + inv.advanceAdjusted + inv.dueAmount, inv.totalAmount, inv.invoiceNumber);
  }
};

test('an advance pays for the next bill; the bill shows Paid, not Due', async () => {
  const c = await shop.customer('Advance');
  await customerService.recordPayment(c._id, { amount: 500, paymentType: 'ADVANCE' }, shop.userId);
  const b1 = await bill(c, 3, 0);
  assert.deepEqual([b1.advanceAdjusted, b1.dueAmount, b1.status], [300, 0, 'Paid']);
  assert.deepEqual(await balances(c), [0, 200]);
  const b2 = await bill(c, 5, 100);
  const saved = await model('SalesInvoice').findById(b2._id);
  assert.deepEqual([saved.paidAmount, saved.advanceAdjusted, saved.dueAmount, saved.status], [100, 200, 200, 'Partial']);
  assert.deepEqual(await balances(c), [200, 0]);
  const rows = (await view(c)).transactions.filter((t) => t.type === 'Invoice');
  assert.deepEqual(rows.map((t) => [t.refNo, t.dueAmount]).sort(), [[b1.invoiceNumber, 0], [b2.invoiceNumber, 200]].sort());
  await assertBillsAddUp(c);
});

test('a general payment settles the oldest open bills first', async () => {
  const c = await shop.customer('General');
  const old = await bill(c, 3, 0);
  const newer = await bill(c, 4, 0);
  await customerService.recordPayment(c._id, { amount: 500, paymentType: 'GENERAL_PAYMENT' }, shop.userId);
  const [o, n] = [await model('SalesInvoice').findById(old._id), await model('SalesInvoice').findById(newer._id)];
  assert.deepEqual([o.dueAmount, o.status, n.dueAmount, n.status], [0, 'Paid', 200, 'Partial']);
  assert.deepEqual(await balances(c), [200, 0]);
  await assertBillsAddUp(c);
});

test('payment edit and delete keep bills and balances right', async () => {
  const c = await shop.customer('Edit');
  const b = await bill(c, 10, 0);
  const pay = await customerService.recordPayment(c._id, { amount: 400, invoiceId: String(b._id) }, shop.userId);
  assert.deepEqual(await balances(c), [600, 0]);
  await customerService.updatePayment(String(pay._id), { amount: 1000 }, shop.userId);
  assert.equal((await model('SalesInvoice').findById(b._id)).status, 'Paid');
  await assert.rejects(customerService.updatePayment(String(pay._id), { amount: 1001 }, shop.userId), /cannot exceed/);
  await customerService.deletePayment(String(pay._id), shop.userId);
  const after = await model('SalesInvoice').findById(b._id);
  assert.deepEqual([after.paidAmount, after.dueAmount, after.status], [0, 1000, 'Due']);
  assert.deepEqual(await balances(c), [1000, 0]);
});

test('the same payment clicked twice is saved once; different payments at once all count', async () => {
  const c = await shop.customer('Twice');
  const b = await bill(c, 10, 0);
  await Promise.all([1, 2, 3].map(() => customerService.recordPayment(c._id, { amount: 300, invoiceId: String(b._id), refNo: 'SCREEN-1' }, shop.userId)));
  assert.equal(await model('CustomerPayment').countDocuments({ customer: c._id }), 1);
  const results = await Promise.allSettled([1, 2, 3, 4].map(() => customerService.recordPayment(c._id, { amount: 200, invoiceId: String(b._id) }, shop.userId)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 3, 'the fourth would exceed the due');
  const refs = (await model('CustomerPayment').find({ customer: c._id })).map((p) => p.refNo);
  assert.equal(new Set(refs).size, refs.length, 'unique references');
  assert.deepEqual(await balances(c), [100, 0]);
});

test('credit limit: 0 means no credit; a credit bill over the limit is refused; paid bills always pass', async () => {
  const noCredit = await customerService.createCustomer({ name: 'NoCredit', mobile: '7200000001', creditLimit: 0 }, shop.userId);
  assert.equal(noCredit.creditLimit, 0);
  await assert.rejects(bill(noCredit, 1, 0), /no credit allowed/);
  assert.equal((await bill(noCredit, 1, 100)).status, 'Paid');
  await assert.rejects(bill(noCredit, 1, 100, { paymentMode: 'Credit', paidAmount: 50 }), /no credit allowed/);

  const limited = await customerService.createCustomer({ name: 'Limited', mobile: '7200000002', creditLimit: 1000 }, shop.userId);
  await bill(limited, 8, 0);
  await assert.rejects(bill(limited, 3, 0), /Credit limit of ₹1,000 exceeded: Limited would owe ₹1,100/);
  assert.equal((await bill(limited, 2, 0)).dueAmount, 200);
  assert.equal((await view(limited)).customer.availableLimit, 0);
  await customerService.updateCustomer(String(limited._id), { creditLimit: 0 }, shop.userId);
  assert.equal((await model('Customer').findById(limited._id)).creditLimit, 0);
  await assert.rejects(customerService.updateCustomer(String(limited._id), { creditLimit: -5 }, shop.userId), /zero or more/);
});

test('credit limit holds when several credit bills arrive at the same moment', async () => {
  const c = await customerService.createCustomer({ name: 'Race', mobile: '7200000003', creditLimit: 500 }, shop.userId);
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => bill(c, 1, 0)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 5);
  assert.deepEqual(await balances(c), [500, 0]);
});

test('opening balance due: counted, shown first in the ledger, paid off before bills', async () => {
  const c = await customerService.createCustomer({ name: 'Opening', mobile: '7200000004', openingBalance: 750.5, openingBalanceType: 'DUE', openingBalanceDate: '2026-04-01' }, shop.userId);
  assert.deepEqual(await balances(c), [750.5, 0]);
  const b = await bill(c, 2, 0);
  await customerService.recordPayment(c._id, { amount: 800, paymentType: 'OPENING_BALANCE_PAYMENT' }, shop.userId);
  const ledger = await view(c);
  const first = ledger.transactions.at(-1);
  assert.deepEqual([first.type, first.debit], ['Opening Balance', 750.5]);
  assert.equal((await model('SalesInvoice').findById(b._id)).dueAmount, 150.5);
  assert.deepEqual(await balances(c), [150.5, 0]);
  assert.equal(ledger.transactions[0].runningBalance, 150.5);
});

test('opening advance pays for bills; opening balance can be corrected; invalid values refused', async () => {
  const c = await customerService.createCustomer({ name: 'OpenAdv', mobile: '7200000005', openingBalance: 300, openingBalanceType: 'ADVANCE' }, shop.userId);
  assert.deepEqual(await balances(c), [0, 300]);
  const b = await bill(c, 2, 0);
  assert.deepEqual([b.advanceAdjusted, b.dueAmount], [200, 0]);
  await customerService.updateCustomer(String(c._id), { openingBalance: 100 }, shop.userId);
  assert.deepEqual(await balances(c), [100, 0]);
  await assert.rejects(customerService.createCustomer({ name: 'X', mobile: '7200000006', openingBalance: -1 }, shop.userId), /zero or more/);
  await assert.rejects(customerService.createCustomer({ name: 'X', mobile: '7200000007', openingBalance: 5, openingBalanceType: 'OWED' }, shop.userId), /DUE or ADVANCE/);
});

test('balances and totals cannot be set from outside; state is saved', async () => {
  const c = await customerService.createCustomer({ name: 'Mass', mobile: '7200000008', outstandingBalance: -9999, advanceBalance: 5000, totalPaid: 1, state: 'Telangana', userId: new mongoose.Types.ObjectId() }, shop.userId);
  assert.deepEqual([c.outstandingBalance, c.advanceBalance, c.totalPaid, c.state, String(c.userId)], [0, 0, 0, 'Telangana', String(shop.userId)]);
});

test('cancelling a bill paid from advance gives the advance back', async () => {
  const c = await shop.customer('CancelAdv');
  await customerService.recordPayment(c._id, { amount: 500, paymentType: 'ADVANCE' }, shop.userId);
  const b = await bill(c, 3, 0);
  assert.deepEqual(await balances(c), [0, 200]);
  await salesInvoiceService.cancelInvoice(String(b._id), shop.userId, 'mistake');
  assert.deepEqual(await balances(c), [0, 500]);
});

test('supplier opening balance is a ledger entry and counts in the balance', async () => {
  const due = await supplierService.createSupplier({ name: 'Old supplier', mobile: '8200000001', openingBalance: 12000.75 }, shop.userId);
  assert.equal(due.outstandingBalance, 12000.75);
  const adv = await supplierService.createSupplier({ name: 'Adv supplier', mobile: '8200000002', openingBalance: 500, openingBalanceType: 'ADVANCE' }, shop.userId);
  assert.equal(adv.outstandingBalance, -500);
  const entry = await model('SupplierLedger').findOne({ supplierId: due._id });
  assert.deepEqual([entry.transactionType, entry.referenceNumber, entry.purchaseAmount], ['ADJUSTMENT', 'OPENING', 12000.75]);
  await supplierService.recordSupplierPayment(String(due._id), { amount: 2000 }, shop.userId);
  assert.equal((await model('Supplier').findById(due._id)).outstandingBalance, 10000.75);
  await assert.rejects(supplierService.createSupplier({ name: 'Bad', mobile: '8200000003', openingBalance: -1 }, shop.userId), /zero or more/);
});
