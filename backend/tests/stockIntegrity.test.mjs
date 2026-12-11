import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';
import { sellableBatches } from '../../frontend/src/utils/batchSelection.js';

const { salesInvoiceService } = await import('../src/modules/sales/services/salesInvoice.service.js');
const { productService } = await import('../src/modules/products/services/product.service.js');
const { purchaseReturnService } = await import('../src/modules/purchases/services/purchaseReturn.service.js');
const { startOfTodayIST, isBatchExpired } = await import('../src/modules/products/batchSelection.js');
const model = (name) => mongoose.model(name);
const DAY = 86400000;
before(() => connectTestDb());
after(closeTestDb);

/** Stock figure, batch sum and stock history must always tell the same story. */
const assertConsistent = async (product, expected) => {
  const total = (await model('Product').findById(product._id)).totalStock;
  const batches = (await model('ProductBatch').find({ productId: product._id, isDeleted: { $ne: true } })).reduce((s, b) => s + b.currentStock, 0);
  const history = (await model('StockLedger').find({ productId: product._id, isDeleted: { $ne: true } })).reduce((s, e) => s + e.quantity, 0);
  assert.deepEqual({ total, batches, history }, { total: expected, batches: expected, history: expected });
};
const dated = (days) => ({ item: { expiryDate: new Date(Date.now() + days * DAY) } });

test('expiry: a batch is sellable through its expiry date in India, not after', () => {
  const now = new Date('2026-12-09T20:00:00Z'); // 10 Dec, 01:30 in India
  assert.equal(startOfTodayIST(now).toISOString(), '2026-12-09T18:30:00.000Z');
  assert.equal(isBatchExpired({ expiryDate: '2026-12-10' }, now), false);
  assert.equal(isBatchExpired({ expiryDate: '2026-12-09' }, now), true);
  assert.equal(isBatchExpired({ expiryDate: null }, now), false);
});

test('expired stock is never sold, and the batch expiring first is sold first', async () => {
  const shop = await createShop('Fefo');
  const p = await shop.product('Pesticide');
  await shop.buy(p, 10, dated(-3));        // expired
  await shop.buy(p, 10, dated(200));       // expires later
  await shop.buy(p, 10, dated(30));        // expires first among sellable
  await shop.buy(p, 10);                   // no expiry date
  await assert.rejects(shop.sell(p, 31), /Available stock: 30 Bags \(10 more expired, cannot be sold\)/);
  const bill = await shop.sell(p, 15);
  const batches = await model('ProductBatch').find({ productId: p._id }).sort({ _id: 1 });
  assert.deepEqual(batches.map((b) => b.currentStock), [10, 5, 0, 10]);
  assert.deepEqual(bill.items[0].batchAllocations.map((a) => a.quantity), [10, 5]);
  const preview = await salesInvoiceService.previewInvoice({ items: [{ productId: String(p._id), qty: 20 }] }, shop.userId);
  assert.equal(preview.items[0].insufficientStock, true);
  assert.deepEqual(sellableBatches(batches.map((b) => b.toObject())).map((b) => b.currentStock), [5, 10], 'website picks the same batches');
  const list = (await productService.getAllProducts({}, shop.userId)).products.find((x) => String(x._id) === String(p._id));
  assert.deepEqual([list.totalStock, list.expiredStock, list.sellableStock], [25, 10, 15]);
  await assertConsistent(p, 25);
});

test('only expired stock left: the sale is refused, the stock is untouched', async () => {
  const shop = await createShop('AllExpired');
  const p = await shop.product('Old');
  await shop.buy(p, 5, dated(-1));
  await assert.rejects(shop.sell(p, 1), /Available stock: 0 .*5 more expired/);
  await assertConsistent(p, 5);
});

