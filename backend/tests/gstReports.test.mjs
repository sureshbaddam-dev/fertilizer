import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop, setProductGst } from './helpers/fixtures.mjs';
import { startServer } from './helpers/http.mjs';

const { purchaseService } = await import('../src/modules/purchases/services/purchase.service.js');
const { purchaseReturnService } = await import('../src/modules/purchases/services/purchaseReturn.service.js');
const { salesReturnService } = await import('../src/modules/sales/services/salesReturn.service.js');
const { salesInvoiceService } = await import('../src/modules/sales/services/salesInvoice.service.js');
const { shopSettingsService } = await import('../src/modules/settings/services/shopSettings.service.js');
const { reportsService } = await import('../src/modules/reports/services/reports.service.js');
const { gstReportService, resolveGstPeriod } = await import('../src/modules/reports/services/gstReport.service.js');
const { invalidateShopSettingsCache } = await import('../src/utils/shopSettingsCache.utils.js');
const { istDateParts, istStartOf } = await import('../src/utils/istDates.js');

const model = (name) => mongoose.model(name);
let server;
before(async () => { await connectTestDb(); server = await startServer(); });
after(async () => { await server.close(); await closeTestDb(); });

const heads = (row) => [row.taxableAmount, row.cgst, row.sgst, row.igst, row.totalTax];
const buy = async (shop, product, line, extra = {}) => (await purchaseService.createPurchase({
  supplierId: shop.supplier._id, ...extra, items: [{ productId: product._id, sellingPrice: 150, ...line }],
}, shop.userId)).purchase;
const sell = async (shop, product, qty, price, gstRate) => {
  await setProductGst(product, gstRate);
  return shop.sell(product, qty, {
    items: [{ productId: String(product._id), qty, price, gstRate }],
    paidAmount: Math.round(qty * price * (1 + gstRate / 100)),
  });
};
const setShopGstType = async (shop, gstType) => {
  await shopSettingsService.updateSettings(shop.userId, { gstType });
  await invalidateShopSettingsCache(shop.userId);
};
const gst = (shop, query = { period: 'THIS_MONTH' }) => gstReportService.getGstReport(String(shop.userId), query);
const rateRow = (rows, rate) => rows.find((r) => r.rate === rate);

// ── Periods ──────────────────────────────────────────────────────────────────

test('GST periods are Indian calendar periods; the financial year starts on 1 April', () => {
  const at = (iso) => new Date(iso);
  const span = (q, now) => { const p = resolveGstPeriod(q, now); return [p.startDate, p.endDate]; };

  const midMarch = at('2026-03-15T06:00:00Z');
  assert.deepEqual(span({}, midMarch), ['2026-02-01', '2026-02-28'], 'default is last month');
  assert.deepEqual(span({ period: 'THIS_MONTH' }, midMarch), ['2026-03-01', '2026-03-15']);
  assert.deepEqual(span({ period: 'THIS_FINANCIAL_YEAR' }, midMarch), ['2025-04-01', '2026-03-15']);

  assert.deepEqual(span({ period: 'LAST_MONTH' }, at('2026-01-10T06:00:00Z')), ['2025-12-01', '2025-12-31'], 'January → December of the year before');
  // 00:10 on 1 April in India is still 31 March in UTC
  const firstApril = at('2026-03-31T18:40:00Z');
  assert.deepEqual(span({ period: 'THIS_FINANCIAL_YEAR' }, firstApril), ['2026-04-01', '2026-04-01']);
  assert.deepEqual(span({ period: 'LAST_MONTH' }, firstApril), ['2026-03-01', '2026-03-31']);

  assert.deepEqual(span({ period: 'CUSTOM', startDate: '2026-01-05', endDate: '2026-02-10' }), ['2026-01-05', '2026-02-10']);
  assert.throws(() => resolveGstPeriod({ period: 'CUSTOM', startDate: '2026-02-30', endDate: '2026-03-01' }), /valid start and end/);
  assert.throws(() => resolveGstPeriod({ period: 'CUSTOM', startDate: '2026-03-02', endDate: '2026-03-01' }), /on or before/);
  assert.throws(() => resolveGstPeriod({ period: 'CUSTOM', startDate: '2020-01-01', endDate: '2026-03-01' }), /at most 3 years/);
  assert.throws(() => resolveGstPeriod({ period: 'NEXT_YEAR' }), /Unknown GST report period/);
});

