// Regression tests for the QA audit fixes B1–B18 and B9: mixed-GST batches, inactive products, batch-wise
// stock history, FIFO by purchase date, supplier ledger order/aging, reports, inventory outward, product
// validation, discounts and the advertisement grant race. Fictional data on the throwaway local test database.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';

const { salesInvoiceService } = await import('../src/modules/sales/services/salesInvoice.service.js');
const { salesReturnService } = await import('../src/modules/sales/services/salesReturn.service.js');
const { productService } = await import('../src/modules/products/services/product.service.js');
const { supplierService, ageSupplierBalance } = await import('../src/modules/suppliers/services/supplier.service.js');
const { purchaseService } = await import('../src/modules/purchases/services/purchase.service.js');
const { reportsService } = await import('../src/modules/reports/services/reports.service.js');
const { gstReportService } = await import('../src/modules/reports/services/gstReport.service.js');
const { dashboardService } = await import('../src/modules/dashboard/services/dashboard.service.js');
const { shopSettingsService } = await import('../src/modules/settings/services/shopSettings.service.js');
const { invalidateShopSettingsCache } = await import('../src/utils/shopSettingsCache.utils.js');
const backendPricing = await import('../src/utils/pricingUtils.js');
const websitePricing = await import('../../frontend/src/utils/pricing.js');
const backendBatchOrder = await import('../src/modules/products/batchSelection.js');
const websiteBatchOrder = await import('../../frontend/src/utils/batchSelection.js');

const model = (name) => mongoose.model(name);
const DAY = 24 * 60 * 60 * 1000;
const daysAgo = (d) => new Date(Date.now() - d * DAY);
let shop;
let farmer;

before(async () => {
  await connectTestDb();
  shop = await createShop('QaFixes');
  farmer = await shop.customer('Fictional QA Farmer');
  await model('Customer').updateOne({ _id: farmer._id }, { $set: { creditLimit: 1e8 } });
});
after(closeTestDb);

/** A bill on credit for the test farmer (no payment, so the totals need not be known in advance). */
const billOnCredit = (items, extra = {}) => salesInvoiceService.createInvoice({
  customerId: String(farmer._id), customerName: farmer.name, customerMobile: farmer.mobile, customerType: 'ADDED',
  paidAmount: 0, items, ...extra,
}, shop.userId);
const line = (product, qty, extra = {}) => ({ productId: String(product._id), qty, price: 100, ...extra });
const batchOf = async (purchaseResult) => model('ProductBatch').findById(purchaseResult.items[0].batchId).lean();
const saleRows = (invoice, type = 'SALE') => model('StockLedger').find({ referenceId: invoice._id, transactionType: type }).sort({ createdAt: 1, _id: 1 }).lean();

/** A product with two batches: 10 bags at 5 % GST (bought earlier, cost 50) and 10 bags at 12 % (cost 60). */
const mixedGstProduct = async (name) => {
  const product = await shop.product(name, { gstRate: 5 });
  const low = await shop.buy(product, 10, { item: { gstRate: 5, purchaseRate: 50 }, purchase: { purchaseDate: daysAgo(3) } });
  const high = await shop.buy(product, 10, { item: { gstRate: 12, purchaseRate: 60 }, purchase: { purchaseDate: daysAgo(1) } });
  return { product, lowBatch: await batchOf(low), highBatch: await batchOf(high) };
};

// ── B1: one line drawing from batches with different GST rates ─────────────────────────────────────────────
test('B1: a line spanning a 5 % and a 12 % batch is split per batch, each taxed at its own rate', async () => {
  const { product, lowBatch, highBatch } = await mixedGstProduct('Fictional Mixed GST Urea');
  // The website sends the first batch's rate (5 %) for the whole line
  const { invoice } = await billOnCredit([line(product, 15, { gstRate: 5 })]);

  const parts = invoice.items.map((i) => ({ qty: i.quantity, gst: i.gstRate, batch: i.batchNumber, tax: i.gstAmount ?? i.taxAmount, taxable: i.taxableAmount }));
  assert.equal(parts.length, 2, 'two lines, one per batch');
  assert.deepEqual(parts.map((p) => [p.qty, p.gst, p.batch]), [[10, 5, lowBatch.batchNumber], [5, 12, highBatch.batchNumber]]);
  for (const p of parts) assert.equal(p.tax, Math.round(p.taxable * p.gst) / 100, 'each part taxed at its own rate');
  assert.ok(Math.abs(invoice.taxAmount - parts.reduce((s, p) => s + p.tax, 0)) < 0.011, 'bill GST is the sum of the parts');

  // GST report shows both rates
  const report = await gstReportService.getGstReport(shop.userId, { period: 'THIS_MONTH' });
  const rateRow = (r) => report.rateWise.sales.find((row) => row.rate === r);
  assert.ok(rateRow(5)?.gross.taxableAmount >= parts[0].taxable, '5 % row has the first batch');
  assert.ok(rateRow(12)?.gross.taxableAmount >= parts[1].taxable, '12 % row has the second batch');
});

