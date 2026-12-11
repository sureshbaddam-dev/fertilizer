// Regression tests for the purchase payment bug: an unpaid bill must never be saved as paid, and the
// purchase screen, the saved purchase, the payment records and the supplier ledger must agree.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';
import { allocatePurchasePayment as screenAllocation } from '../../frontend/src/utils/purchaseCalculation.js';

const { purchaseService } = await import('../src/modules/purchases/services/purchase.service.js');
const { supplierService } = await import('../src/modules/suppliers/services/supplier.service.js');
const { allocatePurchasePayment: serverAllocation } = await import('../src/modules/purchases/purchaseCalculation.js');
const model = (name) => mongoose.model(name);
before(() => connectTestDb());
after(closeTestDb);

const setup = async (name) => {
  const shop = await createShop(name);
  const product = await shop.product('Urea');
  const supplierId = String(shop.supplier._id);
  const balance = async () => (await model('Supplier').findById(shop.supplier._id)).outstandingBalance;
  // Rs 11,500 bill: 10 bags at Rs 1,150 (no GST configured on the test product)
  const purchase = (extra = {}, rate = 1150) => purchaseService.createPurchase({
    supplierId,
    items: [{ productId: product._id, quantity: 10, purchaseRate: rate, sellingPrice: 1300 }],
    ...extra,
  }, shop.userId);
  const ledger = async (purchaseId) => model('SupplierLedger').find({ userId: shop.userId, purchaseId }).sort({ _id: 1 }).lean();
  const pay = (amount, purchaseId, extra = {}) => supplierService.recordSupplierPayment(
    supplierId, { amount, ...(purchaseId ? { purchaseId: String(purchaseId) } : {}), ...extra }, shop.userId);
  return { shop, supplierId, balance, purchase, ledger, pay };
};

/** What the purchase screen shows for a supplier balance and a typed paid amount */
const screen = (supplierBalance, paidAmount, totalInvoiceAmount = 11500) =>
  screenAllocation({ totalInvoiceAmount, supplierBalance, paidAmount });

const checkSaved = async (ctx, saved, expected) => {
  const fresh = await model('Purchase').findById(saved._id).lean();
  assert.equal(fresh.totalInvoiceAmount, 11500);
  assert.equal(fresh.paidAmount, expected.paid, 'saved paid amount');
  assert.equal(fresh.dueAmount, expected.due, 'saved due amount');
  const [bill, ...rest] = await ctx.ledger(saved._id);
  assert.equal(bill.transactionType, 'PURCHASE');
  assert.deepEqual([bill.purchaseAmount, bill.paidAmount, bill.dueAmount], [11500, expected.paid, expected.due]);
  assert.equal(rest.length, 0, 'no extra payment rows are created with a purchase');
  assert.equal(await ctx.balance(), expected.balance, 'supplier outstanding');
};

test('Scenario A: an unpaid Rs 11,500 bill is saved unpaid, due Rs 11,500, outstanding +11,500', async () => {
  const ctx = await setup('PayA');
  const shown = screen(0, 0);
  assert.deepEqual([shown.paidAmount, shown.billDue, shown.finalBalance], [0, 11500, 11500]);
  // Nothing typed in the paid box sends 0, and a request with no paidAmount at all is also unpaid
  const { purchase: a1 } = await ctx.purchase({ paidAmount: shown.paidAmount });
  await checkSaved(ctx, a1, { paid: 0, due: 11500, balance: 11500 });
  const { purchase: a2 } = await ctx.purchase({});
  assert.deepEqual([a2.paidAmount, a2.dueAmount], [0, 11500]);
  assert.equal(await ctx.balance(), 23000);
});

test('Scenario B: Rs 5,000 paid on a Rs 11,500 bill leaves Rs 6,500 due and outstanding +6,500', async () => {
  const ctx = await setup('PayB');
  const shown = screen(0, 5000);
  assert.deepEqual([shown.paidAmount, shown.billDue, shown.finalBalance], [5000, 6500, 6500]);
  const { purchase: b } = await ctx.purchase({ paidAmount: 5000, paymentMode: 'UPI' });
  await checkSaved(ctx, b, { paid: 5000, due: 6500, balance: 6500 });
});

test('Scenario C: a fully paid Rs 11,500 bill has nothing due and does not change the outstanding', async () => {
  const ctx = await setup('PayC');
  const shown = screen(0, 11500);
  assert.deepEqual([shown.paidAmount, shown.billDue, shown.finalBalance], [11500, 0, 0]);
  const { purchase: c } = await ctx.purchase({ paidAmount: 11500 });
  await checkSaved(ctx, c, { paid: 11500, due: 0, balance: 0 });
});

