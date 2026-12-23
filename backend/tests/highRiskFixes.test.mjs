import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';
import { supplierReturnValue } from '../../frontend/src/utils/supplierReturnValue.js';
import { calculateInvoiceTotals, savedInvoiceGstOptions } from '../../frontend/src/utils/pricing.js';

const read = (path) => fs.readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const { purchaseService } = await import('../src/modules/purchases/services/purchase.service.js');
const { purchaseReturnService } = await import('../src/modules/purchases/services/purchaseReturn.service.js');
const { reportsService } = await import('../src/modules/reports/services/reports.service.js');
const { shopSettingsService } = await import('../src/modules/settings/services/shopSettings.service.js');
const { salesInvoiceService } = await import('../src/modules/sales/services/salesInvoice.service.js');
const { invalidateShopSettingsCache } = await import('../src/utils/shopSettingsCache.utils.js');
const { runEnsureIndexes } = await import('../src/scripts/ensureIndexes.js');
await import('../src/modules/auth/revokedAccessToken.model.js');
const model = (name) => mongoose.model(name);
before(() => connectTestDb());
after(closeTestDb);

const balanceOf = async (shop) => (await model('Supplier').findById(shop.supplier._id)).outstandingBalance;
const buyWithGst = async (shop, product, line, extra = {}) => (await purchaseService.createPurchase({
  supplierId: shop.supplier._id, ...extra, items: [{ productId: product._id, sellingPrice: 150, ...line }],
}, shop.userId)).purchase;

/** What the return screen shows for `quantity`: the same history data and calculation file it uses. */
const screenValue = async (shop, product, purchaseId, quantity) => {
  const history = await purchaseReturnService.getPurchaseHistoryForReturn(String(product._id), shop.userId);
  const option = history.matchingInvoices.find((o) => String(o.purchaseId) === String(purchaseId));
  return { option, ...supplierReturnValue(option.lineBasis, option.returned, quantity) };
};
const returnOf = async (shop, product, purchase, quantity, purchaseItemId) => {
  await purchaseReturnService.processSupplierReturn(
    { productId: product._id, purchaseId: purchase._id, purchaseItemId, quantity, reason: 'Damaged' }, shop.userId);
  return model('PurchaseReturn').findOne({ purchaseId: purchase._id }).sort({ createdAt: -1, _id: -1 }).lean();
};

// ── 1. Supplier return amounts ────────────────────────────────────────────────

test('supplier returns: the server and the screen use the identical calculation file', () => {
  assert.equal(read('../src/utils/supplierReturnValue.js'), read('../../frontend/src/utils/supplierReturnValue.js'));
});

test('supplier return with discount and GST: screen = server, and a full return clears the supplier liability exactly', async () => {
  const shop = await createShop('RetDiscGst');
  const p = await shop.product('Urea');
  // 3 × 33.33 = 99.99, 10% discount → 89.99 (rounded), GST 5% on top
  const purchase = await buyWithGst(shop, p, { quantity: 3, purchaseRate: 33.33, discount: 10, discountType: 'Percentage', purchaseGstRate: 5 });
  const owed = purchase.totalInvoiceAmount;
  assert.equal(await balanceOf(shop), owed);

  const first = await screenValue(shop, p, purchase._id, 1);
  assert.equal(first.option.purchasePrice, first.unitCost, 'the screen shows the cost after discount, before GST');
  assert.ok(first.option.purchasePrice < 33.33, 'not the rate before discount');
  const saved1 = await returnOf(shop, p, purchase, 1, first.option.purchaseItemId);
  assert.deepEqual([saved1.returnValue, saved1.taxAmount], [first.returnValue, first.taxAmount]);

  const rest = await screenValue(shop, p, purchase._id, 2);
  const saved2 = await returnOf(shop, p, purchase, 2, rest.option.purchaseItemId);
  assert.deepEqual([saved2.returnValue, saved2.taxAmount], [rest.returnValue, rest.taxAmount]);
  assert.equal(Math.round((saved1.returnValue + saved2.returnValue) * 100), Math.round(owed * 100), 'every paisa, GST included');
  assert.equal(Math.round((saved1.taxAmount + saved2.taxAmount) * 100), Math.round(purchase.taxAmount * 100));
  assert.equal(await balanceOf(shop), 0);
});

