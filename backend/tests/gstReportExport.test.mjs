// GST report Print / Download PDF: the website builds both from the report API's own figures.
// Uses the website's document model and PDF renderer against real data saved through the services.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb } from './helpers/testEnv.mjs';
import { createShop, setProductGst } from './helpers/fixtures.mjs';
import { startServer } from './helpers/http.mjs';
import { buildGstReportDocument, plainAmount, rupees, gstPdfFileName } from '../../frontend/src/utils/gstReportDocument.js';
import { createGstReportPdf } from '../../frontend/src/utils/gstReportPdf.js';

const { purchaseService } = await import('../src/modules/purchases/services/purchase.service.js');
const { purchaseReturnService } = await import('../src/modules/purchases/services/purchaseReturn.service.js');
const { salesReturnService } = await import('../src/modules/sales/services/salesReturn.service.js');
const { salesInvoiceService } = await import('../src/modules/sales/services/salesInvoice.service.js');
const { shopSettingsService } = await import('../src/modules/settings/services/shopSettings.service.js');
const { invalidateShopSettingsCache } = await import('../src/utils/shopSettingsCache.utils.js');

let server;
let shop;
let report;
before(async () => {
  await connectTestDb();
  server = await startServer();
  shop = await createShop('GstExport');
  await shopSettingsService.updateSettings(shop.userId, { shopName: 'Sri Lakshmi Agro Centre', gstNumber: '37ABCDE1234F1Z5' });
  const p = await shop.product('DAP');
  const q = await shop.product('Seeds');
  const buy = async (product, line, extra = {}) => (await purchaseService.createPurchase({
    supplierId: shop.supplier._id, ...extra, items: [{ productId: product._id, sellingPrice: 150, ...line }],
  }, shop.userId)).purchase;
  const sell = async (product, qty, price, gstRate) => {
    await setProductGst(product, gstRate);
    return shop.sell(product, qty, {
      items: [{ productId: String(product._id), qty, price, gstRate }],
      paidAmount: Math.round(qty * price * (1 + gstRate / 100)),
    });
  };
  const localBuy = await buy(p, { quantity: 20, purchaseRate: 100, purchaseGstRate: 18 });
  const igstBuy = await buy(q, { quantity: 10, purchaseRate: 200, purchaseGstRate: 5 }, { gstType: 'IGST' });
  const localBill = await sell(p, 2, 1000, 18);
  await shopSettingsService.updateSettings(shop.userId, { gstType: 'IGST' });
  await invalidateShopSettingsCache(shop.userId);
  await sell(q, 4, 250, 5);
  const toCancel = await sell(q, 1, 250, 5);
  await salesInvoiceService.cancelInvoice(String(toCancel._id), shop.userId, 'Wrong item');
  await salesReturnService.createReturn(String(localBill._id), { reason: 'damaged bag', items: [{ itemId: String(localBill.items[0]._id), quantity: 1 }] }, shop.userId);
  await purchaseReturnService.processSupplierReturn({ productId: p._id, purchaseId: localBuy._id, quantity: 5, reason: 'Damaged' }, shop.userId);
  await purchaseReturnService.processSupplierReturn({ productId: q._id, purchaseId: igstBuy._id, quantity: 2, reason: 'Damaged' }, shop.userId);

  const asShop = await server.signIn(shop.user);
  const res = await asShop('GET', '/reports/gst?period=THIS_MONTH');
  assert.equal(res.status, 200, res.text);
  report = res.data;
});
after(async () => { await server?.close(); await closeTestDb(); });

const settings = { shopName: 'Sri Lakshmi Agro Centre', gstNumber: '37abcde1234f1z5' };
const generatedAt = new Date('2026-12-11T05:00:00Z');
const section = (doc, id) => doc.sections.find((s) => s.id === id);
const amountsOf = (row) => row.filter((c) => 'amount' in c).map((c) => c.amount);
const heads = (v) => [v.taxableAmount, v.cgst, v.sgst, v.igst, v.totalTax];

/** Text drawn on each PDF page (jsPDF keeps the page content streams uncompressed). */
const pageTexts = (pdf) => {
  const texts = [];
  for (let i = 1; i <= pdf.getNumberOfPages(); i++) {
    const ops = pdf.internal.pages[i].join('\n');
    texts.push([...ops.matchAll(/\((.*?)\) Tj/g)].map((m) => m[1].replace(/\\([()\\])/g, '$1')).join(' | '));
  }
  return texts;
};

test('the printable model carries the period, shop, GSTIN, generation time and the CA-verification notice', () => {
  const doc = buildGstReportDocument(report, settings, generatedAt);
  assert.equal(doc.shopName, 'Sri Lakshmi Agro Centre');
  assert.equal(doc.gstin, '37ABCDE1234F1Z5');
  assert.deepEqual(doc.period, { startDate: report.period.startDate, endDate: report.period.endDate });
  assert.match(doc.periodLabel, /\d{1,2} \w{3} \d{4} - \d{1,2} \w{3} \d{4}/);
  assert.equal(doc.generatedLabel, '11 Dec 2026, 10:30 am');
  assert.match(doc.disclaimer, /not a GSTR-1 or GSTR-3B return/);
  assert.match(doc.disclaimer, /verification by your Chartered Accountant/);
  assert.match(doc.subtitle, /requires CA verification/i);
  assert.doesNotMatch(JSON.stringify(doc), /GSTR-1 compliant|GSTR-3B compliant|ready to file/i);
  assert.equal(gstPdfFileName(doc), `GST_Report_${report.period.startDate}_to_${report.period.endDate}.pdf`);
});

