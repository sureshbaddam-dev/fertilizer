import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';
import { toPaise } from '../src/utils/money.js';

const { salesReturnService, financialYearCode } = await import('../src/modules/sales/services/salesReturn.service.js');
const { salesInvoiceService } = await import('../src/modules/sales/services/salesInvoice.service.js');
const { customerService } = await import('../src/modules/customers/services/customer.service.js');
const model = (name) => mongoose.model(name);
let shop;
let urea;
let dap;
before(async () => {
  await connectTestDb();
  shop = await createShop('Returns');
  urea = await shop.product('Urea');
  dap = await shop.product('DAP', { gstRate: 5 });
  await shop.buy(urea, 20, { item: { sellingPrice: 100 } });
  await shop.buy(urea, 20, { item: { sellingPrice: 100 } });
  await shop.buy(dap, 50, { item: { sellingPrice: 1350 } });
});
after(closeTestDb);

const ret = (invoice, lines, extra = {}) => salesReturnService.createReturn(String(invoice._id), {
  reason: 'damaged bag', items: lines.map(([index, quantity]) => ({ itemId: String(invoice.items[index]._id), quantity })), ...extra,
}, shop.userId);
const stock = async (p) => [(await model('Product').findById(p._id)).totalStock, (await model('ProductBatch').find({ productId: p._id })).map((b) => b.currentStock)];
const balances = async (c) => {
  const { customer } = await customerService.getCustomerById(c._id, shop.userId);
  return [customer.outstandingBalance, customer.advanceBalance];
};
const billFor = (c, items, paidAmount, extra = {}) => salesInvoiceService.createInvoice({
  customerId: c ? String(c._id) : undefined, customerName: c?.name || 'Walk-in', customerMobile: c?.mobile || '9000000000',
  items, paidAmount, ...extra,
}, shop.userId).then((r) => r.invoice);

test('a partial return reverses discount and GST in proportion; the last return takes exactly what is left', async () => {
  const c = await shop.customer('Proportion');
  const bill = await billFor(c, [{ productId: String(dap._id), qty: 3, price: 1350, discount: 7, discountType: 'Percentage', gstRate: 5 }], 0, { billDiscountAmount: 10 });
  const first = await ret(bill, [[0, 1]]);
  const second = await ret(bill, [[0, 1]]);
  const third = await ret(bill, [[0, 1]]);
  const all = [first, second, third];
  const sum = (key) => all.reduce((s, cn) => s + toPaise(cn.items[0][key]), 0);
  for (const key of ['discountAmount', 'billDiscountAmount', 'taxableAmount', 'cgstAmount', 'sgstAmount']) {
    assert.equal(sum(key), toPaise(bill.items[0][key]), key);
  }
  assert.equal(all.reduce((s, cn) => s + toPaise(cn.totalAmount), 0), toPaise(bill.totalAmount), 'all returns together equal the bill exactly');
  assert.equal(first.cgstAmount, first.sgstAmount);
  const saved = await model('SalesInvoice').findById(bill._id);
  assert.deepEqual([saved.returnStatus, saved.returnedAmount, saved.items[0].returnedQuantity, saved.totalAmount], ['FULL', bill.totalAmount, 3, bill.totalAmount], 'the invoice itself is unchanged');
  await assert.rejects(ret(bill, [[0, 1]]), /Only 0 of "DAP" can still be returned/);
  assert.deepEqual(await balances(c), [0, 0]);
});

test('returned goods go back to the batches they were sold from, with stock history', async () => {
  const [before] = await stock(urea);
  const bill = await shop.sell(urea, 25); // 20 from the first batch, 5 from the second
  const cn = await ret(bill, [[0, 22]]);
  assert.deepEqual(cn.items[0].batchAllocations.map((a) => a.quantity), [20, 2]);
  const [after, batches] = await stock(urea);
  assert.equal(after, before - 3);
  assert.deepEqual(batches, [20, 17]);
  const history = await model('StockLedger').find({ referenceId: cn._id });
  assert.deepEqual(history.map((h) => [h.transactionType, h.quantity]), [['SALE_RETURN', 20], ['SALE_RETURN', 2]]);
  const second = await ret(bill, [[0, 3]]);
  assert.deepEqual(second.items[0].batchAllocations.map((a) => a.quantity), [3], 'only the unreturned units of the second batch remain');
});