test('B1: the bill preview splits the same way, so the screen shows what will be saved', async () => {
  const { product } = await mixedGstProduct('Fictional Mixed GST Preview');
  const preview = await salesInvoiceService.previewInvoice({ items: [{ productId: String(product._id), qty: 15 }] }, shop.userId);
  assert.deepEqual(preview.items.map((i) => [i.quantity, i.gstRate]), [[10, 5], [5, 12]]);
  assert.equal(preview.items[1].fifoSplitNotice, 'Next batch: 12% GST');
});

test('B1: a line inside one batch keeps one line; same-rate batches are not split', async () => {
  const product = await shop.product('Fictional Same Rate DAP', { gstRate: 5 });
  await shop.buy(product, 10, { item: { gstRate: 5 } });
  await shop.buy(product, 10, { item: { gstRate: 5 } });
  const { invoice } = await billOnCredit([line(product, 15, { gstRate: 5 })]);
  assert.equal(invoice.items.length, 1);
  assert.equal(invoice.items[0].gstRate, 5);
  assert.equal(invoice.items[0].batchAllocations.length, 2);
});

test('B1: the line discount applies to every split part alike (same total as one line)', async () => {
  const { product } = await mixedGstProduct('Fictional Mixed GST Discount');
  const { invoice } = await billOnCredit([line(product, 15, { gstRate: 5, discType: 'Amount', discVal: 10, discountType: 'Amount' })]);
  assert.equal(invoice.items.length, 2);
  assert.deepEqual(invoice.items.map((i) => i.discountAmount), [100, 50], '₹10 off each of 10 and 5 bags');
  const pct = await billOnCredit([line((await mixedGstProduct('Fictional Mixed GST Pct')).product, 15, { gstRate: 5, discountPct: 10, discountType: 'Percentage' })]);
  assert.deepEqual(pct.invoice.items.map((i) => i.discountAmount), [100, 50], '10 % of each part');
});

test('B1: with GST switched off a mixed line is not split for GST and carries 0 %', async () => {
  const other = await createShop('QaNoGst');
  await shopSettingsService.updateSettings(other.userId, { isGstEnabled: false });
  invalidateShopSettingsCache(other.userId);
  const product = await other.product('Fictional No GST Urea', { gstRate: 5 });
  await other.buy(product, 10, { item: { gstRate: 5 } });
  await other.buy(product, 10, { item: { gstRate: 12 } });
  const invoice = await other.sell(product, 15, { paidAmount: 1500 });
  assert.equal(invoice.items.length, 1);
  assert.equal(invoice.items[0].gstRate, 0);
});

// ── B2 / B13 / B12: which products and rates a bill may use ─────────────────────────────────────────────────
test('B2: a deactivated product cannot be billed, even from a stale tab, and the preview flags it', async () => {
  const product = await shop.product('Fictional Deactivated Potash', { code: 'QA-DEACT-1' });
  await shop.buy(product, 10);
  await productService.deactivateProduct(String(product._id), shop.userId);
  await assert.rejects(billOnCredit([line(product, 1)]), (err) => err.statusCode === 400 && /deactivated and cannot be billed/.test(err.message));
  await assert.rejects(billOnCredit([{ productId: 'QA-DEACT-1', qty: 1, price: 100 }]), /deactivated/, 'by product code too');
  const preview = await salesInvoiceService.previewInvoice({ items: [{ productId: String(product._id), qty: 1 }] }, shop.userId);
  assert.equal(preview.items[0].productInactive, true);
  assert.equal(preview.items[0].insufficientStock, true);
  assert.equal((await model('Product').findById(product._id)).totalStock, 10, 'no stock taken');
});

