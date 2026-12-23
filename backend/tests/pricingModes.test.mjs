import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';
import { calculateBill } from '../src/utils/billCalculation.js';
import { toPaise } from '../src/utils/money.js';
import { calculateInvoiceTotals } from '../../frontend/src/utils/pricing.js';
import { creditNoteDeadline, isPastCreditNoteDeadline } from '../../frontend/src/utils/creditNoteDeadline.js';

const { ShopSettings } = await import('../src/modules/settings/models/shopSettings.model.js');
const { invalidateShopSettingsCache } = await import('../src/utils/shopSettingsCache.utils.js');
before(() => connectTestDb());
after(closeTestDb);

test('prices that include GST: taxable value and GST are taken out, the customer pays the price', () => {
  const bill = calculateBill({ lines: [{ quantity: 1, unitPrice: 1180, gstRate: 18 }], pricesIncludeGst: true });
  assert.deepEqual([bill.taxableAmount, bill.cgstAmount, bill.sgstAmount, bill.grandTotal, bill.roundOff], [1000, 90, 90, 1180, 0]);
  const igst = calculateBill({ lines: [{ quantity: 3, unitPrice: 33.33, gstRate: 5 }], gstType: 'IGST', pricesIncludeGst: true });
  assert.equal(toPaise(igst.taxableAmount) + toPaise(igst.igstAmount), 9999);
  const mixed = calculateBill({
    lines: [{ quantity: 7, unitPrice: 41.37, gstRate: 12 }, { quantity: 2, unitPrice: 99.99, gstRate: 5 }, { quantity: 1, unitPrice: 10 }],
    pricesIncludeGst: true,
  });
  assert.equal(toPaise(mixed.totalBeforeRoundOff), 7 * 4137 + 2 * 9999 + 1000);
  assert.equal(toPaise(mixed.cgstAmount) + toPaise(mixed.sgstAmount), toPaise(mixed.gstAmount));
});

test('prices before GST (the default) are unchanged', () => {
  const bill = calculateBill({ lines: [{ quantity: 1, unitPrice: 1000, gstRate: 18 }] });
  assert.deepEqual([bill.taxableAmount, bill.gstAmount, bill.grandTotal, bill.pricesIncludeGst], [1000, 180, 1180, false]);
});

test('the bill follows the shop setting, and the screen shows the same total', async () => {
  const shop = await createShop('Inclusive');
  const p = await shop.product('Seeds', { gstRate: 18 });
  await shop.buy(p, 20);
  const line = { productId: String(p._id), qty: 2, price: 590, gstRate: 18 };
  const before = await shop.sell(p, 2, { items: [line], paidAmount: 1392.4 });
  assert.deepEqual([before.pricesIncludeGst, before.taxAmount, before.totalAmount], [false, 212.4, 1392]);

  await ShopSettings.updateOne({ userId: shop.userId }, { $set: { pricesIncludeGst: true } }, { upsert: true });
  await invalidateShopSettingsCache(shop.userId);
  const bill = await shop.sell(p, 2, { items: [line], paidAmount: 1180 });
  assert.deepEqual([bill.pricesIncludeGst, bill.taxableAmount, bill.taxAmount, bill.totalAmount], [true, 1000, 180, 1180]);
  const stored = await mongoose.model('SalesInvoice').findById(bill._id).lean();
  assert.equal(stored.pricesIncludeGst, true);

  const screen = calculateInvoiceTotals({ items: [{ quantity: 2, price: 590, unitPrice: 590, gstRate: 18 }], pricesIncludeGst: true });
  assert.equal(screen.grandTotal ?? screen.totalAmount, 1180);
});

test('credit note deadline: a warning date only, configurable, off when empty', () => {
  const july2025 = new Date('2025-07-15T06:00:00Z');
  assert.equal(creditNoteDeadline(july2025).toISOString(), '2026-11-30T18:29:59.999Z', '30 Nov after FY 2025-26, end of day in India');
  assert.equal(creditNoteDeadline(new Date('2026-02-10T06:00:00Z')).toISOString(), '2026-11-30T18:29:59.999Z', 'Feb 2026 is still FY 2025-26');
  assert.equal(isPastCreditNoteDeadline(july2025, '11-30', new Date('2026-11-30T12:00:00Z')), false);
  assert.equal(isPastCreditNoteDeadline(july2025, '11-30', new Date('2026-12-01T00:00:00Z')), true);
  assert.equal(isPastCreditNoteDeadline(july2025, '09-30', new Date('2026-10-01T00:00:00Z')), true);
  assert.equal(isPastCreditNoteDeadline(july2025, '', new Date('2030-01-01')), false);
  assert.equal(isPastCreditNoteDeadline(july2025, 'junk', new Date('2030-01-01')), false);
});
