// The printed / PDF GST tax invoice, built from bills saved by the real billing service.
// Every printed figure must be the saved one, and the printed totals must add up to the bill.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';
import { calculateInvoiceTotals } from '../../frontend/src/utils/pricing.js';
import {
  buildGstInvoiceHtml,
  buildGstInvoiceModel,
  isGstInvoice,
  amountInWords,
} from '../../frontend/src/utils/gstInvoiceDocument.js';
import { createGstInvoicePdf } from '../../frontend/src/utils/gstInvoicePdf.js';

const { salesInvoiceService } = await import('../src/modules/sales/services/salesInvoice.service.js');
const { customerService } = await import('../src/modules/customers/services/customer.service.js');
const { shopSettingsService } = await import('../src/modules/settings/services/shopSettings.service.js');
const { invalidateShopSettingsCache } = await import('../src/utils/shopSettingsCache.utils.js');

const paise = (v) => Math.round(Number(v) * 100);
const sum = (values) => values.reduce((s, v) => s + paise(v), 0);

let shop;
let urea;
let seeds;
let pesticide;
let farmer;
let traderOtherState;

const settings = async (patch) => {
  await shopSettingsService.updateSettings(shop.userId, patch);
  await invalidateShopSettingsCache(shop.userId);
};

/** Bills like the billing screen does, with the shop's current GST type and price mode. */
const bill = async (lines, { customer, billDiscount = '', gstType = 'CGST_SGST', pricesIncludeGst = false, paid } = {}) => {
  const screen = calculateInvoiceTotals({
    items: lines.map((l) => ({ id: String(l.product._id), qty: l.qty, price: l.price, discVal: l.disc || 0, discType: 'Amount', gstRate: l.gst })),
    manualDiscountValue: billDiscount,
    manualDiscountType: 'amount',
    gstType,
    pricesIncludeGst,
  });
  const { invoice } = await salesInvoiceService.createInvoice({
    customerId: customer?._id, customerName: customer?.name || 'Walk-in', customerMobile: customer?.mobile || '',
    customerType: customer ? 'ADDED' : 'GENERAL',
    items: screen.items.map((it) => ({
      productId: it.id, qty: it.qty, price: it.price, gstRate: it.gstRate, taxableAmount: it.taxableAmount,
      discount: it.discVal || 0, discountType: it.discType, discountAmount: it.discountAmount || 0,
    })),
    discountAmount: screen.totalDiscount, billDiscountAmount: screen.billDiscountAmount, totalAmount: screen.grandTotal,
    paidAmount: paid ?? screen.grandTotal,
  }, shop.userId);
  // What the invoice page receives: the stored bill as JSON
  return JSON.parse(JSON.stringify(await mongoose.model('SalesInvoice').findById(invoice._id).lean()));
};

const assertAddsUp = (saved, model) => {
  const t = model.totals;
  // Printed totals are the saved ones
  assert.equal(t.taxable, saved.taxableAmount, 'taxable = saved');
  assert.equal(t.cgst, saved.cgstAmount, 'CGST = saved');
  assert.equal(t.sgst, saved.sgstAmount, 'SGST = saved');
  assert.equal(t.igst, saved.igstAmount, 'IGST = saved');
  assert.equal(t.grandTotal, saved.totalAmount, 'grand total = saved');
  assert.equal(t.roundOff, saved.roundOff, 'round off = saved');
  // The lines add up to them
  assert.equal(sum(model.lines.map((l) => l.taxable)), paise(t.taxable), 'lines taxable');
  assert.equal(sum(model.lines.map((l) => l.cgst)), paise(t.cgst), 'lines CGST');
  assert.equal(sum(model.lines.map((l) => l.sgst)), paise(t.sgst), 'lines SGST');
  assert.equal(sum(model.lines.map((l) => l.igst)), paise(t.igst), 'lines IGST');
  assert.equal(sum(model.lines.map((l) => l.discount)), paise(saved.discountAmount), 'lines discount');
  // Taxable + tax + round off = grand total
  assert.equal(paise(t.taxable) + paise(t.tax) + paise(t.roundOff), paise(t.grandTotal), 'taxable + tax + round off');
  // Each line: taxable + its tax = its amount
  for (const l of model.lines) assert.equal(paise(l.taxable) + paise(l.cgst) + paise(l.sgst) + paise(l.igst), paise(l.total));
  // The amount in words is the grand total
  assert.equal(model.amountInWords, amountInWords(saved.totalAmount), 'amount in words');
  assertGstShownOnce(model, buildGstInvoiceHtml(model));
};