test('B13: a line naming the product by code or name is billed against that product', async () => {
  const product = await shop.product('Fictional Coded Zinc', { code: 'QA-ZINC-7' });
  await shop.buy(product, 10);
  const { invoice } = await billOnCredit([{ productId: 'QA-ZINC-7', qty: 2, price: 100, gstRate: 0 }]);
  assert.equal(String(invoice.items[0].productId), String(product._id));
  assert.equal(invoice.items[0].productName, 'Fictional Coded Zinc');
  const byName = await billOnCredit([{ productId: 'fictional coded zinc', qty: 1, price: 100, gstRate: 0 }]);
  assert.equal(String(byName.invoice.items[0].productId), String(product._id));
  assert.equal((await model('Product').findById(product._id)).totalStock, 7);
  await assert.rejects(billOnCredit([{ productId: 'NO-SUCH-CODE', qty: 1, price: 100 }]), /not found/);
});

test('B12: a GST rate that is not a number is refused instead of quietly replaced', async () => {
  const product = await shop.product('Fictional GST Text', { gstRate: 5 });
  await shop.buy(product, 5);
  await assert.rejects(billOnCredit([line(product, 1, { gstRate: 'abc' })]), (err) => err.statusCode === 400 && /must be a number/.test(err.message));
  await assert.rejects(billOnCredit([line(product, 1, { gstPercent: 'five' })]), /must be a number/);
  const ok = await billOnCredit([line(product, 1, { gstRate: '5' })]);
  assert.equal(ok.invoice.items[0].gstRate, 5, 'a number sent as text is still fine');
});

// ── B3: batch-wise stock history ─────────────────────────────────────────────────────────────────────────────
test('B3: sale, cancel and restore write one stock-history row per batch with that batch\'s cost', async () => {
  const { product, lowBatch, highBatch } = await mixedGstProduct('Fictional History Urea');
  const { invoice } = await billOnCredit([line(product, 15, { gstRate: 5 })]);

  const sale = await saleRows(invoice);
  assert.deepEqual(sale.map((r) => [r.batchNumber, r.quantity, r.purchaseRate, r.previousStock, r.currentStock]), [
    [lowBatch.batchNumber, -10, 50, 20, 10],
    [highBatch.batchNumber, -5, 60, 10, 5],
  ]);
  assert.deepEqual(sale.map((r) => String(r.batchId)), [String(lowBatch._id), String(highBatch._id)]);

  await salesInvoiceService.cancelInvoice(String(invoice._id), shop.userId, 'qa cancel');
  const cancel = await saleRows(invoice, 'INVOICE_CANCEL_REVERSAL');
  assert.deepEqual(cancel.map((r) => [r.batchNumber, r.quantity, r.purchaseRate, r.previousStock, r.currentStock]), [
    [lowBatch.batchNumber, 10, 50, 5, 15],
    [highBatch.batchNumber, 5, 60, 15, 20],
  ]);
  assert.equal((await model('Product').findById(product._id)).totalStock, 20);

  await salesInvoiceService.restoreInvoice(String(invoice._id), shop.userId);
  const restore = await saleRows(invoice, 'INVOICE_RESTORE_DEDUCTION');
  assert.deepEqual(restore.map((r) => [r.batchNumber, r.quantity, r.purchaseRate]), [[lowBatch.batchNumber, -10, 50], [highBatch.batchNumber, -5, 60]]);
  assert.equal((await model('Product').findById(product._id)).totalStock, 5);
  const batches = await model('ProductBatch').find({ productId: product._id }).sort({ createdAt: 1 }).lean();
  assert.deepEqual(batches.map((b) => b.currentStock), [0, 5]);

  // The product history lists the same rows
  const history = await productService.getProductHistory(String(product._id), shop.userId);
  const listed = history.stockHistory.filter((h) => h.type === 'SALE');
  assert.equal(listed.length, 2);
});

// ── B17: stock from before batches existed ───────────────────────────────────────────────────────────────────
test('B17: a line sold from stock without batches is costed at the product purchase rate', async () => {
  const product = await shop.product('Fictional Legacy Gypsum');
  await model('Product').updateOne({ _id: product._id }, { $set: { totalStock: 10, defaultPurchaseRate: 40 } });
  const { invoice } = await billOnCredit([line(product, 2, { gstRate: 0 })]);
  assert.equal(invoice.items[0].purchaseCostRate, 40);
  assert.equal(invoice.items[0].lineProfit, Math.round((invoice.items[0].taxableAmount - 80) * 100) / 100);
  const [row] = await saleRows(invoice);
  assert.equal(row.purchaseRate, 40);
  assert.equal(row.batchId, null);
});