test('every amount in Print/PDF is the report API figure, unchanged (no second GST calculation)', () => {
  const doc = buildGstReportDocument(report, settings, generatedAt);
  const out = report.outputTax;
  const inp = report.inputTax;
  assert.deepEqual(section(doc, 'sales').rows.map(amountsOf), [heads(out.documents), heads(out.returns), heads(out.net)]);
  assert.deepEqual(section(doc, 'purchases').rows.map(amountsOf), [heads(inp.documents), heads(inp.returns), heads(inp.net)]);
  const tax = (v) => [v.cgst, v.sgst, v.igst, v.totalTax];
  assert.deepEqual(section(doc, 'net').rows.map(amountsOf), [tax(out.net), tax(inp.net), tax(report.netSummary.byHead)]);
  assert.deepEqual(section(doc, 'rateSales').rows.map(amountsOf), report.rateWise.sales.map((r) => [...heads(r.net), r.returns.totalTax]));
  assert.deepEqual(section(doc, 'ratePurchases').rows.map(amountsOf), report.rateWise.purchases.map((r) => [...heads(r.net), r.returns.totalTax]));

  // The figures themselves (same scenario as the GST report tests): CGST/SGST/IGST, credit notes, supplier returns, net
  assert.deepEqual(heads(out.net), [2000, 90, 90, 50, 230]);
  assert.deepEqual(heads(inp.net), [3100, 135, 135, 80, 350]);
  assert.deepEqual(doc.summary.map((s) => [s.label, s.amount]), [
    ['Output GST (net)', 230],
    ['Input GST / ITC (net)', 350],
    ['Credit Notes (GST reversed)', 180],
    ['Supplier Returns (input GST reversed)', 110],
    ['Net input credit (indicative)', 120],
  ]);
  // Documents: serial ranges, counts and the cancelled invoice
  const docsRows = section(doc, 'documents').rows.map((r) => r.map((c) => c.text));
  assert.equal(docsRows[0][0], 'Sales invoices');
  assert.deepEqual(docsRows[0].slice(3), ['3', '1', '2 net']);
  assert.deepEqual(docsRows.map((r) => r[0]), ['Sales invoices', 'Credit notes (sales returns)', 'Purchase bills', 'Supplier returns (debit notes)']);
  const cancelled = section(doc, 'cancelled');
  assert.equal(cancelled.rows.length, 1);
  assert.equal(cancelled.rows[0][2].text, 'Wrong item');

  // Formatting only: negative and paise
  assert.equal(rupees(-120), '−₹120');
  assert.equal(plainAmount(-120), '-120');
  assert.equal(plainAmount(1234.5), '1,234.50');
});

test('the PDF has every section with readable headings, the notice and page numbers on every page', async () => {
  const doc = buildGstReportDocument(report, settings, generatedAt);
  const pdf = await createGstReportPdf(doc);
  const pages = pageTexts(pdf);
  const all = pages.join('\n');
  for (const expected of [
    'Sri Lakshmi Agro Centre', 'GSTIN: 37ABCDE1234F1Z5', `Period: ${doc.periodLabel}`, 'GST Summary Report',
    'Summary', 'Output GST (net)', 'Input GST / ITC (net)', 'Credit Notes (GST reversed)', 'Supplier Returns (input GST reversed)',
    '1. Sales - Output GST', '2. Purchases - Input GST / Input Tax Credit', '3. Net GST Summary (indicative)',
    '4. Rate-wise Sales GST (net of credit notes)', '5. Rate-wise Purchase GST (net of supplier returns)',
    '6. GST Document Summary (sales and purchase documents)', 'Cancelled sales invoices (1)',
    'CGST', 'SGST', 'IGST', 'Taxable Value', 'All amounts in Indian Rupees (INR)',
  ]) {
    assert.ok(all.includes(expected), `PDF is missing "${expected}"`);
  }
  pages.forEach((text, i) => {
    assert.ok(text.includes(`Page ${i + 1} of ${pages.length}`), `page ${i + 1} number`);
    assert.ok(text.includes('GSTIN: 37ABCDE1234F1Z5'), `page ${i + 1} GSTIN`);
    assert.ok(text.includes('Not a GSTR-1 or GSTR-3B return'), `page ${i + 1} notice`);
    assert.ok(text.includes('requires verification') && text.includes('by your Chartered Accountant before filing.'), `page ${i + 1} CA notice`);
  });
  assert.ok(all.includes('2,000'), 'taxable value as an amount');
  assert.ok(!/[₹−]/.test(all), 'only characters the PDF fonts can draw');
  // The notice fits its two-line box on every page
  pdf.setFont('helvetica', 'normal');
  pdf.setFontSize(7.2);
  assert.ok(pdf.splitTextToSize(doc.disclaimer, pdf.internal.pageSize.getWidth() - 28).length <= 2);
});

test('a period with no documents still prints a clear, single-page report', async () => {
  const asShop = await server.signIn(shop.user);
  const res = await asShop('GET', '/reports/gst?period=CUSTOM&startDate=2020-01-01&endDate=2020-01-31');
  assert.equal(res.status, 200, res.text);
  const doc = buildGstReportDocument(res.data, settings, generatedAt);
  assert.equal(doc.empty, true);
  assert.equal(doc.sections.length, 0);
  assert.equal(doc.periodLabel, '1 Jan 2020 - 31 Jan 2020');
  const pdf = await createGstReportPdf(doc);
  assert.equal(pdf.getNumberOfPages(), 1);
  assert.ok(pageTexts(pdf)[0].includes('No sales invoices, credit notes, purchase bills or supplier returns in this period.'));
});