test('a return first reduces what is still due; paid money beyond that becomes advance or is refunded', async () => {
  const c = await shop.customer('Credit');
  const bill = await billFor(c, [{ productId: String(urea._id), qty: 10, price: 100, gstRate: 0 }], 600);
  assert.deepEqual(await balances(c), [400, 0]);
  const small = await ret(bill, [[0, 3]]);
  assert.deepEqual([small.adjustedAgainstDue, small.refundAmount, small.creditToAdvance], [300, 0, 0]);
  assert.deepEqual(await balances(c), [100, 0]);
  await assert.rejects(ret(bill, [[0, 4]], { refundAmount: 400 }), /At most ₹300 can be refunded/);
  const big = await ret(bill, [[0, 4]], { refundAmount: 100, refundMode: 'UPI' });
  assert.deepEqual([big.adjustedAgainstDue, big.refundAmount, big.creditToAdvance], [100, 100, 200]);
  assert.deepEqual(await balances(c), [0, 200]);
  const saved = await model('SalesInvoice').findById(bill._id);
  assert.equal(saved.paidAmount + saved.advanceAdjusted + saved.dueAmount, saved.totalAmount - saved.returnedAmount);
  const ledger = await customerService.getCustomerById(c._id, shop.userId);
  assert.deepEqual(ledger.transactions.filter((t) => ['Credit Note', 'Refund'].includes(t.type)).map((t) => [t.type, t.credit || -t.debit]).sort(), [['Credit Note', 300], ['Credit Note', 400], ['Refund', -100]].sort());
  assert.equal(ledger.transactions[0].runningBalance, -200);
});

test('walk-in customers: the return lowers the due, and paid money is refunded', async () => {
  const bill = await billFor(null, [{ productId: String(urea._id), qty: 5, price: 100, gstRate: 0 }], 300);
  const cn = await ret(bill, [[0, 3]]);
  assert.deepEqual([cn.adjustedAgainstDue, cn.refundAmount], [200, 100]);
  const saved = await model('SalesInvoice').findById(bill._id);
  assert.deepEqual([saved.dueAmount, saved.status], [0, 'Paid']);
});

test('returns at the same moment cannot exceed what was sold', async () => {
  const bill = await shop.sell(urea, 4);
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => ret(bill, [[0, 1]])));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 4);
  const numbers = results.filter((r) => r.status === 'fulfilled').map((r) => r.value.creditNoteNumber);
  assert.equal(new Set(numbers).size, 4);
  assert.match(numbers[0], new RegExp(`^CN-[A-Z]${financialYearCode()}-\\d{4}$`));
  assert.ok(numbers[0].length <= 16, 'GST allows at most 16 characters');
});

test('invalid returns are refused; an invoice with returns cannot be cancelled; repeated submit is saved once', async () => {
  const bill = await shop.sell(urea, 5);
  await assert.rejects(salesReturnService.createReturn(String(bill._id), { items: [{ itemId: String(bill.items[0]._id), quantity: 1 }] }, shop.userId), /reason/);
  await assert.rejects(ret(bill, [[0, 6]]), /Only 5/);
  await assert.rejects(ret(bill, []), /at least one item/);
  await assert.rejects(salesReturnService.createReturn(String(bill._id), { reason: 'x', items: [{ itemId: String(new mongoose.Types.ObjectId()), quantity: 1 }] }, shop.userId), /not on this invoice/);
  const once = await Promise.all([1, 2].map(() => ret(bill, [[0, 1]], { idempotencyKey: 'K1' })));
  assert.equal(String(once[0]._id), String(once[1]._id));
  await assert.rejects(salesInvoiceService.cancelInvoice(String(bill._id), shop.userId, 'mistake'), /cannot be cancelled/);
  const cancelled = await shop.sell(urea, 1);
  await salesInvoiceService.cancelInvoice(String(cancelled._id), shop.userId, 'mistake');
  await assert.rejects(ret(cancelled, [[0, 1]]), /cancelled invoice/);
  const other = await createShop('Other');
  await assert.rejects(salesReturnService.createReturn(String(bill._id), { reason: 'x', items: [{ itemId: String(bill.items[0]._id), quantity: 1 }] }, other.userId), /Invoice not found/);
});

test('credit notes are part of backups', async () => {
  const { backupService } = await import('../src/modules/admin/services/backup.service.js');
  const metadata = await backupService.createDatabaseBackup({ adminUser: null });
  assert.ok(metadata.collectionStats.find((s) => s.collectionName === 'salesReturns').recordCount > 0);
  const { getBackupDbConnection } = await import('../src/config/backupDb.config.js');
  const conn = await getBackupDbConnection();
  if (conn.name.startsWith('vedixa_test_')) await conn.dropDatabase();
  await conn.close();
});