// ── B4: FIFO by purchase date ────────────────────────────────────────────────────────────────────────────────
test('B4: stock bought earlier is sold first even when its purchase was entered later', async () => {
  const product = await shop.product('Fictional FIFO SSP');
  const enteredFirst = await shop.buy(product, 5, { item: { purchaseRate: 70 }, purchase: { purchaseDate: new Date() } });
  const boughtFirst = await shop.buy(product, 5, { item: { purchaseRate: 55 }, purchase: { purchaseDate: daysAgo(5) } });
  const { invoice } = await billOnCredit([line(product, 3, { gstRate: 0 })]);
  assert.equal(String(invoice.items[0].batchAllocations[0].batchId), String(boughtFirst.items[0].batchId));
  assert.equal(invoice.items[0].purchaseCostRate, 55, 'costed at the batch bought first');

  // The product screen lists the batch bought first as the one on sale, with its purchase date
  const view = await productService.getProductById(String(product._id), shop.userId);
  const active = view.batches.find((b) => b.status === 'ACTIVE');
  assert.equal(String(active._id), String(boughtFirst.items[0].batchId));
  assert.ok(active.fifoDate, 'the batch carries its purchase date');
  assert.ok(String(enteredFirst.items[0].batchId));
});

test('B4: expiry still comes first (FEFO); same purchase date falls back to entry time, then id', async () => {
  const product = await shop.product('Fictional FEFO MOP');
  const later = await shop.buy(product, 5, { purchase: { purchaseDate: daysAgo(10) }, item: { expiryDate: new Date(Date.now() + 200 * DAY) } });
  const sooner = await shop.buy(product, 5, { purchase: { purchaseDate: daysAgo(1) }, item: { expiryDate: new Date(Date.now() + 20 * DAY) } });
  const { invoice } = await billOnCredit([line(product, 2, { gstRate: 0 })]);
  assert.equal(String(invoice.items[0].batchAllocations[0].batchId), String(sooner.items[0].batchId), 'the batch expiring first goes first');
  assert.ok(later);

  for (const { compareBatchesFefo } of [backendBatchOrder, websiteBatchOrder]) {
    const same = new Date('2026-12-01T10:00:00Z');
    const a = { _id: 'b', fifoDate: same, createdAt: new Date('2026-12-02T00:00:00Z') };
    const b = { _id: 'a', fifoDate: same, createdAt: new Date('2026-12-03T00:00:00Z') };
    const c = { _id: 'c', fifoDate: same, createdAt: new Date('2026-12-02T00:00:00Z') };
    assert.deepEqual([b, c, a].sort(compareBatchesFefo).map((x) => x._id), ['b', 'c', 'a'], 'entry time, then id');
    const old = { _id: 'z', fifoDate: new Date('2026-11-01T00:00:00Z'), createdAt: new Date('2026-12-09T00:00:00Z') };
    assert.equal([a, old].sort(compareBatchesFefo)[0]._id, 'z', 'purchase date beats entry time');
  }
});

// ── Concurrent billing across mixed batches ──────────────────────────────────────────────────────────────────
test('concurrency: two bills racing for the last stock never oversell and keep the history consistent', async () => {
  const { product } = await mixedGstProduct('Fictional Race Urea');
  const results = await Promise.allSettled([billOnCredit([line(product, 15, { gstRate: 5 })]), billOnCredit([line(product, 15, { gstRate: 5 })])]);
  const ok = results.filter((r) => r.status === 'fulfilled');
  assert.equal(ok.length, 1, 'only one bill can take 15 of 20 bags');
  const prod = await model('Product').findById(product._id).lean();
  const batches = await model('ProductBatch').find({ productId: product._id }).lean();
  assert.equal(prod.totalStock, 5);
  assert.equal(batches.reduce((s, b) => s + b.currentStock, 0), 5);
  const rows = await model('StockLedger').find({ productId: product._id, transactionType: 'SALE' }).lean();
  assert.equal(rows.reduce((s, r) => s + r.quantity, 0), -15);
});

