import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';
import { calculatePurchaseTotals } from '../src/utils/purchaseCalculation.js';
import { toPaise } from '../src/utils/money.js';
import { calculatePurchaseTotals as screenTotals, purchaseLinePayload } from '../../frontend/src/utils/purchaseTotals.js';

const read = (path) => fs.readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const { purchaseService } = await import('../src/modules/purchases/services/purchase.service.js');
const { purchaseReturnService } = await import('../src/modules/purchases/services/purchaseReturn.service.js');
const model = (name) => mongoose.model(name);
before(() => connectTestDb());
after(closeTestDb);

test('the server and the purchase screen use the identical purchase calculation file', () => {
  assert.equal(read('../src/utils/purchaseCalculation.js'), read('../../frontend/src/utils/purchaseCalculation.js'));
});

test('GST added on top: worked out per rate for the invoice, CGST = SGST, typed GST kept for lines without a rate', () => {
  const t = calculatePurchaseTotals([
    { quantity: 10, purchaseRate: 100, purchaseGstRate: 5 },
    { quantity: 2, purchaseRate: 250, purchaseGstRate: 18, discount: 10, discountType: 'Percentage' },
    { quantity: 1, purchaseRate: 200, taxAmount: 12 },
    { quantity: 1, purchaseRate: 50 },
  ]);
  assert.deepEqual([t.taxableAmount, t.cgstAmount, t.sgstAmount, t.igstAmount], [1700, 65.5, 65.5, 0]);
  assert.equal(t.taxAmount, 143, '25 + 25 + 40.5 + 40.5 + 12 typed');
  assert.equal(t.totalInvoiceAmount, 1843);
  assert.deepEqual(t.gstBreakdown, [
    { rate: 5, taxableAmount: 1000, cgstAmount: 25, sgstAmount: 25, igstAmount: 0, taxAmount: 50 },
    { rate: 18, taxableAmount: 450, cgstAmount: 40.5, sgstAmount: 40.5, igstAmount: 0, taxAmount: 81 },
  ]);
  assert.deepEqual(t.lines.map((l) => [l.gstPercent, l.taxAmount, l.netUnitCost]), [[5, 50, 100], [18, 81, 225], [0, 12, 200], [0, 0, 50]]);
});

test('rates that include GST: taxable value taken out exactly; IGST for another state', () => {
  const inc = calculatePurchaseTotals([{ quantity: 1, purchaseRate: 1180, purchaseGstRate: 18 }], { ratesIncludeGst: true });
  assert.deepEqual([inc.taxableAmount, inc.cgstAmount, inc.sgstAmount, inc.totalInvoiceAmount], [1000, 90, 90, 1180]);
  assert.equal(inc.lines[0].netUnitCost, 1000, 'stock cost never includes GST');
  const igst = calculatePurchaseTotals([{ quantity: 3, purchaseRate: 33.33, purchaseGstRate: 12 }], { gstType: 'IGST' });
  assert.deepEqual([igst.taxableAmount, igst.igstAmount, igst.cgstAmount, igst.totalInvoiceAmount], [99.99, 12, 0, 111.99]);
  const odd = calculatePurchaseTotals([{ quantity: 3, purchaseRate: 33.33, purchaseGstRate: 5 }], { ratesIncludeGst: true });
  assert.equal(odd.totalInvoiceAmount, 99.99, 'an inclusive total is never changed');
  assert.equal(toPaise(odd.taxableAmount) + toPaise(odd.taxAmount), 9999);
});

test('the screen shows the same totals the server saves; payload carries the GST rate only when chosen', () => {
  const items = [
    { quantity: '7', purchaseRate: '41.37', discount: '3.5', discountType: 'Percentage', purchaseGstRate: '12' },
    { quantity: '2', purchaseRate: '99.99', discount: '5', discountType: 'Amount', purchaseGstRate: '' },
  ];
  for (const options of [{}, { gstType: 'IGST' }, { ratesIncludeGst: true }]) {
    const screen = screenTotals(items, options);
    const server = calculatePurchaseTotals(items.map(purchaseLinePayload), options);
    assert.deepEqual([screen.totalInvoiceAmount, screen.taxAmount], [server.totalInvoiceAmount, server.taxAmount]);
  }
  assert.equal(purchaseLinePayload(items[0]).purchaseGstRate, 12);
  assert.equal('purchaseGstRate' in purchaseLinePayload(items[1]), false);
});

test('saved purchase: GST stored per invoice, supplier owes the GST, batch cost excludes it; a return gives back its GST share', async () => {
  const shop = await createShop('PurchaseGst');
  const product = await shop.product('Urea');
  const balance = async () => (await model('Supplier').findById(shop.supplier._id)).outstandingBalance;

  await assert.rejects(purchaseService.createPurchase({
    supplierId: shop.supplier._id, items: [{ productId: product._id, quantity: 1, purchaseRate: 10, purchaseGstRate: 17 }],
  }, shop.userId), /not a valid GST rate/);

  const { purchase } = await purchaseService.createPurchase({
    supplierId: shop.supplier._id,
    gstType: 'CGST_SGST',
    items: [{ productId: product._id, quantity: 10, purchaseRate: 100, purchaseGstRate: 18, sellingPrice: 150 }],
  }, shop.userId);
  assert.deepEqual([purchase.taxableAmount, purchase.cgstAmount, purchase.sgstAmount, purchase.taxAmount, purchase.totalInvoiceAmount],
    [1000, 90, 90, 180, 1180]);
  assert.deepEqual(purchase.gstBreakdown.map((g) => [g.rate, g.taxAmount]), [[18, 180]]);
  assert.equal(await balance(), 1180);
  const item = await model('PurchaseItem').findOne({ purchaseId: purchase._id }).lean();
  assert.deepEqual([item.gstPercent, item.cgstAmount, item.sgstAmount, item.taxAmount, item.taxableAmount], [18, 90, 90, 180, 1000]);
  assert.equal((await model('ProductBatch').findOne({ purchaseId: purchase._id })).purchaseRate, 100);

  await purchaseReturnService.processSupplierReturn({ productId: product._id, purchaseId: purchase._id, quantity: 4, reason: 'Torn bags' }, shop.userId);
  const ret = await model('PurchaseReturn').findOne({ purchaseId: purchase._id }).lean();
  assert.deepEqual([ret.purchasePrice, ret.taxAmount, ret.returnValue], [100, 72, 472]);
  assert.equal(await balance(), 708, '1180 − 472');

  await purchaseReturnService.updateSupplierReturn(String(ret._id), { quantity: 5 }, shop.userId);
  const after = await model('PurchaseReturn').findById(ret._id).lean();
  assert.deepEqual([after.taxAmount, after.returnValue], [90, 590]);
  assert.equal(await balance(), 590, '1180 − 590');
});

test('purchases without a GST rate total as before; a typed GST amount is shared on return', async () => {
  const shop = await createShop('PurchaseNoGst');
  const product = await shop.product('DAP');
  const { purchase } = await shop.buy(product, 4, { item: { purchaseRate: 250, taxAmount: 20 } });
  assert.deepEqual([purchase.taxAmount, purchase.totalInvoiceAmount, purchase.cgstAmount, purchase.gstBreakdown.length], [20, 1020, 0, 0]);
  await purchaseReturnService.processSupplierReturn({ productId: product._id, purchaseId: purchase._id, quantity: 1, reason: 'Wet' }, shop.userId);
  const ret = await model('PurchaseReturn').findOne({ purchaseId: purchase._id }).lean();
  assert.deepEqual([ret.taxAmount, ret.returnValue], [5, 255], 'typed GST is shared by quantity too');
});
