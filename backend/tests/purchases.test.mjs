import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';
import { calculatePurchaseTotals as screenTotals, purchaseLinePayload } from '../../frontend/src/utils/purchaseTotals.js';
import { toPaise, roundPaise } from '../src/utils/money.js';
import { formatAmount } from '../../frontend/src/utils/money.js';

const { purchaseService } = await import('../src/modules/purchases/services/purchase.service.js');
const { supplierService } = await import('../src/modules/suppliers/services/supplier.service.js');
const { calculatePurchaseTotals: serverTotals } = await import('../src/modules/purchases/purchaseCalculation.js');
const model = (name) => mongoose.model(name);
before(() => connectTestDb());
after(closeTestDb);

const setup = async (name) => {
  const shop = await createShop(name);
  const products = [await shop.product('Urea'), await shop.product('DAP')];
  const balance = async () => (await model('Supplier').findById(shop.supplier._id)).outstandingBalance;
  const purchase = (lines, extra = {}) => purchaseService.createPurchase({
    supplierId: shop.supplier._id,
    items: lines.map((l, i) => ({ productId: products[l.p ?? i]._id, sellingPrice: 300, ...l })),
    ...extra,
  }, shop.userId);
  return { shop, products, balance, purchase };
};

test('money helpers are exact to the paisa', () => {
  assert.equal(toPaise(266.5), 26650);
  assert.equal(toPaise(1.005), 101);
  assert.equal(toPaise(0.1 + 0.2), 30);
  assert.equal(toPaise(-2.675), -268);
  assert.equal(roundPaise(10 / 3), 3.33);
  assert.equal(formatAmount(266.5), '266.50');
  assert.equal(formatAmount(1234), '1,234');
});

test('Rs 266.50 stays Rs 266.50 in the purchase, batch, stock history and supplier balance', async () => {
  const { shop, balance, purchase } = await setup('Paise');
  const { purchase: saved } = await purchase([{ quantity: 1, purchaseRate: 266.5 }]);
  assert.deepEqual([saved.subtotal, saved.totalInvoiceAmount, saved.dueAmount], [266.5, 266.5, 266.5]);
  const batch = await model('ProductBatch').findOne({ purchaseId: saved._id });
  assert.equal(batch.purchaseRate, 266.5);
  assert.equal((await model('PurchaseItem').findOne({ purchaseId: saved._id })).purchaseRate, 266.5);
  assert.equal((await model('StockLedger').findOne({ referenceId: saved._id })).purchaseRate, 266.5);
  assert.equal(await balance(), 266.5);
  const { purchase: second } = await purchase([{ quantity: 100, purchaseRate: 266.5 }]);
  assert.equal(second.totalInvoiceAmount, 26650);
  assert.equal(await balance(), 26916.5);
  void shop;
});

test('purchase discounts are saved and reduce what is owed to the supplier', async () => {
  const { balance, purchase } = await setup('Discount');
  const { purchase: saved } = await purchase([
    { quantity: 10, purchaseRate: 1000, discount: 5, discountType: 'Percentage' },
    { quantity: 4, purchaseRate: 250, discount: 75, discountType: 'Amount' },
  ], { paidAmount: 5000 });
  assert.deepEqual([saved.subtotal, saved.discountAmount, saved.totalInvoiceAmount], [11000, 575, 10425]);
  assert.deepEqual([saved.paidAmount, saved.dueAmount], [5000, 5425]);
  assert.equal(await balance(), 5425);
  const items = await model('PurchaseItem').find({ purchaseId: saved._id }).sort({ _id: 1 });
  assert.deepEqual(items.map((i) => [i.discountPercent, i.discountAmount, i.lineTotal]), [[5, 500, 9500], [0, 75, 925]]);
  const batches = await model('ProductBatch').find({ purchaseId: saved._id }).sort({ _id: 1 });
  assert.deepEqual(batches.map((b) => [b.purchaseRate, b.discount]), [[950, null], [231.25, null]], 'cost after discount; selling discount untouched');
});

test('the purchase screen and the server calculate identical totals (500 random purchases)', () => {
  let seed = 7;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  for (let n = 0; n < 500; n += 1) {
    const items = Array.from({ length: pick([1, 2, 3, 5]) }, () => ({
      quantity: pick([1, 3, 10, 2.5, 100]), purchaseRate: pick([266.5, 99.99, 1350, 0.35, 45]),
      discount: pick(['', 0, 2.5, 10, 33.333, 15.75, 400]), discountType: pick(['Percentage', 'Amount']),
    }));
    const screen = screenTotals(items);
    const server = serverTotals(items.map(purchaseLinePayload));
    assert.equal(server.totalInvoiceAmount, screen.totalInvoiceAmount, JSON.stringify(items));
    assert.equal(server.discountAmount, screen.totalDiscount, JSON.stringify(items));
  }
});