// ── B11: inventory outward after returns ─────────────────────────────────────────────────────────────────────
test('B11: goods returned by a customer are not counted as outward stock', async () => {
  const product = await shop.product('Fictional Returned Urea');
  await shop.buy(product, 20);
  const { invoice } = await billOnCredit([line(product, 5, { gstRate: 0 })]);
  await salesReturnService.createReturn(String(invoice._id), { reason: 'qa return', items: [{ itemId: String(invoice.items[0]._id), quantity: 2 }] }, shop.userId);

  const one = (await productService.getProductById(String(product._id), shop.userId)).product;
  assert.equal(one.totalSoldQty, 5);
  assert.equal(one.totalSalesReturnedQty, 2);
  assert.equal(one.totalOutward, 3);
  assert.equal(one.totalInward - one.totalOutward, 17, 'inward − outward = stock');
  assert.equal((await model('Product').findById(product._id)).totalStock, 17);

  const { products } = await productService.getAllProducts({ search: 'Fictional Returned Urea' }, shop.userId);
  assert.equal(products[0].totalOutward, 3);
  const history = await productService.getProductHistory(String(product._id), shop.userId);
  assert.equal(history.totalOutward, 3);
  assert.equal(history.currentStock, 17);
});

// ── B10: sales cards net of credit notes ─────────────────────────────────────────────────────────────────────
test('B10: today\'s, weekly, monthly and yearly sales are net of credit notes, like Total Sales', async () => {
  const other = await createShop('QaNetSales');
  const product = await other.product('Fictional Net Sales DAP');
  await other.buy(product, 20);
  const invoice = await other.sell(product, 5, { paidAmount: 500 });
  await salesReturnService.createReturn(String(invoice._id), { reason: 'qa', items: [{ itemId: String(invoice.items[0]._id), quantity: 2 }] }, other.userId);

  const bi = await reportsService.getBIAnalytics({}, other.userId);
  assert.equal(bi.sales.totalSales, 300);
  for (const key of ['todaySales', 'weeklySales', 'monthlySales', 'yearlySales']) assert.equal(bi.sales[key], 300, key);

  const dash = await dashboardService.getDashboardSummary(other.userId);
  assert.equal(dash.todaySummary.rawTotalSales, 300);
});

// ── B5 / B7 / B8: supplier opening, aging and amount paid ────────────────────────────────────────────────────
test('B5/B7/B8: opening row first; aging uses the real balance; reports count general supplier payments', async () => {
  const other = await createShop('QaSupplier');
  const supplier = await supplierService.createSupplier({ name: 'Fictional QA Supplier', mobile: '8123400001', openingBalance: 5000, openingBalanceDate: daysAgo(10) }, other.userId);
  const product = await other.product('Fictional Supplier Urea');
  const buy = (qty, date) => purchaseService.createPurchase({
    supplierId: supplier._id, purchaseDate: date, items: [{ productId: product._id, quantity: qty, purchaseRate: 50, sellingPrice: 100 }],
  }, other.userId);
  await buy(10, daysAgo(40)); // ₹500, older than the opening date and than 30 days
  await buy(10, daysAgo(5)); // ₹500
  await supplierService.recordSupplierPayment(String(supplier._id), { amount: 600, paymentMode: 'Cash', date: daysAgo(2) }, other.userId);

  const ledger = await supplierService.getSupplierLedger(String(supplier._id), {}, other.userId);
  const oldestFirst = ledger.ledgerEntries;
  assert.equal(oldestFirst[0].referenceNumber, 'OPENING', 'the opening balance is the first row');
  assert.equal(oldestFirst[0].runningBalance, 5000);
  assert.equal(oldestFirst.at(-1).runningBalance, 5400);

  const { closingBalance, overdueAmount, dueIn30Days } = ledger.summary;
  assert.equal(closingBalance, 5400);
  assert.equal(overdueAmount + dueIn30Days, closingBalance, 'aging adds up to what is owed');
  assert.equal(overdueAmount, 500, 'the 40-day-old bill');
  assert.equal(dueIn30Days, 4900, 'the recent bill and the 10-day-old opening balance');

  const bi = await reportsService.getBIAnalytics({}, other.userId);
  assert.equal(bi.purchases.totalPurchase, 1000);
  assert.equal(bi.purchases.amountPaid, 600, 'the payment made without naming a bill counts');
});

