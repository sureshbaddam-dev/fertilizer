import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';
import { calculateBill } from '../src/utils/billCalculation.js';
import { calculateBill as websiteCalculateBill } from '../../frontend/src/utils/billCalculation.js';
import { toPaise } from '../src/utils/money.js';

const read = (path) => fs.readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const { ShopSettings } = await import('../src/modules/settings/models/shopSettings.model.js');
const { invalidateShopSettingsCache } = await import('../src/utils/shopSettingsCache.utils.js');
before(() => connectTestDb());
after(closeTestDb);

test('the server and the website use the identical calculation files', () => {
  assert.equal(read('../src/utils/billCalculation.js'), read('../../frontend/src/utils/billCalculation.js'));
  assert.equal(read('../src/utils/money.js'), read('../../frontend/src/utils/money.js'));
});

test('GST is exact to the paisa; the bill total is rounded with a visible round off', () => {
  const bill = calculateBill({ lines: Array.from({ length: 10 }, () => ({ quantity: 1, unitPrice: 45, gstRate: 5 })) });
  assert.deepEqual([bill.taxableAmount, bill.cgstAmount, bill.sgstAmount, bill.gstAmount], [450, 11.25, 11.25, 22.5]);
  assert.deepEqual([bill.totalBeforeRoundOff, bill.roundOff, bill.grandTotal], [472.5, 0.5, 473]);
  const igst = calculateBill({ lines: [{ quantity: 3, unitPrice: 33.33, gstRate: 18 }], gstType: 'IGST' });
  assert.deepEqual([igst.taxableAmount, igst.igstAmount, igst.cgstAmount, igst.grandTotal, igst.roundOff], [99.99, 18, 0, 118, 0.01]);
});

test('a rupee discount is per unit and never more than the unit price, whatever its size', () => {
  const line = (discountValue) => calculateBill({ lines: [{ quantity: 2, unitPrice: 45, discountType: 'Amount', discountValue }] }).lines[0];
  assert.equal(line(10).discountAmount, 20);
  assert.equal(line(45).discountAmount, 90);
  assert.equal(line(50).discountAmount, 90, 'not treated as a line discount because it is larger than the price');
  assert.equal(calculateBill({ lines: [{ quantity: 2, unitPrice: 45, discountType: 'Percentage', discountValue: 250 }] }).lines[0].discountAmount, 90);
});

test('a bill discount is shared exactly over the lines and never makes a line negative', () => {
  const bill = calculateBill({
    lines: [{ quantity: 1, unitPrice: 0.01 }, { quantity: 3, unitPrice: 33.33 }, { quantity: 1, unitPrice: 100 }],
    billDiscount: 10,
  });
  assert.equal(bill.lines.reduce((s, l) => s + toPaise(l.billDiscountAmount), 0), 1000);
  assert.ok(bill.lines.every((l) => l.taxableAmount >= 0));
  assert.equal(calculateBill({ lines: [{ quantity: 1, unitPrice: 50 }], billDiscount: 80 }).grandTotal, 0);
});

test('5,000 random bills: parts add up, CGST = SGST, round off within 50 paise, both copies agree', () => {
  let seed = 99;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  for (let n = 0; n < 5000; n += 1) {
    const input = {
      lines: Array.from({ length: pick([1, 2, 3, 7]) }, () => ({
        quantity: pick([1, 2, 3, 10, 2.5, 0.75]), unitPrice: pick([45, 266.5, 99.99, 1350.75, 0.35, 1199]),
        discountType: pick(['Percentage', 'Amount']), discountValue: pick([0, 2.5, 10, 12.5, 40, 300]), gstRate: pick([0, 5, 12, 18, 28]),
      })),
      billDiscount: pick([0, 0, 7.77, 25, 1000]),
      gstType: pick(['CGST_SGST', 'IGST']),
    };
    const bill = calculateBill(input);
    const label = JSON.stringify(input);
    assert.deepEqual(websiteCalculateBill(input), bill, label);
    const sum = (key) => bill.lines.reduce((s, l) => s + toPaise(l[key]), 0);
    assert.equal(sum('taxableAmount'), toPaise(bill.taxableAmount), label);
    assert.equal(sum('gstAmount'), toPaise(bill.gstAmount), label);
    assert.equal(sum('billDiscountAmount'), toPaise(bill.billDiscountAmount), label);
    assert.equal(toPaise(bill.taxableAmount) + toPaise(bill.gstAmount) + toPaise(bill.roundOff), toPaise(bill.grandTotal), label);
    assert.equal(toPaise(bill.subtotal) - toPaise(bill.discountAmount), toPaise(bill.taxableAmount), label);
    assert.ok(Math.abs(bill.roundOff) <= 0.5 && Number.isInteger(bill.grandTotal), label);
    assert.equal(bill.cgstAmount, bill.sgstAmount, label);
  }
});

test('saved bills store GST split and round off; total = taxable + GST + round off = paid + advance + due', async () => {
  const shop = await createShop('Gst');
  const p = await shop.product('Seed', { gstRate: 5 });
  await shop.buy(p, 100, { item: { sellingPrice: 45 } });
  const bill = await shop.sell(p, 10, { items: [{ productId: String(p._id), qty: 10, price: 45, gstRate: 5 }], paidAmount: 400 });
  assert.deepEqual([bill.taxableAmount, bill.cgstAmount, bill.sgstAmount, bill.taxAmount, bill.roundOff, bill.totalAmount], [450, 11.25, 11.25, 22.5, 0.5, 473]);
  assert.equal(bill.paidAmount + bill.advanceAdjusted + bill.dueAmount, bill.totalAmount);
  assert.deepEqual(bill.items.map((i) => [i.cgstAmount, i.sgstAmount, i.lineTotal]), [[11.25, 11.25, 472.5]]);

  await ShopSettings.updateOne({ userId: shop.userId }, { $set: { gstType: 'IGST' } }, { upsert: true });
  await invalidateShopSettingsCache(shop.userId);
  const inter = await shop.sell(p, 10, { items: [{ productId: String(p._id), qty: 10, price: 45, gstRate: 5 }], paidAmount: 473 });
  assert.deepEqual([inter.gstType, inter.igstAmount, inter.cgstAmount, inter.totalAmount], ['IGST', 22.5, 0, 473]);
  const stored = await mongoose.model('SalesInvoice').findById(inter._id).lean();
  assert.equal(stored.roundOff, 0.5);
});