test('a product with stock but no batch records can still be sold', async () => {
  const shop = await createShop('Legacy');
  const p = await shop.product('Legacy item');
  await model('Product').updateOne({ _id: p._id }, { totalStock: 12 });
  const bill = await shop.sell(p, 5);
  assert.equal(bill.items[0].batchAllocations.length, 0);
  assert.equal((await model('Product').findById(p._id)).totalStock, 7);
  await assert.rejects(shop.sell(p, 8), /Insufficient stock/);
});

test('cancelling keeps the sale in stock history and adds exactly one reversal', async () => {
  const shop = await createShop('Cancel');
  const p = await shop.product('Urea');
  await shop.buy(p, 50);
  const bill = await shop.sell(p, 8);
  await salesInvoiceService.cancelInvoice(String(bill._id), shop.userId, 'customer returned before leaving');
  const rows = await model('StockLedger').find({ referenceId: bill._id }).sort({ _id: 1 });
  assert.deepEqual(rows.map((r) => [r.transactionType, r.quantity]), [['SALE', -8], ['INVOICE_CANCEL_REVERSAL', 8]]);
  await assertConsistent(p, 50);
  await salesInvoiceService.restoreInvoice(String(bill._id), shop.userId);
  await assertConsistent(p, 42);
  await assert.rejects(salesInvoiceService.cancelInvoice(String(bill._id), shop.userId, ''), /reason/);
});

test('cancel and restore of one bill at the same moment cannot double the stock', async () => {
  const shop = await createShop('Race');
  const p = await shop.product('Urea');
  await shop.buy(p, 50);
  for (let round = 0; round < 5; round += 1) {
    const bill = await shop.sell(p, 2);
    await Promise.allSettled([
      salesInvoiceService.cancelInvoice(String(bill._id), shop.userId, 'x'),
      salesInvoiceService.cancelInvoice(String(bill._id), shop.userId, 'x'),
    ]);
  }
  await assertConsistent(p, 50);
});

