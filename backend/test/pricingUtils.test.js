import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  roundMoney,
  normalizeMoney,
  isConfigured,
  resolveEffectiveGstRate,
  resolveEffectiveDiscount,
  calculateInvoicePaymentStatus,
  calculateItemDiscountAuthoritative,
  calculateAuthoritativeInvoiceTotals,
} from '../src/utils/pricingUtils.js';

describe('roundMoney', () => {
  it('rounds to the nearest whole rupee (examples from the doc comment)', () => {
    assert.equal(roundMoney(1593.42), 1593);
    assert.equal(roundMoney(1593.5), 1594);
    assert.equal(roundMoney(243.2), 243);
    assert.equal(roundMoney(243.8), 244);
  });

  it('accepts numeric strings', () => {
    assert.equal(roundMoney('99.6'), 100);
  });

  it('treats null, undefined, empty string and non-numbers as 0', () => {
    for (const v of [null, undefined, '', 'abc', NaN]) {
      assert.equal(roundMoney(v), 0, `value ${String(v)}`);
    }
  });

  it('normalizeMoney is the same function', () => {
    assert.equal(normalizeMoney, roundMoney);
  });
});

describe('isConfigured', () => {
  it('counts explicit zero as configured', () => {
    assert.equal(isConfigured(0), true);
    assert.equal(isConfigured('0'), true);
    assert.equal(isConfigured(5), true);
  });

  it('rejects missing and non-numeric values', () => {
    for (const v of [null, undefined, '', 'x']) {
      assert.equal(isConfigured(v), false, `value ${String(v)}`);
    }
  });
});

describe('resolveEffectiveGstRate', () => {
  const product = { gstRate: 18 };

  it('uses the batch rate when it is above zero', () => {
    assert.equal(resolveEffectiveGstRate({ gstRate: 5 }, product), 5);
    assert.equal(resolveEffectiveGstRate({ gstRate: '12' }, product), 12);
  });

  it('keeps an explicit batch zero', () => {
    assert.equal(resolveEffectiveGstRate({ gstRate: 0, isExplicitGstZero: true }, product), 0);
    assert.equal(resolveEffectiveGstRate({ gstRate: 0, isExplicitZero: true }, product), 0);
  });

  it('falls back to the product rate for a legacy batch zero', () => {
    assert.equal(resolveEffectiveGstRate({ gstRate: 0 }, product), 18);
    assert.equal(resolveEffectiveGstRate({ gstRate: 0 }, { gstRate: 0 }), 0);
  });

  it('uses the product rate when the batch has none', () => {
    assert.equal(resolveEffectiveGstRate({}, product), 18);
    assert.equal(resolveEffectiveGstRate(undefined, product), 18);
    assert.equal(resolveEffectiveGstRate({ gstRate: '' }, product), 18);
  });

  it('returns 0 when nothing is configured', () => {
    assert.equal(resolveEffectiveGstRate(undefined, undefined), 0);
    assert.equal(resolveEffectiveGstRate({}, {}), 0);
  });
});

describe('resolveEffectiveDiscount', () => {
  const product = { discount: 10, discountType: 'Amount' };

  it('uses the batch discount when it is above zero, with the batch type first', () => {
    assert.deepEqual(resolveEffectiveDiscount({ discount: 5, discountType: 'Percentage' }, product), {
      discount: 5,
      discountType: 'Percentage',
    });
    // Batch without a type borrows the product's type.
    assert.deepEqual(resolveEffectiveDiscount({ discount: 5 }, product), { discount: 5, discountType: 'Amount' });
  });

  it('keeps an explicit batch zero', () => {
    assert.deepEqual(resolveEffectiveDiscount({ discount: 0, isExplicitDiscountZero: true }, product), {
      discount: 0,
      discountType: 'Amount',
    });
  });

  it('falls back to the product discount for a legacy batch zero', () => {
    assert.deepEqual(resolveEffectiveDiscount({ discount: 0 }, product), { discount: 10, discountType: 'Amount' });
  });

  it('uses the product discount when the batch has none', () => {
    assert.deepEqual(resolveEffectiveDiscount({}, { discount: 3 }), { discount: 3, discountType: 'Percentage' });
  });

  it('defaults to 0 percent when nothing is configured', () => {
    assert.deepEqual(resolveEffectiveDiscount(undefined, undefined), { discount: 0, discountType: 'Percentage' });
  });
});

describe('calculateInvoicePaymentStatus', () => {
  it('returns Cancelled for a cancelled invoice in any letter case', () => {
    assert.equal(calculateInvoicePaymentStatus(100, 0, 100, 'cancelled'), 'Cancelled');
    assert.equal(calculateInvoicePaymentStatus(100, 100, 0, ' Cancelled '), 'Cancelled');
  });

  it('returns Paid, Partial or Due from the paid and due amounts', () => {
    assert.equal(calculateInvoicePaymentStatus(100, 100, 0), 'Paid');
    assert.equal(calculateInvoicePaymentStatus(100, 40, 60), 'Partial');
    assert.equal(calculateInvoicePaymentStatus(100, 0, 100), 'Due');
  });

  it('computes due from total minus paid when due is not given', () => {
    assert.equal(calculateInvoicePaymentStatus(100, 40), 'Partial');
    assert.equal(calculateInvoicePaymentStatus(100, 150), 'Paid');
  });

  it('treats a due amount under half a rupee as Paid', () => {
    assert.equal(calculateInvoicePaymentStatus(100, 99.6, 0.4), 'Paid');
  });
});