/**
 * GST is shown once: in the item table (per line HSN, rate and amount) and in the totals panel.
 * There is no second HSN-wise tax summary table repeating the same figures.
 */
const assertGstShownOnce = (model, html) => {
  assert.equal(model.taxSummary, undefined, 'no tax summary in the model');
  assert.doesNotMatch(html, /Total Tax(?!able)/, 'no HSN-wise tax summary table');
  assert.doesNotMatch(html, /class="sum"/, 'no summary table markup');
  assert.equal((html.match(/<table/g) || []).length, 2, 'only the item table and the totals table');
  assert.equal((html.match(/>HSN\/SAC</g) || []).length, 1, 'one HSN/SAC column heading');
  // Every line keeps its HSN, its rate and its tax in the item table
  const pct = (r) => `${Number.isInteger(r) ? r : Number(r.toFixed(3))}%`;
  const money = (v) => Number(v).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const body = html.slice(html.indexOf('<tbody>'), html.indexOf('</tbody>'));
  for (const l of model.lines) {
    const row = body.split('<tr>').find((r) => r.includes(`<td class="c">${l.sno}</td>`));
    assert.ok(row, `row ${l.sno}`);
    if (l.hsn) assert.ok(row.includes(`>${l.hsn}<`), `HSN of line ${l.sno}`);
    if (model.interState) {
      assert.ok(row.includes(`>${pct(l.gstRate)}<`) && row.includes(`>${money(l.igst)}<`), `IGST of line ${l.sno}`);
    } else {
      assert.ok(row.includes(`>${pct(l.gstRate / 2)}<`) && row.includes(`>${money(l.cgst)}<`) && row.includes(`>${money(l.sgst)}<`), `CGST/SGST of line ${l.sno}`);
    }
  }
  // The totals panel shows each GST head once
  const totals = html.slice(html.indexOf('<table class="totals">'));
  if (model.interState) {
    assert.match(totals, /<td>IGST<\/td>/);
    assert.doesNotMatch(totals, /<td>CGST<\/td>|<td>SGST<\/td>/);
  } else {
    assert.match(totals, /<td>CGST<\/td>/);
    assert.match(totals, /<td>SGST<\/td>/);
    assert.doesNotMatch(totals, /<td>IGST<\/td>/);
  }
};

before(async () => {
  await connectTestDb();
  shop = await createShop('GST Print');
  await settings({ shopName: 'Sri Lakshmi Agro Centre', state: 'Andhra Pradesh', gstNumber: '37ABCDE1234F1Z5', gstType: 'CGST_SGST', address: 'Main Road, Guntur' });
  urea = await shop.product('Urea 45kg', { hsnCode: '31021000', gstRate: 5 });
  seeds = await shop.product('Paddy Seeds', { hsnCode: '10061010', gstRate: 0 });
  pesticide = await shop.product('Pesticide 1L', { hsnCode: '38089199', gstRate: 18 });
  for (const p of [urea, seeds, pesticide]) await shop.buy(p, 500);
  farmer = await customerService.createCustomer({ name: 'Ramesh Kumar', mobile: '9876500001', village: 'Tenali', state: 'Andhra Pradesh' }, shop.userId);
  traderOtherState = await customerService.createCustomer({
    name: 'Karnataka Agri Traders', mobile: '9876500002', address: 'APMC Yard, Ballari', state: 'Karnataka', gstin: '29AAACK1234M1Z2',
  }, shop.userId);
});
after(closeTestDb);

test('intra-state bill: CGST + SGST, seller GSTIN and place of supply, every figure matches the saved bill', async () => {
  const saved = await bill([
    { product: urea, qty: 3, price: 266.5, gst: 5, disc: 10 },
    { product: pesticide, qty: 2, price: 450, gst: 18 },
    { product: seeds, qty: 1, price: 120, gst: 0 },
  ], { customer: farmer, billDiscount: 25, paid: 500 });
  assert.equal(isGstInvoice(saved), true);
  const model = buildGstInvoiceModel(saved, {});
  assertAddsUp(saved, model);
  assert.equal(model.interState, false);
  assert.ok(model.totals.cgst > 0 && model.totals.sgst > 0 && model.totals.igst === 0);
  assert.equal(model.seller.gstin, '37ABCDE1234F1Z5');
  assert.equal(model.placeOfSupply, 'Andhra Pradesh (37)');
  assert.deepEqual(model.lines.map((l) => l.hsn), ['31021000', '38089199', '10061010']);
  assert.equal(model.totals.received, 500);
  assert.equal(paise(model.totals.balance), paise(saved.totalAmount) - 50000);
  const html = buildGstInvoiceHtml(model);
  assert.match(html, /Tax Invoice/);
  assert.match(html, /CGST/);
  assert.doesNotMatch(html, />IGST</);
  assert.match(html, /Place of Supply<\/span><span>Andhra Pradesh \(37\)/);
  assert.ok(html.includes(model.amountInWords));
});