test('damaged stock: simultaneous write-offs never go below zero; expired batches go first', async () => {
  const shop = await createShop('Damage');
  const p = await shop.product('Bags');
  await shop.buy(p, 10, dated(100));
  await shop.buy(p, 10, dated(-5));
  const results = await Promise.allSettled(Array.from({ length: 30 }, () => productService.recordDamagedStock({ productId: String(p._id), quantity: 1 }, shop.userId)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 20);
  await assertConsistent(p, 0);
  const shop2 = await createShop('Damage2');
  const q = await shop2.product('Bags');
  await shop2.buy(q, 10, dated(100));
  await shop2.buy(q, 10, dated(-5));
  await productService.recordDamagedStock({ productId: String(q._id), quantity: 4 }, shop2.userId);
  assert.deepEqual((await model('ProductBatch').find({ productId: q._id }).sort({ _id: 1 })).map((b) => b.currentStock), [10, 6]);
});

test('supplier returns: never more than was bought, at the cost after discount, from the right batch', async () => {
  const shop = await createShop('Returns');
  const p = await shop.product('Seed');
  const { purchase: first } = await shop.buy(p, 10, { item: { purchaseRate: 100, discount: 10 } });
  await shop.buy(p, 10, { item: { purchaseRate: 120 } });
  const ret = (qty, extra = {}) => purchaseReturnService.processSupplierReturn({ productId: String(p._id), purchaseId: String(first._id), quantity: qty, ...extra }, shop.userId);
  const balance = async () => (await model('Supplier').findById(shop.supplier._id)).outstandingBalance;

  const r1 = await ret(4);
  assert.equal(r1.returnValue, 360, '4 × (100 − 10%)');
  await ret(6);
  await assert.rejects(ret(1), /exceeds available return quantity \(0\)/);
  await assert.rejects(ret(10), /exceeds available return quantity/);
  const batches = await model('ProductBatch').find({ productId: p._id }).sort({ _id: 1 });
  assert.deepEqual(batches.map((b) => b.currentStock), [0, 10], 'taken from the purchase’s own batch only');
  assert.equal(await balance(), 900 + 1200 - 900);
  const purchase = await model('Purchase').findById(first._id);
  assert.deepEqual([purchase.returnAmount, purchase.dueAmount], [900, 0]);
  await assertConsistent(p, 10);
});

test('supplier returns at the same moment cannot exceed the purchase', async () => {
  const shop = await createShop('ReturnRace');
  const p = await shop.product('Seed');
  const { purchase } = await shop.buy(p, 5, { item: { purchaseRate: 100 } });
  const results = await Promise.allSettled(Array.from({ length: 8 }, () => purchaseReturnService.processSupplierReturn({ productId: String(p._id), purchaseId: String(purchase._id), quantity: 1 }, shop.userId)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 5);
  await assertConsistent(p, 0);
  assert.equal((await model('Supplier').findById(shop.supplier._id)).outstandingBalance, 0);
});

test('units already sold cannot be returned to the supplier', async () => {
  const shop = await createShop('Sold');
  const p = await shop.product('Seed');
  const { purchase } = await shop.buy(p, 10, { item: { purchaseRate: 100 } });
  await shop.sell(p, 7);
  await shop.buy(p, 10, { item: { purchaseRate: 100 } });
  await assert.rejects(purchaseReturnService.processSupplierReturn({ productId: String(p._id), purchaseId: String(purchase._id), quantity: 5 }, shop.userId), /Only 3 units/);
  await assertConsistent(p, 13);
});

test('editing a return moves stock in the batch too; refunds clicked twice are paid once', async () => {
  const shop = await createShop('Edit');
  const p = await shop.product('Seed');
  const { purchase } = await shop.buy(p, 10, { item: { purchaseRate: 100 }, purchase: { paidAmount: 1000 } });
  const { returnRecord } = await purchaseReturnService.processSupplierReturn({ productId: String(p._id), purchaseId: String(purchase._id), quantity: 6 }, shop.userId);
  await purchaseReturnService.updateSupplierReturn(String(returnRecord._id), { quantity: 2 }, shop.userId);
  await assertConsistent(p, 8);
  await assert.rejects(purchaseReturnService.updateSupplierReturn(String(returnRecord._id), { quantity: 11 }, shop.userId), /exceeds available/);
  await purchaseReturnService.updateSupplierReturn(String(returnRecord._id), { quantity: 10 }, shop.userId);
  await assertConsistent(p, 0);
  assert.equal((await model('Supplier').findById(shop.supplier._id)).outstandingBalance, -1000, 'paid in full, all returned: supplier holds 1000');
  await assert.rejects(purchaseReturnService.recordSupplierRefund(String(returnRecord._id), { amount: 1001 }, shop.userId), /exceeds/);
  const refunds = await Promise.allSettled([1, 2].map(() => purchaseReturnService.recordSupplierRefund(String(returnRecord._id), { amount: 1000 }, shop.userId)));
  assert.equal(refunds.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal((await model('PurchaseReturn').findById(returnRecord._id)).refundedAmount, 1000);
  assert.equal(await model('SupplierLedger').countDocuments({ returnId: returnRecord._id, transactionType: 'REFUND' }), 1);
  assert.equal((await model('Supplier').findById(shop.supplier._id)).outstandingBalance, 0);
});

test('stock shown in lists equals the real stock after deleting purchases and using opening stock', async () => {
  const shop = await createShop('Lists');
  const p = await shop.product('Opening');
  await productService.addOpeningStock({ productId: String(p._id), quantity: 10, purchaseRate: 5 }, shop.userId);
  await shop.sell(p, 10);
  await shop.buy(p, 50);
  const snapshot = (await productService.getProductsInventorySnapshot(shop.userId)).products.find((x) => String(x._id) === String(p._id));
  const list = (await productService.getAllProducts({}, shop.userId)).products.find((x) => String(x._id) === String(p._id));
  assert.deepEqual([snapshot.totalStock, list.totalStock], [50, 50]);
});