describe('calculateItemDiscountAuthoritative', () => {
  it('applies a percentage discount to the line gross', () => {
    const r = calculateItemDiscountAuthoritative({ discountPct: 10 }, 3, 333);
    assert.equal(r.grossTotal, 999);
    assert.equal(r.discountAmount, 100); // 99.9 rounded
    assert.equal(r.taxableAmount, 899);
    assert.equal(r.discType, 'Percentage');
  });

  it('treats an Amount discount up to the unit price as per unit', () => {
    const r = calculateItemDiscountAuthoritative({ discType: 'Amount', discVal: 20 }, 5, 100);
    assert.equal(r.discountAmount, 100);
    assert.equal(r.taxableAmount, 400);
  });

  it('treats an Amount discount above the unit price as a line total', () => {
    const r = calculateItemDiscountAuthoritative({ discType: '₹', discVal: 150 }, 5, 100);
    assert.equal(r.discountAmount, 150);
    assert.equal(r.taxableAmount, 350);
  });

  it('never discounts more than the line gross', () => {
    const r = calculateItemDiscountAuthoritative({ discountAmount: 900 }, 2, 100);
    assert.equal(r.discountAmount, 200);
    assert.equal(r.taxableAmount, 0);
  });

  it('returns no discount when none is set', () => {
    const r = calculateItemDiscountAuthoritative({}, 2, 50);
    assert.deepEqual(
      { gross: r.grossTotal, disc: r.discountAmount, taxable: r.taxableAmount },
      { gross: 100, disc: 0, taxable: 100 }
    );
  });
});

describe('calculateAuthoritativeInvoiceTotals', () => {
  it('adds GST per line on the taxable amount', () => {
    const r = calculateAuthoritativeInvoiceTotals({
      items: [
        { quantity: 2, unitPrice: 500, gstRate: 5 },
        { quantity: 1, unitPrice: 1000, gstRate: 18 },
      ],
    });
    assert.equal(r.subtotal, 2000);
    assert.equal(r.taxAmount, 50 + 180);
    assert.equal(r.grandTotal, 2230);
    assert.deepEqual(r.items.map((i) => i.lineTotal), [1050, 1180]);
  });

  it('ignores GST when GST is disabled', () => {
    const r = calculateAuthoritativeInvoiceTotals({
      items: [{ quantity: 1, unitPrice: 1000, gstRate: 18 }],
      isGstEnabled: false,
    });
    assert.equal(r.taxAmount, 0);
    assert.equal(r.grandTotal, 1000);
  });

  it('spreads an amount bill discount over lines by taxable share, after product discounts', () => {
    const r = calculateAuthoritativeInvoiceTotals({
      items: [
        { quantity: 1, unitPrice: 1000, discountPct: 10 }, // taxable 900
        { quantity: 1, unitPrice: 300 }, // taxable 300
      ],
      billDiscountValue: 120,
      billDiscountType: 'amount',
    });
    assert.equal(r.productDiscountAmount, 100);
    assert.equal(r.billDiscountAmount, 120);
    assert.equal(r.discountAmount, 220);
    assert.deepEqual(r.items.map((i) => i.billDiscountAmount), [90, 30]);
    assert.equal(r.grandTotal, 1080); // 1300 - 100 - 120
  });

  it('computes a percentage bill discount on the subtotal after product discounts', () => {
    const r = calculateAuthoritativeInvoiceTotals({
      items: [{ quantity: 1, unitPrice: 1000, discountPct: 10 }],
      billDiscountValue: 10,
      billDiscountType: '%',
    });
    assert.equal(r.billDiscountAmount, 90);
    assert.equal(r.grandTotal, 810);
  });

  it('caps the bill discount at the subtotal', () => {
    const r = calculateAuthoritativeInvoiceTotals({
      items: [{ quantity: 1, unitPrice: 100 }],
      billDiscountValue: 500,
    });
    assert.equal(r.billDiscountAmount, 100);
    assert.equal(r.grandTotal, 0);
  });

  it(
    'line totals add up to the grand total when a bill discount is spread',
    { todo: 'BUG: per-line rounding can over-allocate the bill discount, so lines sum to less than the invoice' },
    () => {
      // Four lines of 10 with a bill discount of 2: each of the first three lines
      // rounds 0.5 up to 1, the last gets max(0, 2 - 3) = 0, so 3 is taken off the
      // lines while the invoice only takes 2 off.
      const r = calculateAuthoritativeInvoiceTotals({
        items: Array.from({ length: 4 }, () => ({ quantity: 1, unitPrice: 10 })),
        billDiscountValue: 2,
      });
      const linesSum = r.items.reduce((s, i) => s + i.lineTotal, 0);
      assert.equal(linesSum, r.grandTotal);
    }
  );
});