test('inter-state bill: IGST only, the buyer GSTIN and the buyer state as place of supply', async () => {
  await settings({ gstType: 'IGST' });
  const saved = await bill([
    { product: urea, qty: 10, price: 266.5, gst: 5 },
    { product: pesticide, qty: 1, price: 450, gst: 18, disc: 15 },
  ], { customer: traderOtherState, gstType: 'IGST' });
  await settings({ gstType: 'CGST_SGST' });
  assert.equal(saved.gstType, 'IGST');
  const model = buildGstInvoiceModel(saved, {});
  assertAddsUp(saved, model);
  assert.equal(model.interState, true);
  assert.equal(model.totals.cgst + model.totals.sgst, 0);
  assert.ok(model.totals.igst > 0);
  assert.equal(model.buyer.gstin, '29AAACK1234M1Z2');
  assert.equal(model.placeOfSupply, 'Karnataka (29)');
  const html = buildGstInvoiceHtml(model);
  assert.match(html, /IGST/);
  assert.doesNotMatch(html, />CGST</);
  assert.match(html, /Inter-state \(IGST\)/);
});

test('GST-inclusive prices: taxable value is the stored one, and the totals still add up', async () => {
  await settings({ pricesIncludeGst: true });
  const saved = await bill([
    { product: urea, qty: 7, price: 279.83, gst: 5 },
    { product: pesticide, qty: 3, price: 531, gst: 18, disc: 20 },
  ], { customer: farmer, pricesIncludeGst: true, billDiscount: 13 });
  await settings({ pricesIncludeGst: false });
  assert.equal(saved.pricesIncludeGst, true);
  const model = buildGstInvoiceModel(saved, {});
  assertAddsUp(saved, model);
  assert.match(buildGstInvoiceHtml(model), /Rate<br>\(incl\. GST\)/);
});

test('a reprint shows the bill as it was: later setting changes do not alter it', async () => {
  const saved = await bill([{ product: urea, qty: 2, price: 266.5, gst: 5 }], { customer: farmer });
  const before = buildGstInvoiceModel(saved, {});
  await settings({ gstNumber: '36ZZZZZ9999Z1Z9', state: 'Telangana', gstType: 'IGST' });
  const current = await mongoose.model('ShopSettings').findOne({ userId: shop.userId }).lean();
  const after = buildGstInvoiceModel(saved, current);
  await settings({ gstNumber: '37ABCDE1234F1Z5', state: 'Andhra Pradesh', gstType: 'CGST_SGST' });
  assert.equal(after.seller.gstin, '37ABCDE1234F1Z5');
  assert.equal(after.placeOfSupply, 'Andhra Pradesh (37)');
  assert.equal(after.interState, false);
  assert.deepEqual(after.totals, before.totals);
});

test('a bill saved before GSTINs were stored falls back to the current records, and invents nothing', async () => {
  const saved = await bill([{ product: urea, qty: 1, price: 266.5, gst: 5 }]);
  for (const k of ['sellerGstin', 'sellerState', 'customerGstin', 'customerState']) delete saved[k];
  const withSettings = buildGstInvoiceModel(saved, { gstNumber: '37ABCDE1234F1Z5', state: 'Andhra Pradesh' });
  assert.equal(withSettings.seller.gstin, '37ABCDE1234F1Z5');
  const bare = buildGstInvoiceModel(saved, {});
  assert.equal(bare.seller.gstin, '');
  assert.equal(bare.buyer.gstin, '');
  assert.equal(bare.placeOfSupply, '');
  const html = buildGstInvoiceHtml(bare);
  assert.doesNotMatch(html, /GSTIN:/);
  assert.match(html, /Place of Supply<\/span><span>-</);
});