test('invalid quantities, rates, discounts and payments are refused, nothing is saved', async () => {
  const { shop, purchase } = await setup('Invalid');
  for (const [line, extra, message] of [
    [{ quantity: 0, purchaseRate: 10 }, {}, /more than zero/],
    [{ quantity: -5, purchaseRate: 10 }, {}, /more than zero/],
    [{ quantity: 'abc', purchaseRate: 10 }, {}, /more than zero/],
    [{ quantity: undefined, purchaseRate: 10 }, {}, /more than zero/],
    [{ quantity: 2.5, purchaseRate: 10 }, {}, /whole/],
    [{ quantity: 1, purchaseRate: -10 }, {}, /negative/],
    [{ quantity: 1, purchaseRate: 10, discount: 120 }, {}, /100%/],
    [{ quantity: 1, purchaseRate: 10, discount: -1 }, {}, /Discount/],
    [{ quantity: 1, purchaseRate: 10 }, { paidAmount: -500 }, /Paid amount/],
  ]) {
    await assert.rejects(purchase([line], extra), message, JSON.stringify(line));
  }
  await assert.rejects(purchaseService.createPurchase({ supplierId: shop.supplier._id, items: [{ quantity: 1, purchaseRate: 1 }] }, shop.userId), /needs a product/);
  assert.equal(await model('Purchase').countDocuments({ userId: shop.userId }), 0);
  assert.equal(await model('ProductBatch').countDocuments({ userId: shop.userId }), 0);
});

test('decimal quantities are accepted for units that allow them', async () => {
  const { shop, purchase } = await setup('Kg');
  await model('Unit').updateOne({ _id: shop.unit._id }, { allowDecimals: true });
  const { purchase: saved } = await purchase([{ quantity: 2.5, purchaseRate: 80 }]);
  assert.equal(saved.totalInvoiceAmount, 200);
});

test('purchase numbers stay unique and gap-free when saved at the same moment', async () => {
  const { shop, balance, purchase } = await setup('Numbers');
  await model('Purchase').collection.insertOne({ userId: shop.userId, purchaseNumber: 'PUR-20260101-00041', isDeleted: true });
  const results = await Promise.all(Array.from({ length: 10 }, () => purchase([{ quantity: 1, purchaseRate: 100 }], { paidAmount: 30 })));
  const serials = results.map((r) => Number(r.purchase.purchaseNumber.split('-')[2])).sort((a, b) => a - b);
  assert.deepEqual(serials, Array.from({ length: 10 }, (_, i) => 42 + i));
  assert.equal(await balance(), 700);
});

test('simultaneous purchases and payments for one supplier keep the balance right', async () => {
  const { shop, balance, purchase } = await setup('Busy');
  await Promise.all([
    ...Array.from({ length: 5 }, () => purchase([{ quantity: 2, purchaseRate: 500 }], { paidAmount: 100 })),
    ...Array.from({ length: 5 }, () => supplierService.recordSupplierPayment(String(shop.supplier._id), { amount: 50 }, shop.userId)),
  ]);
  assert.equal(await balance(), 5 * 900 - 5 * 50);
  const ledgerSum = (await model('SupplierLedger').find({ supplierId: shop.supplier._id, isDeleted: false }))
    .reduce((s, e) => s + (e.transactionType === 'PURCHASE' ? e.purchaseAmount - e.paidAmount : -e.paidAmount), 0);
  assert.equal(ledgerSum, await balance());
});

test('a later supplier payment adds to what was paid with the bill instead of replacing it', async () => {
  const { shop, balance, purchase } = await setup('LaterPay');
  const { purchase: saved } = await purchase([{ quantity: 10, purchaseRate: 1000 }], { paidAmount: 4000 });
  await supplierService.recordSupplierPayment(String(shop.supplier._id), { amount: 1000, purchaseId: String(saved._id) }, shop.userId);
  const after = await model('Purchase').findById(saved._id);
  assert.deepEqual([after.paidAmount, after.dueAmount], [5000, 5000]);
  assert.equal(await balance(), 5000);
  // Purchases saved before this fix (no initialPaidTowardPurchase) recover the amount from their ledger entry
  await model('Purchase').collection.updateOne({ _id: saved._id }, { $unset: { initialPaidTowardPurchase: '' } });
  const payment = await supplierService.recordSupplierPayment(String(shop.supplier._id), { amount: 500, purchaseId: String(saved._id) }, shop.userId);
  assert.deepEqual([(await model('Purchase').findById(saved._id)).paidAmount, (await model('Purchase').findById(saved._id)).dueAmount], [5500, 4500]);
  await supplierService.softDeletePayment(String(payment._id), shop.userId, 'DELETE');
  assert.deepEqual([(await model('Purchase').findById(saved._id)).dueAmount, await balance()], [5000, 5000]);
});

test('money paid with a bill first settles older dues; an advance is used before new money', async () => {
  const { shop, balance, purchase } = await setup('Advance');
  await purchase([{ quantity: 1, purchaseRate: 1000 }]);
  const { purchase: second } = await purchase([{ quantity: 1, purchaseRate: 600 }], { paidAmount: 1200 });
  assert.deepEqual([second.paidAmount, second.dueAmount], [1200, 400]);
  assert.equal(await balance(), 400);
  await supplierService.recordSupplierPayment(String(shop.supplier._id), { amount: 900 }, shop.userId);
  assert.equal(await balance(), -500);
  const { purchase: third } = await purchase([{ quantity: 1, purchaseRate: 300 }]);
  assert.deepEqual([third.advanceUsed, third.dueAmount], [300, 0]);
  assert.equal(await balance(), -200);
});