// ── Heads, history, mixed types, credit notes, supplier returns, rates ───────

test('GST heads come from each saved document: local + interstate, history after a setting change, credit notes, supplier returns, rate-wise', async () => {
  const shop = await createShop('GstMixed');
  const p = await shop.product('DAP');
  const q = await shop.product('Seeds');

  // Purchases: one local (CGST+SGST), one from another state (IGST)
  const localBuy = await buy(shop, p, { quantity: 20, purchaseRate: 100, purchaseGstRate: 18 });
  const igstBuy = await buy(shop, q, { quantity: 10, purchaseRate: 200, purchaseGstRate: 5 }, { gstType: 'IGST' });
  assert.deepEqual([localBuy.cgstAmount, localBuy.sgstAmount, igstBuy.igstAmount], [180, 180, 100]);

  // A local sale, then the shop switches to IGST, then an interstate sale
  const localBill = await sell(shop, p, 2, 1000, 18);
  await setShopGstType(shop, 'IGST');
  const igstBill = await sell(shop, q, 4, 250, 5);
  assert.deepEqual([localBill.gstType, igstBill.gstType], ['CGST_SGST', 'IGST']);

  let report = await gst(shop);
  assert.deepEqual(heads(report.outputTax.documents), [3000, 180, 180, 50, 410], 'the old bill stays CGST+SGST after the setting change');
  assert.deepEqual(heads(report.inputTax.documents), [4000, 180, 180, 100, 460], 'the interstate purchase stays IGST');
  assert.deepEqual(heads(rateRow(report.rateWise.sales, 18).net), [2000, 180, 180, 0, 360]);
  assert.deepEqual(heads(rateRow(report.rateWise.sales, 5).net), [1000, 0, 0, 50, 50]);
  assert.deepEqual(heads(rateRow(report.rateWise.purchases, 5).net), [2000, 0, 0, 100, 100]);

  // The same heads in the business report (print / PDF / Excel), no longer split by the shop setting
  let summary = (await reportsService.getBIAnalytics({ dateRange: 'THIS_MONTH' }, String(shop.userId))).gstSummary;
  assert.deepEqual([summary.sales.cgst, summary.sales.sgst, summary.sales.igst, summary.sales.totalTax], [180, 180, 50, 410]);
  assert.deepEqual([summary.purchases.cgst, summary.purchases.sgst, summary.purchases.igst, summary.purchases.totalTax], [180, 180, 100, 460]);
  assert.equal(summary.isIgst, false);
  assert.equal(summary.hasMixedHeads, true);

  // Credit note: 1 unit of the local bill (keeps the bill's CGST+SGST)
  await salesReturnService.createReturn(String(localBill._id), { reason: 'damaged bag', items: [{ itemId: String(localBill.items[0]._id), quantity: 1 }] }, shop.userId);
  // Supplier returns: 5 units of the local purchase, 2 of the interstate one
  await purchaseReturnService.processSupplierReturn({ productId: p._id, purchaseId: localBuy._id, quantity: 5, reason: 'Damaged' }, shop.userId);
  await purchaseReturnService.processSupplierReturn({ productId: q._id, purchaseId: igstBuy._id, quantity: 2, reason: 'Damaged' }, shop.userId);

  report = await gst(shop);
  assert.deepEqual(heads(report.outputTax.returns), [1000, 90, 90, 0, 180]);
  assert.deepEqual(heads(report.outputTax.net), [2000, 90, 90, 50, 230], 'gross, credit notes and net are separate');
  assert.deepEqual(heads(report.inputTax.returns), [900, 45, 45, 20, 110], 'each supplier return follows its purchase’s GST type');
  assert.deepEqual(heads(report.inputTax.net), [3100, 135, 135, 80, 350]);

  const r18 = rateRow(report.rateWise.sales, 18);
  assert.deepEqual([r18.gross.totalTax, r18.returns.totalTax, r18.net.totalTax, r18.net.taxableAmount], [360, 180, 180, 1000], 'rate rows are net of credit notes');
  const p5 = rateRow(report.rateWise.purchases, 5);
  assert.deepEqual([p5.returns.igst, p5.net.igst], [20, 80], 'supplier returns use the rate of the purchase line');

  assert.equal(report.netSummary.isIndicative, true);
  assert.deepEqual(report.netSummary.byHead, { cgst: -45, sgst: -45, igst: -30, totalTax: -120 });
  assert.deepEqual([report.netSummary.indicativePayable, report.netSummary.indicativeCredit], [0, 120]);

  assert.deepEqual([report.documents.salesInvoices.totalIssued, report.documents.creditNotes.count,
    report.documents.purchaseBills.count, report.documents.supplierReturns.count, report.documents.supplierReturns.withGstCount], [2, 1, 2, 2, 2]);
  assert.deepEqual(report.dataQuality, { salesInvoicesSplitByOwnType: 0, creditNotesSplitByOwnType: 0, purchasesSplitByOwnType: 0, supplierReturnsSplitByPurchaseType: 2 });

  // Business report agrees after the returns
  summary = (await reportsService.getBIAnalytics({ dateRange: 'THIS_MONTH' }, String(shop.userId))).gstSummary;
  assert.deepEqual([summary.sales.cgst, summary.sales.sgst, summary.sales.igst, summary.sales.totalTax], [90, 90, 50, 230]);
  assert.deepEqual([summary.purchases.cgst, summary.purchases.sgst, summary.purchases.igst, summary.purchases.totalTax], [135, 135, 80, 350]);
  const bi18 = summary.sales.ratesBreakdown.find((r) => r.rate === 18);
  assert.deepEqual([bi18.totalTax, bi18.creditNoteTax], [180, 180]);

  // Nothing stored was changed by reporting
  const stored = await model('SalesInvoice').findById(localBill._id).lean();
  assert.deepEqual([stored.gstType, stored.cgstAmount, stored.sgstAmount, stored.igstAmount], ['CGST_SGST', 180, 180, 0]);
});