test('the QA bill (0 % and 5 % lines): GST once, ₹886.50 + ₹13.32 + ₹0.18 round off = ₹900', async () => {
  const myco = await shop.product('Mycoraja', { hsnCode: '31010099', gstRate: 0 });
  await shop.buy(myco, 10);
  const saved = await bill([
    { product: myco, qty: 1, price: 620, gst: 0 },
    { product: urea, qty: 1, price: 266.5, gst: 5 },
  ], { customer: farmer, paid: 400 });
  const model = buildGstInvoiceModel(saved, {});
  assertAddsUp(saved, model);
  assert.deepEqual(
    [model.totals.taxable, model.totals.cgst, model.totals.sgst, model.totals.igst, model.totals.roundOff, model.totals.grandTotal, model.totals.balance],
    [886.5, 6.66, 6.66, 0, 0.18, 900, 500]
  );
  assert.equal(model.amountInWords, 'Rupees Nine Hundred Only');
});

test('PDF: GST shown once (no HSN-wise summary), each line keeps HSN, rate and tax, intra- and inter-state', async () => {
  for (const gstType of ['CGST_SGST', 'IGST']) {
    await settings({ gstType });
    const saved = await bill([
      { product: urea, qty: 4, price: 266.5, gst: 5 },
      { product: pesticide, qty: 2, price: 450, gst: 18, disc: 5 },
      { product: seeds, qty: 1, price: 120, gst: 0 },
    ], { customer: gstType === 'IGST' ? traderOtherState : farmer, gstType });
    const model = buildGstInvoiceModel(saved, {});
    assertAddsUp(saved, model);
    const doc = await createGstInvoicePdf(model);
    const pdf = doc.output();
    assert.doesNotMatch(pdf, /Total Tax(?!able)/, `${gstType}: no tax summary table in the PDF`);
    for (const hsn of ['31021000', '38089199', '10061010']) assert.ok(pdf.includes(hsn), `${gstType}: HSN ${hsn} printed`);
    const money = (v) => v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    assert.ok(pdf.includes(`Rs. ${money(model.totals.grandTotal)}`), `${gstType}: grand total printed`);
    assert.ok(pdf.includes(model.amountInWords.split(' ').slice(0, 3).join(' ')), `${gstType}: amount in words printed`);
    if (gstType === 'IGST') {
      assert.ok(pdf.includes('Inter-state') && pdf.includes('IGST'), 'inter-state supply shows IGST');
      assert.ok(!pdf.includes('CGST') && !pdf.includes('SGST'), 'IGST invoice shows no CGST/SGST');
      assert.ok(pdf.includes(money(model.totals.igst)), 'IGST total printed');
    } else {
      assert.ok(pdf.includes('Intra-state') && pdf.includes('CGST') && pdf.includes('SGST'), 'intra-state supply shows CGST and SGST');
      assert.ok(!pdf.includes('IGST'), 'intra-state invoice shows no IGST');
      assert.ok(pdf.includes(money(model.totals.cgst)), 'CGST total printed');
    }
  }
  await settings({ gstType: 'CGST_SGST' });
});

test('a bill without GST keeps the plain invoice', async () => {
  const saved = await bill([{ product: seeds, qty: 4, price: 120, gst: 0 }], { customer: farmer });
  assert.equal(isGstInvoice(saved), false);
});

test('PDF: same figures, and a long bill runs onto further pages with page numbers', async () => {
  const lines = Array.from({ length: 60 }, (_, i) => ({ product: [urea, pesticide, seeds][i % 3], qty: 1 + (i % 4), price: 100 + i, gst: [5, 18, 0][i % 3] }));
  const saved = await bill(lines, { customer: farmer, billDiscount: 99 });
  const model = buildGstInvoiceModel(saved, {});
  assertAddsUp(saved, model);
  const doc = await createGstInvoicePdf(model);
  const pages = doc.getNumberOfPages();
  assert.ok(pages >= 2, `expected several pages, got ${pages}`);
  const pdf = doc.output();
  if (process.env.GST_PDF_SAMPLE) (await import('node:fs')).writeFileSync(process.env.GST_PDF_SAMPLE, Buffer.from(doc.output('arraybuffer')));
  assert.ok(pdf.includes(`Page ${pages} of ${pages}`));
  const money = model.totals.grandTotal.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  assert.ok(pdf.includes(`Rs. ${money}`), 'grand total printed');
  assert.ok(pdf.includes('31021000'), 'HSN printed');
});

test('amount in words, Indian numbering', () => {
  assert.equal(amountInWords(0), 'Rupees Zero Only');
  assert.equal(amountInWords(1234.5), 'Rupees One Thousand Two Hundred Thirty Four and Fifty Paise Only');
  assert.equal(amountInWords(100000), 'Rupees One Lakh Only');
  assert.equal(amountInWords(12345678.09), 'Rupees One Crore Twenty Three Lakh Forty Five Thousand Six Hundred Seventy Eight and Nine Paise Only');
});