test('B7: aging rules in isolation (payments settle oldest bills first; leftover is the opening)', () => {
  const now = new Date('2026-12-23T12:00:00+05:30');
  const bills = [{ date: new Date('2026-10-01'), open: 1000 }, { date: new Date('2026-12-20'), open: 800 }];
  assert.deepEqual(ageSupplierBalance({ balance: 900, bills, now }), { overdueAmount: 100, dueIn30Days: 800 });
  assert.deepEqual(ageSupplierBalance({ balance: 0, bills, now }), { overdueAmount: 0, dueIn30Days: 0 });
  assert.deepEqual(ageSupplierBalance({ balance: -200, bills, now }), { overdueAmount: 0, dueIn30Days: 0 }, 'an advance is not owed');
  assert.deepEqual(ageSupplierBalance({ balance: 2300, bills, openingDate: new Date('2026-09-01'), now }), { overdueAmount: 1500, dueIn30Days: 800 });
});

// ── B14 / B15 / B16: product validation ──────────────────────────────────────────────────────────────────────
test('B14: a product code (SKU) is used by one product only, whatever its letter case', async () => {
  const first = await shop.product('Fictional SKU One', { code: 'QA-SKU-1' });
  await assert.rejects(shop.product('Fictional SKU Two', { code: 'qa-sku-1' }), (err) => err.statusCode === 409 && /already used by "Fictional SKU One"/.test(err.message));
  const second = await shop.product('Fictional SKU Two', { code: 'QA-SKU-2' });
  await assert.rejects(productService.updateProduct(String(second._id), { code: 'QA-SKU-1' }, shop.userId), /already used/);
  await productService.updateProduct(String(first._id), { code: 'QA-SKU-1', name: 'Fictional SKU One' }, shop.userId); // unchanged code is fine
  const other = await createShop('QaSkuOther');
  await other.product('Fictional SKU Elsewhere', { code: 'QA-SKU-1' }); // another shop may use the same code
});

test('B15: a minimum stock alert of 0 is kept; only a missing value becomes 10', async () => {
  const zero = await shop.product('Fictional Min Zero', { minimumStockAlert: 0 });
  assert.equal((await model('Product').findById(zero._id)).minimumStockAlert, 0);
  const blank = await shop.product('Fictional Min Blank', { minimumStockAlert: '' });
  assert.equal((await model('Product').findById(blank._id)).minimumStockAlert, 10);
  await assert.rejects(shop.product('Fictional Min Negative', { minimumStockAlert: -1 }), /0 or more/);
  await productService.updateProduct(String(blank._id), { minimumStockAlert: 0 }, shop.userId);
  assert.equal((await model('Product').findById(blank._id)).minimumStockAlert, 0);
  await productService.updateProduct(String(blank._id), { minStockAlert: '7' }, shop.userId);
  assert.equal((await model('Product').findById(blank._id)).minimumStockAlert, 7);
});

test('B16: a duplicate product name gets a name message, a duplicate batch a batch message', async () => {
  await shop.product('Fictional Duplicate Name');
  await assert.rejects(shop.product('fictional duplicate name'), (err) => err.statusCode === 409 && err.message === 'A product named "fictional duplicate name" already exists.');
  await shop.product('Fictional Duplicate Batch', { batchNumber: 'QAB-77', totalStock: 1 });
  await assert.rejects(shop.product('Fictional Duplicate Batch', { batchNumber: 'QAB-77' }), /with batch number "QAB-77" already exists/);
});

// ── B18: a percentage sent only as `discount` ────────────────────────────────────────────────────────────────
test('B18: a percentage discount sent only as `discount` is honoured (backend and website agree)', async () => {
  for (const { resolveLineDiscount } of [backendPricing, websitePricing]) {
    assert.deepEqual(resolveLineDiscount({ discountType: 'Percentage', discount: 10 }), { discount: 10, discountType: 'Percentage' });
    assert.equal(resolveLineDiscount({ discountType: 'Percentage', discount: 0 }), null, 'a 0 leaves the product discount in place');
    assert.deepEqual(resolveLineDiscount({ discountType: 'Percentage', discountPct: 5, discount: 10 }), { discount: 5, discountType: 'Percentage' }, 'discountPct still wins');
    assert.deepEqual(resolveLineDiscount({ discountType: 'Amount', discount: 20 }), { discount: 20, discountType: 'Amount' });
  }
  const product = await shop.product('Fictional Discount Field');
  await shop.buy(product, 5);
  const { invoice } = await billOnCredit([{ productId: String(product._id), qty: 2, price: 100, gstRate: 0, discountType: 'Percentage', discount: 10 }]);
  assert.equal(invoice.items[0].discountAmount, 20);
});