test('supplier return of a purchase whose rates include GST: unit cost excludes GST, value includes its share', async () => {
  const shop = await createShop('RetInclusive');
  const p = await shop.product('DAP');
  const purchase = await buyWithGst(shop, p, { quantity: 2, purchaseRate: 1180, purchaseGstRate: 18 }, { ratesIncludeGst: true });
  assert.deepEqual([purchase.taxableAmount, purchase.taxAmount, purchase.totalInvoiceAmount], [2000, 360, 2360]);
  const one = await screenValue(shop, p, purchase._id, 1);
  assert.deepEqual([one.option.purchasePrice, one.taxAmount, one.returnValue], [1000, 180, 1180]);
  const saved = await returnOf(shop, p, purchase, 1, one.option.purchaseItemId);
  assert.deepEqual([saved.purchasePrice, saved.taxAmount, saved.returnValue], [1000, 180, 1180]);
  assert.equal(await balanceOf(shop), 1180);
});

test('editing a supplier return up to the full quantity reverses the whole line, GST included', async () => {
  const shop = await createShop('RetEdit');
  const p = await shop.product('Potash');
  const purchase = await buyWithGst(shop, p, { quantity: 3, purchaseRate: 33.33, purchaseGstRate: 5 });
  const ret = await returnOf(shop, p, purchase, 1);
  await purchaseReturnService.updateSupplierReturn(String(ret._id), { quantity: 3 }, shop.userId);
  const edited = await model('PurchaseReturn').findById(ret._id).lean();
  assert.deepEqual([edited.returnValue, edited.taxAmount], [purchase.totalInvoiceAmount, purchase.taxAmount]);
  assert.equal(await balanceOf(shop), 0);
});

// ── 2. Logout index ───────────────────────────────────────────────────────────

test('logout records: the TTL index is declared, reported missing by db:indexes:check and created by db:indexes:apply', async () => {
  const quiet = { info() {}, warn() {}, error() {}, debug() {} };
  const RevokedAccessToken = model('RevokedAccessToken');
  assert.ok(RevokedAccessToken.schema.indexes().some(([keys, opts]) => keys.expiresAt === 1 && opts.expireAfterSeconds === 0));
  // Throw-away test database only: start without the index, as production does (autoIndex off)
  await RevokedAccessToken.createCollection().catch(() => {});
  await RevokedAccessToken.collection.dropIndex('expiresAt_1').catch(() => {});
  const ttl = async () => (await RevokedAccessToken.collection.indexes()).find((i) => i.key.expiresAt === 1);
  assert.equal(await ttl(), undefined);

  const check = await runEnsureIndexes({ isApply: false, logger: quiet });
  const report = check.details.find((d) => d.collectionName === RevokedAccessToken.collection.name);
  assert.equal(report.missing, 1, 'the check reports it');
  assert.equal(await ttl(), undefined, 'the check changes nothing');

  await runEnsureIndexes({ isApply: true, logger: quiet });
  const created = await ttl();
  assert.equal(created?.expireAfterSeconds, 0);
});

// ── 3. Saved invoice GST mode ─────────────────────────────────────────────────