test('previous outstanding: money paid with the bill clears older dues first, and the paid amount is never rewritten later', async () => {
  const ctx = await setup('PayPrev');
  await ctx.purchase({}, 100); // Rs 1,000 owed from before
  assert.equal(await ctx.balance(), 1000);
  const shown = screen(1000, 5000);
  assert.deepEqual([shown.toEarlierDues, shown.towardBill, shown.billDue, shown.finalBalance], [1000, 4000, 7500, 7500]);
  const { purchase: saved } = await ctx.purchase({ paidAmount: 5000 });
  assert.deepEqual([saved.paidAmount, saved.dueAmount], [5000, 7500]);
  assert.equal(await ctx.balance(), 7500);

  // A later bill payment adds to the cash paid with the bill; it never shrinks to the Rs 4,000 that went to this bill
  const later = await ctx.pay(2500, saved._id, { paymentMode: 'Bank Transfer' });
  let fresh = await model('Purchase').findById(saved._id).lean();
  assert.deepEqual([fresh.paidAmount, fresh.dueAmount], [7500, 5000]);
  assert.equal(await ctx.balance(), 5000);
  assert.equal(later.paymentMode, 'Bank Transfer');

  // Reversing the later payment puts back exactly what was there
  await supplierService.softDeletePayment(String(later._id), ctx.shop.userId, 'DELETE');
  fresh = await model('Purchase').findById(saved._id).lean();
  assert.deepEqual([fresh.paidAmount, fresh.dueAmount], [5000, 7500]);
  assert.equal(await ctx.balance(), 7500);
  // ...and the deleted payment is kept in the history
  assert.equal((await model('SupplierLedger').findById(later._id)).isDeleted, true);
});

test('supplier advance: it is used before new money and the screen agrees with the saved purchase', async () => {
  const ctx = await setup('PayAdv');
  await ctx.pay(2000); // advance, not linked to a bill
  assert.equal(await ctx.balance(), -2000);
  const shown = screen(-2000, 0);
  assert.deepEqual([shown.advanceUsed, shown.payableNow, shown.billDue, shown.finalBalance], [2000, 9500, 9500, 9500]);
  const { purchase: saved } = await ctx.purchase({ paidAmount: 0 });
  assert.deepEqual([saved.advanceUsed, saved.paidAmount, saved.dueAmount], [2000, 0, 9500]);
  assert.equal(await ctx.balance(), 9500);
});

test('more than what is owed is refused at purchase time and nothing is saved', async () => {
  const ctx = await setup('PayOver');
  assert.equal(screen(0, 11500.01).isOverpaid, true);
  await assert.rejects(ctx.purchase({ paidAmount: 11500.01 }), /more than the ₹11,500 owed/);
  await assert.rejects(ctx.purchase({ paidAmount: -1 }), /zero or more/);
  await assert.rejects(ctx.purchase({ paidAmount: 'abc' }), /zero or more/);
  assert.equal(await model('Purchase').countDocuments({ userId: ctx.shop.userId }), 0);
  assert.equal(await model('SupplierLedger').countDocuments({ userId: ctx.shop.userId }), 0);
  assert.equal(await ctx.balance(), 0);

  // With older dues, up to bill + dues may be paid with the bill
  await ctx.purchase({}, 100);
  await assert.rejects(ctx.purchase({ paidAmount: 12500.01 }), /earlier dues ₹1,000/);
  const { purchase: ok } = await ctx.purchase({ paidAmount: 12500 });
  assert.deepEqual([ok.paidAmount, ok.dueAmount], [12500, 0]);
  assert.equal(await ctx.balance(), 0);
});

test('a payment linked to a bill cannot be more than is still due on it, also when restored', async () => {
  const ctx = await setup('PayLinked');
  const { purchase: bill } = await ctx.purchase({ paidAmount: 5000 });
  await assert.rejects(ctx.pay(6500.01, bill._id), /more than the ₹6,500 still due/);
  const first = await ctx.pay(4000, bill._id);
  await assert.rejects(ctx.pay(2501, bill._id), /₹2,500 still due/);
  await supplierService.softDeletePayment(String(first._id), ctx.shop.userId, 'DELETE');
  await ctx.pay(6500, bill._id); // bill now fully paid
  await assert.rejects(supplierService.restorePayment(String(first._id), ctx.shop.userId), /still due/);
  const fresh = await model('Purchase').findById(bill._id).lean();
  assert.deepEqual([fresh.paidAmount, fresh.dueAmount], [11500, 0]);
  assert.equal(await ctx.balance(), 0);
  assert.equal((await model('SupplierLedger').findById(first._id)).isDeleted, true, 'refused restore leaves it deleted');
  // An extra amount not linked to a bill is still accepted and becomes an advance
  await ctx.pay(1000);
  assert.equal(await ctx.balance(), -1000);
});

test('payments are separated by shop: another shop cannot pay or see this bill', async () => {
  const ctx = await setup('PayTenantA');
  const other = await createShop('PayTenantB');
  const { purchase: bill } = await ctx.purchase({});
  await assert.rejects(
    supplierService.recordSupplierPayment(ctx.supplierId, { amount: 100, purchaseId: String(bill._id) }, other.userId),
    /Supplier not found/
  );
  await assert.rejects(
    supplierService.recordSupplierPayment(String(other.supplier._id), { amount: 100, purchaseId: String(bill._id) }, other.userId),
    /not found for this supplier/
  );
  assert.equal((await model('Purchase').findById(bill._id)).dueAmount, 11500);
});