test('historical purchases keep their GST heads after the shop changes its GST type', async () => {
  const shop = await createShop('GstHistBuy');
  const p = await shop.product('Potash');
  await buy(shop, p, { quantity: 10, purchaseRate: 100, purchaseGstRate: 12 });
  await setShopGstType(shop, 'IGST');
  const report = await gst(shop);
  assert.deepEqual(heads(report.inputTax.documents), [1000, 60, 60, 0, 120]);
  const summary = (await reportsService.getBIAnalytics({}, String(shop.userId))).gstSummary;
  assert.deepEqual([summary.purchases.cgst, summary.purchases.sgst, summary.purchases.igst], [60, 60, 0]);
});

// ── Dates and documents ──────────────────────────────────────────────────────

test('date filters: last month, this month, financial year and custom range; cancelled bills are left out', async () => {
  const shop = await createShop('GstDates');
  const p = await shop.product('Urea');
  await buy(shop, p, { quantity: 50, purchaseRate: 50, purchaseGstRate: 5 });

  const { year, month } = istDateParts(new Date());
  const lastMonthDay = istStartOf(year, month - 1, 10);
  const lastMonthBill = await sell(shop, p, 1, 100, 18);
  await model('SalesInvoice').updateOne({ _id: lastMonthBill._id }, { $set: { date: lastMonthDay } });
  const oldPurchase = await buy(shop, p, { quantity: 1, purchaseRate: 100, purchaseGstRate: 18 });
  await model('Purchase').updateOne({ _id: oldPurchase._id }, { $set: { purchaseDate: lastMonthDay } });

  await sell(shop, p, 1, 100, 5);
  const cancelled = await sell(shop, p, 1, 100, 5);
  await salesInvoiceService.cancelInvoice(String(cancelled._id), shop.userId, 'wrong customer');

  const last = await gst(shop, { period: 'LAST_MONTH' });
  assert.deepEqual(heads(last.outputTax.documents), [100, 9, 9, 0, 18]);
  assert.deepEqual(heads(last.inputTax.documents), [100, 9, 9, 0, 18]);
  assert.equal(last.documents.salesInvoices.totalIssued, 1);

  const now = await gst(shop, { period: 'THIS_MONTH' });
  assert.deepEqual(heads(now.outputTax.documents), [100, 2.5, 2.5, 0, 5], 'the cancelled bill is not counted');
  assert.deepEqual([now.documents.salesInvoices.totalIssued, now.documents.salesInvoices.cancelledCount, now.documents.salesInvoices.netIssued], [2, 1, 1]);
  assert.equal(now.documents.salesInvoices.cancelledInvoices[0].invoiceNumber, cancelled.invoiceNumber);

  const fy = await gst(shop, { period: 'THIS_FINANCIAL_YEAR' });
  const lastMonthInThisFy = month !== 3; // in April, last month (March) belongs to the previous financial year
  assert.equal(fy.outputTax.documents.totalTax, lastMonthInThisFy ? 23 : 5);

  const pad = (n) => String(n).padStart(2, '0');
  const ymd = (d) => { const x = istDateParts(d); return `${x.year}-${pad(x.month + 1)}-${pad(x.day)}`; };
  const custom = await gst(shop, { period: 'CUSTOM', startDate: ymd(lastMonthDay), endDate: ymd(new Date()) });
  assert.equal(custom.outputTax.documents.totalTax, 23);
  assert.equal(custom.period.startDate, ymd(lastMonthDay));
});