test('a saved invoice keeps its GST mode: changing the shop setting affects new bills only', async () => {
  const shop = await createShop('SavedMode');
  const p = await shop.product('Seeds', { gstRate: 18 });
  await shop.buy(p, 20);
  const line = { productId: String(p._id), qty: 1, price: 1180, gstRate: 18 };
  const oldBill = await shop.sell(p, 1, { items: [line], paidAmount: 1392 });
  assert.deepEqual([oldBill.pricesIncludeGst, oldBill.totalAmount], [false, 1392]);

  await shopSettingsService.updateSettings(shop.userId, { pricesIncludeGst: true, gstType: 'IGST' });
  await invalidateShopSettingsCache(shop.userId);
  const newBill = await shop.sell(p, 1, { items: [line], paidAmount: 1180 });
  assert.deepEqual([newBill.pricesIncludeGst, newBill.totalAmount, newBill.gstType], [true, 1180, 'IGST']);

  // Editing the old bill (only notes/customer details can change) never re-prices it
  await salesInvoiceService.updateInvoice(String(oldBill._id), { notes: 'Edited after the setting changed' }, shop.userId);
  const stored = await model('SalesInvoice').findById(oldBill._id).lean();
  assert.deepEqual([stored.pricesIncludeGst, stored.gstType, stored.totalAmount, stored.taxAmount], [false, 'CGST_SGST', 1392, 212.4]);

  // The edit screen recalculates with the invoice's saved mode, not the shop's current one
  assert.deepEqual(savedInvoiceGstOptions(stored), { isGstEnabled: true, gstType: 'CGST_SGST', defaultGstRate: 0, pricesIncludeGst: false });
  const items = stored.items.map((it) => ({ quantity: it.quantity, unitPrice: it.unitPrice, gstRate: it.gstRate }));
  const screen = calculateInvoiceTotals({ items, manualDiscountValue: '0', manualDiscountType: 'amount', ...savedInvoiceGstOptions(stored) });
  assert.equal(screen.grandTotal, stored.totalAmount);
  const withShopSetting = calculateInvoiceTotals({ items, manualDiscountValue: '0', manualDiscountType: 'amount', ...savedInvoiceGstOptions({ pricesIncludeGst: true }) });
  assert.notEqual(withShopSetting.grandTotal, stored.totalAmount, 'the shop setting would have changed the total');
});

// ── 4. Purchase GST report ────────────────────────────────────────────────────

test('purchase GST report: GST given back on supplier returns is deducted', async () => {
  const shop = await createShop('RepPurchaseGst');
  const p = await shop.product('Zinc');
  const purchase = await buyWithGst(shop, p, { quantity: 10, purchaseRate: 100, purchaseGstRate: 18 });
  const report = () => reportsService.getBIAnalytics({}, String(shop.userId));
  const beforeReturn = (await report()).gstSummary.purchases;
  assert.deepEqual([beforeReturn.taxableAmount, beforeReturn.totalTax, beforeReturn.cgst, beforeReturn.sgst, beforeReturn.grossAmount], [1000, 180, 90, 90, 1180]);

  await returnOf(shop, p, purchase, 4);
  const afterReturn = (await report()).gstSummary.purchases;
  assert.deepEqual([afterReturn.taxableAmount, afterReturn.totalTax, afterReturn.cgst, afterReturn.sgst, afterReturn.grossAmount], [600, 108, 54, 54, 708]);
  assert.deepEqual(afterReturn.supplierReturns, { taxableAmount: 400, taxAmount: 72 });
});

// ── 5. Credit note deadline setting ───────────────────────────────────────────

test('credit note deadline: invalid values are refused; valid and empty values are saved (warning only)', async () => {
  const shop = await createShop('Deadline');
  for (const bad of ['13-01', '02-30', '11-31', '1130', 'abc', '00-10', 1130]) {
    await assert.rejects(shopSettingsService.updateSettings(shop.userId, { creditNoteDeadline: bad }), /MM-DD/, String(bad));
  }
  for (const good of ['11-30', '02-29', ' 09-30 ', '']) {
    const saved = await shopSettingsService.updateSettings(shop.userId, { creditNoteDeadline: good });
    assert.equal(saved.creditNoteDeadline, good.trim());
  }
});