test('a purchase that fails half-way leaves nothing behind', async () => {
  const { shop, products, balance, purchase } = await setup('Fail');
  const StockLedger = model('StockLedger');
  const { create } = StockLedger;
  StockLedger.create = async () => { throw new Error('injected failure'); };
  try {
    await assert.rejects(purchase([{ quantity: 5, purchaseRate: 100 }, { quantity: 5, purchaseRate: 100 }]), /injected/);
  } finally {
    StockLedger.create = create;
  }
  assert.equal(await model('Purchase').countDocuments({ userId: shop.userId }), 0);
  assert.equal(await model('ProductBatch').countDocuments({ userId: shop.userId }), 0);
  assert.equal((await model('Product').findById(products[0]._id)).totalStock, 0);
  assert.equal(await balance(), 0);
  assert.equal(await model('InvoiceCounter').countDocuments({ userId: shop.userId, prefix: 'PUR' }), 0);
});

test('deleting and restoring a purchase: stock, history, payments and balance stay consistent', async () => {
  const { shop, products, balance, purchase } = await setup('Delete');
  const { purchase: kept } = await purchase([{ quantity: 50, purchaseRate: 10 }]);
  const { purchase: wrong } = await purchase([{ quantity: 20, purchaseRate: 10 }], { paidAmount: 0 });
  await supplierService.recordSupplierPayment(String(shop.supplier._id), { amount: 150, purchaseId: String(wrong._id) }, shop.userId);
  await shop.sell(products[0], 30); // all from the first batch
  const stock = async () => (await model('Product').findById(products[0]._id)).totalStock;
  assert.equal(await stock(), 40);

  await assert.rejects(purchaseService.softDeletePurchase(String(wrong._id), shop.userId, ''), /confirmation/);
  await assert.rejects(purchaseService.softDeletePurchase(String(kept._id), shop.userId, 'DELETE'), /already participated/);
  await purchaseService.softDeletePurchase(String(wrong._id), shop.userId, 'DELETE');
  assert.equal(await stock(), 20);
  assert.equal(await balance(), 500 - 150, 'the payment stays as supplier credit');
  const rows = await model('StockLedger').find({ referenceId: wrong._id }).sort({ _id: 1 });
  assert.deepEqual(rows.map((r) => [r.transactionType, r.quantity, r.isDeleted]), [['PURCHASE', 20, false], ['PURCHASE_DELETE_REVERSAL', -20, false]]);
  await assert.rejects(purchaseService.softDeletePurchase(String(wrong._id), shop.userId, 'DELETE'), /already deleted/);

  await purchaseService.restorePurchase(String(wrong._id), shop.userId);
  assert.equal(await stock(), 40);
  assert.equal(await balance(), 500 + 200 - 150);
  const restored = await model('Purchase').findById(wrong._id);
  assert.deepEqual([restored.isDeleted, restored.dueAmount], [false, 200]);
  await assert.rejects(purchaseService.restorePurchase(String(wrong._id), shop.userId), /not found/);
});

test('a purchase deletion that fails half-way changes nothing', async () => {
  const { shop, products, balance, purchase } = await setup('DeleteFail');
  const { purchase: saved } = await purchase([{ quantity: 20, purchaseRate: 10 }]);
  const SupplierLedger = model('SupplierLedger');
  const { updateMany } = SupplierLedger;
  SupplierLedger.updateMany = function patched() { throw new Error('injected failure'); };
  try {
    await assert.rejects(purchaseService.softDeletePurchase(String(saved._id), shop.userId, 'DELETE'), /injected/);
  } finally {
    SupplierLedger.updateMany = updateMany;
  }
  assert.equal((await model('Purchase').findById(saved._id)).isDeleted, false);
  assert.equal((await model('Product').findById(products[0]._id)).totalStock, 20);
  assert.equal((await model('ProductBatch').findOne({ purchaseId: saved._id })).currentStock, 20);
  assert.equal(await model('StockLedger').countDocuments({ referenceId: saved._id }), 1);
  assert.equal(await balance(), 200);
});

test('an old unique index on supplier mobile numbers is never dropped by the app', async () => {
  const shop = await createShop('Index');
  const collection = mongoose.connection.db.collection('suppliers');
  await collection.createIndex({ userId: 1, mobile: 1, name: 1 }, { unique: true, name: 'legacy_unique_mobile' });
  await supplierService.createSupplier({ name: 'Twin', mobile: '8111111111' }, shop.userId);
  await assert.rejects(
    supplierService.createSupplier({ name: 'Twin', mobile: '8111111111', allowDuplicateMobile: true }, shop.userId),
    /already uses mobile number/
  );
  await new Promise((resolve) => { setTimeout(resolve, 1500); });
  assert.ok((await collection.indexes()).some((i) => i.name === 'legacy_unique_mobile'), 'index still there');
  await collection.dropIndex('legacy_unique_mobile');
});