// ── Old documents without stored heads ───────────────────────────────────────

test('documents saved without tax heads are split by their own GST type, and counted', async () => {
  const shop = await createShop('GstLegacy');
  const p = await shop.product('Gypsum');
  const purchase = await buy(shop, p, { quantity: 10, purchaseRate: 100, purchaseGstRate: 18 }, { gstType: 'IGST' });
  const igstBill = await sell(shop, p, 1, 100, 18);
  const localBill = await sell(shop, p, 1, 100, 5);
  const noHeads = { cgstAmount: 0, sgstAmount: 0, igstAmount: 0, 'items.$[].cgstAmount': 0, 'items.$[].sgstAmount': 0, 'items.$[].igstAmount': 0 };
  await model('SalesInvoice').updateOne({ _id: igstBill._id }, { $set: { ...noHeads, gstType: 'IGST' } });
  await model('SalesInvoice').collection.updateOne({ _id: localBill._id }, { $set: noHeads, $unset: { gstType: '' } });
  await model('Purchase').updateOne({ _id: purchase._id }, { $set: { cgstAmount: 0, sgstAmount: 0, igstAmount: 0, gstBreakdown: [] } });
  // The shop setting must not matter
  await setShopGstType(shop, 'CGST_SGST');

  const report = await gst(shop);
  assert.deepEqual(heads(report.outputTax.documents), [200, 2.5, 2.5, 18, 23]);
  assert.deepEqual(heads(report.inputTax.documents), [1000, 0, 0, 180, 180]);
  assert.deepEqual([report.dataQuality.salesInvoicesSplitByOwnType, report.dataQuality.purchasesSplitByOwnType], [2, 1]);
  const notRecorded = rateRow(report.rateWise.purchases, null);
  assert.deepEqual([notRecorded.rateRecorded, notRecorded.net.igst], [false, 180], 'a purchase without a rate breakdown shows as "rate not recorded"');
});

// ── Tenant isolation and API ─────────────────────────────────────────────────

test('GET /reports/gst returns only the signed-in shop’s GST data', async () => {
  const shopA = await createShop('GstTenantA');
  const shopB = await createShop('GstTenantB');
  const p = await shopA.product('NPK');
  await buy(shopA, p, { quantity: 10, purchaseRate: 100, purchaseGstRate: 18 });
  await sell(shopA, p, 1, 1000, 18);

  const asA = await server.signIn(shopA.user);
  const asB = await server.signIn(shopB.user);
  const a = await asA('GET', '/reports/gst?period=THIS_MONTH');
  const b = await asB('GET', '/reports/gst?period=THIS_MONTH');
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.deepEqual(heads(a.data.outputTax.documents), [1000, 90, 90, 0, 180]);
  assert.deepEqual(heads(b.data.outputTax.documents), [0, 0, 0, 0, 0], 'shop B sees none of shop A’s sales');
  assert.deepEqual(heads(b.data.inputTax.documents), [0, 0, 0, 0, 0], 'or purchases');
  assert.equal(b.data.documents.salesInvoices.totalIssued, 0);
  assert.equal(b.data.rateWise.sales.length, 0);

  assert.equal((await asA('GET', '/reports/gst')).data.period.key, 'LAST_MONTH', 'default period is last month');
  assert.equal((await asA('GET', '/reports/gst?period=CUSTOM&startDate=2026-02-30&endDate=2026-03-01')).status, 400);
  assert.equal((await server.request('GET', '/reports/gst')).status, 401, 'login required');
});