// ── B9: advertisement grant race ─────────────────────────────────────────────────────────────────────────────
test('B9: a busy tab recording the slot as waiting at the same moment does not stop the grant', async () => {
  const { User } = await import('../src/modules/auth/user.model.js');
  const { ShopSettings } = await import('../src/modules/settings/models/shopSettings.model.js');
  const { Advertisement } = await import('../src/modules/promotions/models/advertisement.model.js');
  const { AdOccurrence } = await import('../src/modules/promotions/models/adOccurrence.model.js');
  const { AdPopupGap } = await import('../src/modules/promotions/models/adPopup.model.js');
  const { AdDelivery } = await import('../src/modules/promotions/models/adDelivery.model.js');
  const { promotionService, setPromotionClock, invalidateRunningAds } = await import('../src/modules/promotions/services/promotion.service.js');
  const { localParts } = await import('../src/modules/promotions/services/adSchedule.js');
  await Promise.all([AdOccurrence.init(), AdPopupGap.init(), AdDelivery.init()]);

  const tomorrow = localParts(new Date(Date.now() + DAY), 'Asia/Kolkata').date;
  const now = new Date(`${tomorrow}T09:10:00+05:30`);
  setPromotionClock(() => now);
  const originalCreate = AdOccurrence.create;
  try {
    const user = await User.create({ ownerName: 'QA Ad Shop', mobile: '9500000998', email: 'qa-adrace@example.test', emailVerified: true });
    await ShopSettings.create({ userId: user._id, shopName: 'QA Ad Shop', district: 'Guntur' });
    await Advertisement.create({
      title: 'QA scheduled', companyName: 'QA Co', status: 'ACTIVE', image: { url: 'https://media.example.test/x.png' },
      startAt: new Date(now.getTime() - DAY), endAt: new Date(now.getTime() + 7 * DAY), targetMode: 'ALL_SHOPS', targetedShopsAtActivation: 1,
      deliveryMode: 'SCHEDULED', schedule: { timezone: 'Asia/Kolkata', slots: ['09:00'], windowMinutes: 60, dailyLimit: 1, weekdays: [1, 2, 3, 4, 5, 6, 7] },
    });
    invalidateRunningAds();

    let injected = false;
    AdOccurrence.create = async function (docs, ...rest) {
      const doc = Array.isArray(docs) ? docs[0] : docs;
      if (!injected && doc?.status === 'GRANTED') {
        injected = true; // what a parallel busy tab's "mark as waiting" does exactly at this moment
        await AdOccurrence.updateOne(
          { adId: doc.adId, userId: doc.userId, occurrenceKey: doc.occurrenceKey, status: 'PENDING' },
          { $set: { reason: 'GAP' }, $setOnInsert: { localDate: doc.localDate, slot: doc.slot, windowClosesAt: doc.windowClosesAt, district: doc.district, createdAt: now } },
          { upsert: true }
        );
      }
      return originalCreate.call(AdOccurrence, docs, ...rest);
    };
    const first = await promotionService.popup(user._id, 'visit-qa-b9-1');
    AdOccurrence.create = originalCreate;
    assert.equal(injected, true);
    assert.ok(first.advertisement, 'the tab holding the turn gets the popup');
    const row = await AdOccurrence.findOne({ userId: user._id }).lean();
    assert.equal(row.status, 'GRANTED');
    assert.equal(row.visitId, 'visit-qa-b9-1');
    const again = await promotionService.popup(user._id, 'visit-qa-b9-1');
    assert.ok(again.advertisement, 'asking again in the same visit gives the same popup');
    const otherTab = await promotionService.popup(user._id, 'visit-qa-b9-2');
    assert.equal(otherTab.advertisement, null, 'another tab does not get a second copy');
  } finally {
    AdOccurrence.create = originalCreate;
    setPromotionClock(null);
  }
});
