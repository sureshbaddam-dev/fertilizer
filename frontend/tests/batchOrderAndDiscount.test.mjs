// Website rules that must match the server: batch selling order (expiry, then purchase date, then entry
// time, then id), GST per batch, and which field names a line discount.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareBatchesFefo, sellableBatches, batchPurchaseTime } from '../src/utils/batchSelection.js';
import { resolveLineDiscount, resolveEffectiveGstRate } from '../src/utils/pricing.js';
import { getSalePrice } from '../src/utils/productPrice.js';

const d = (s) => new Date(s);

test('batches with the same expiry are sold in purchase-date order, not entry order', () => {
  const enteredFirst = { _id: 'a', currentStock: 5, sellingPrice: 120, fifoDate: d('2026-12-20T10:00:00Z'), createdAt: d('2026-12-20T10:00:00Z') };
  const boughtFirst = { _id: 'b', currentStock: 5, sellingPrice: 110, fifoDate: d('2026-12-15T10:00:00Z'), createdAt: d('2026-12-21T10:00:00Z') };
  assert.deepEqual(sellableBatches([enteredFirst, boughtFirst]).map((b) => b._id), ['b', 'a']);
  assert.equal(getSalePrice({ batches: [enteredFirst, boughtFirst], defaultSellingPrice: 100 }).price, 110, 'the price shown is the batch sold first');
});

test('expiry still comes first; equal purchase dates fall back to entry time, then id', () => {
  const sameDay = d('2026-12-01T00:00:00Z');
  const soonExpiry = { _id: 'x', expiryDate: d('2027-01-10'), fifoDate: d('2026-12-10'), createdAt: d('2026-12-10') };
  const lateExpiry = { _id: 'y', expiryDate: d('2027-06-10'), fifoDate: d('2026-11-01'), createdAt: d('2026-11-01') };
  assert.equal([lateExpiry, soonExpiry].sort(compareBatchesFefo)[0]._id, 'x');
  const p = { _id: 'p', fifoDate: sameDay, createdAt: d('2026-12-02') };
  const q = { _id: 'q', fifoDate: sameDay, createdAt: d('2026-12-01') };
  const r = { _id: 'r', fifoDate: sameDay, createdAt: d('2026-12-01') };
  assert.deepEqual([p, r, q].sort(compareBatchesFefo).map((b) => b._id), ['q', 'r', 'p']);
  assert.equal(batchPurchaseTime({ createdAt: sameDay }), sameDay.getTime(), 'no purchase date: entry time');
});

test('each batch keeps its own GST rate, falling back to the product rate', () => {
  const product = { gstRate: 5 };
  assert.equal(resolveEffectiveGstRate({ gstRate: 12 }, product), 12);
  assert.equal(resolveEffectiveGstRate({ gstRate: null }, product), 5);
  assert.equal(resolveEffectiveGstRate({ gstRate: 0, isExplicitGstZero: true }, product), 0);
});

test('a percentage sent only as `discount` counts; 0 there keeps the product discount', () => {
  assert.deepEqual(resolveLineDiscount({ discountType: 'Percentage', discount: 12 }), { discount: 12, discountType: 'Percentage' });
  assert.equal(resolveLineDiscount({ discountType: 'Percentage', discount: 0 }), null);
  assert.deepEqual(resolveLineDiscount({ discType: 'Percentage', discountPct: 3, discount: 12 }), { discount: 3, discountType: 'Percentage' });
});