test('the screen and the server split payments identically (1,000 random cases)', () => {
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let i = 0; i < 1000; i += 1) {
    const args = {
      totalInvoiceAmount: Math.round(rnd() * 5000000) / 100,
      supplierBalance: Math.round((rnd() - 0.5) * 4000000) / 100,
      paidAmount: Math.round(rnd() * 6000000) / 100,
    };
    const s = screenAllocation(args);
    assert.deepEqual(s, serverAllocation(args));
    if (!s.isOverpaid) {
      // the parts always add up exactly (in paise)
      assert.equal(Math.round(s.toEarlierDues * 100) + Math.round(s.towardBill * 100), Math.round(s.paidAmount * 100));
      assert.equal(Math.round(s.towardBill * 100) + Math.round(s.billDue * 100), Math.round(s.payableNow * 100));
    }
  }
});

test('supplier list totals come from the database and match the old row-by-row calculation', async () => {
  const ctx = await setup('SupList');
  const { purchase: p1 } = await ctx.purchase({ paidAmount: 1500.5 });
  await ctx.purchase({}, 99.99);
  await ctx.pay(2000, p1._id);
  await ctx.pay(300);
  const removed = await ctx.pay(111);
  await supplierService.softDeletePayment(String(removed._id), ctx.shop.userId, 'DELETE');
  // Old automatic rows (PAY-PUR-) are never counted as payments; returns and refunds are summed
  await model('SupplierLedger').create([
    { userId: ctx.shop.userId, supplierId: ctx.supplierId, transactionType: 'PAYMENT', paidAmount: 777, runningBalance: 0, referenceNumber: 'PAY-PUR-OLD', date: new Date('2030-01-01') },
    { userId: ctx.shop.userId, supplierId: ctx.supplierId, transactionType: 'RETURN', returnAmount: 250.25, runningBalance: 0, date: new Date() },
    { userId: ctx.shop.userId, supplierId: ctx.supplierId, transactionType: 'REFUND', refundAmount: 50, runningBalance: 0, date: new Date() },
  ]);
  const other = await setup('SupListOther'); // another shop's ledger is never counted
  await other.purchase({ paidAmount: 100 });

  // Reference: the previous implementation, over the same rows
  const rows = await model('SupplierLedger').find({ userId: ctx.shop.userId, supplierId: ctx.supplierId, isDeleted: { $ne: true } }).sort({ date: -1 }).lean();
  const ref = { gross: 0, returns: 0, refunds: 0, payments: 0, lastPurchaseDate: null, lastPaymentDate: null, lastPaymentAmount: 0 };
  for (const r of rows) {
    if (r.transactionType === 'PURCHASE') { ref.gross += r.purchaseAmount || 0; ref.lastPurchaseDate ||= r.date; }
    if (r.transactionType === 'RETURN') ref.returns += r.returnAmount || 0;
    if (r.transactionType === 'REFUND') ref.refunds += r.refundAmount || 0;
    if ((r.paidAmount || 0) > 0 && !(r.transactionType === 'PAYMENT' && r.referenceNumber?.startsWith('PAY-PUR-'))) {
      ref.payments += r.paidAmount;
      if (!ref.lastPaymentDate) { ref.lastPaymentDate = r.date; ref.lastPaymentAmount = r.paidAmount; }
    }
  }
  const { suppliers, summaryStats } = await supplierService.getAllSuppliers({}, ctx.shop.userId);
  const s = suppliers.find((x) => String(x._id) === ctx.supplierId);
  const r2 = (n) => Math.round(n * 100) / 100;
  assert.deepEqual(
    [s.grossPurchases, s.purchaseReturns, s.totalRefunds, s.totalPayments, s.netPurchases],
    [r2(ref.gross), r2(ref.returns), r2(ref.refunds), r2(ref.payments), r2(ref.gross - ref.returns)]
  );
  assert.equal(new Date(s.lastPurchaseDate).getTime(), new Date(ref.lastPurchaseDate).getTime());
  assert.equal(new Date(s.lastPaymentDate).getTime(), new Date(ref.lastPaymentDate).getTime());
  assert.equal(s.lastPaymentAmount, ref.lastPaymentAmount);
  assert.equal(summaryStats.grossPurchasesAmount, r2(ref.gross));
  assert.deepEqual([s.grossPurchases, s.totalPayments], [11500 + 999.9, 1500.5 + 2000 + 300]);
});

test('purchase and bill lists return at most 200 rows per page and ignore bad paging values', async () => {
  const ctx = await setup('PageCap');
  const { salesInvoiceService } = await import('../src/modules/sales/services/salesInvoice.service.js');
  await ctx.purchase({});
  const big = await purchaseService.getAllPurchases({ limit: '20000', page: 'abc' }, ctx.shop.userId);
  assert.deepEqual([big.limit, big.page, big.purchases.length], [200, 1, 1]);
  const bills = await salesInvoiceService.getAllInvoices({ limit: '20000', page: 'x' }, ctx.shop.userId);
  assert.equal(bills.pagination?.limit ?? bills.limit, 200);
});
