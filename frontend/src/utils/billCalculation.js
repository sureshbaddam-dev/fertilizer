/**
 * VEDIXA bill calculation: the one set of rules for every bill amount.
 *
 * This file exists twice with identical content below this comment:
 *   backend/src/utils/billCalculation.js and frontend/src/utils/billCalculation.js
 * A test (tests/billCalculation.test.mjs) fails if they differ. Change both together.
 *
 * Rules
 *  - Amounts are exact to the paisa while calculating (integer paise).
 *  - Line discount, Percentage: percent of the line, at most 100 %.
 *  - Line discount, Amount: rupees off EACH unit, never more than the unit price.
 *    (Never guessed from the size of the number.)
 *  - A bill/shop discount (rupees) is shared over eligible lines in proportion to what is left of
 *    each eligible line after product discount, exactly to the paisa (largest remainder), so the
 *    shares always add up to the bill discount and never make any line negative.
 *  - GST is calculated once per GST rate on the combined taxable value of that rate (in-state: CGST and
 *    SGST each half the rate, rounded to the paisa, so always equal; inter-state: IGST at the full
 *    rate), then shared back to the lines of that rate exactly, so line amounts add up to the bill.
 *  - The bill total is rounded to the nearest rupee (half up); the difference is shown as round off.
 */
import { toPaise, fromPaise, percentOfPaise, sharePaise } from './money.js';

export const SHOP_DISCOUNT_APPLICABILITY = Object.freeze({
  ALL_PRODUCTS: 'ALL_PRODUCTS',
  SELECTED_CATEGORIES: 'SELECTED_CATEGORIES',
  EXCLUDE_PRODUCT_DISCOUNT: 'EXCLUDE_PRODUCT_DISCOUNT',
});

const isAmountType = (type) => ['amount', '₹'].includes(String(type || '').toLowerCase());

const parseDateBound = (rawDate, boundary = 'start') => {
  if (rawDate === null || rawDate === undefined || rawDate === '') return null;
  if (rawDate instanceof Date) {
    return Number.isNaN(rawDate.getTime()) ? new Date(NaN) : rawDate;
  }
  const str = String(rawDate).trim();
  if (!str) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const suffix = boundary === 'end' ? 'T23:59:59.999+05:30' : 'T00:00:00.000+05:30';
    return new Date(`${str}${suffix}`);
  }
  return new Date(str);
};

/**
 * Checks whether a shop discount is currently enabled, positive, and within optional startDate/endDate.
 * Fails closed (returns false) when dates are malformed/invalid or outside the configured window.
 */
export const isShopDiscountActive = (shopDiscount, referenceDate = new Date()) => {
  if (!shopDiscount || shopDiscount.isEnabled !== true) return false;
  const value = Number(shopDiscount.discountValue);
  if (!Number.isFinite(value) || value <= 0) return false;

  const ref = referenceDate instanceof Date ? referenceDate : new Date(referenceDate);
  const refMs = Number.isNaN(ref.getTime()) ? Date.now() : ref.getTime();

  if (shopDiscount.startDate) {
    const start = parseDateBound(shopDiscount.startDate, 'start');
    if (!start || Number.isNaN(start.getTime())) return false;
    if (refMs < start.getTime()) return false;
  }

  if (shopDiscount.endDate) {
    const end = parseDateBound(shopDiscount.endDate, 'end');
    if (!end || Number.isNaN(end.getTime())) return false;
    if (refMs > end.getTime()) return false;
  }

  return true;
};

/** Computes gross, product discount, and net-after-product-discount in paise for one bill line. */
const computeLineBase = (line) => {
  const quantity = Math.max(0, Number(line.quantity) || 0);
  const pricePaise = Math.max(0, toPaise(line.unitPrice));
  const grossPaise = Math.round(quantity * pricePaise);
  const value = Math.max(0, Number(line.discountValue) || 0);
  const amountType = isAmountType(line.discountType);
  const discountPaise = amountType
    ? Math.min(grossPaise, Math.round(quantity * Math.min(toPaise(value), pricePaise)))
    : Math.min(grossPaise, percentOfPaise(grossPaise, Math.min(value, 100)));
  return {
    quantity,
    pricePaise,
    grossPaise,
    discountPaise,
    afterDiscountPaise: grossPaise - discountPaise,
    discountType: amountType ? 'Amount' : 'Percentage',
    discountValue: value,
    gstRate: Math.max(0, Number(line.gstRate) || 0),
    categoryId: line.categoryId?._id || line.categoryId || null,
    shopDiscountEligible: line.shopDiscountEligible !== false,
  };
};

/**
 * Checks whether a single bill line qualifies for Shop Discount under applicabilityMode.
 */
export const isLineEligibleForShopDiscount = (line, shopDiscount) => {
  if (!shopDiscount) return false;
  const mode = shopDiscount.applicabilityMode || SHOP_DISCOUNT_APPLICABILITY.ALL_PRODUCTS;

  if (mode === SHOP_DISCOUNT_APPLICABILITY.EXCLUDE_PRODUCT_DISCOUNT) {
    const base = computeLineBase(line);
    return base.discountPaise <= 0;
  }

  if (mode === SHOP_DISCOUNT_APPLICABILITY.SELECTED_CATEGORIES) {
    const allowed = Array.isArray(shopDiscount.applicableCategories)
      ? new Set(shopDiscount.applicableCategories.map((c) => String(c?._id || c)))
      : new Set();
    if (allowed.size === 0) return false;
    const lineCatId = line?.categoryId?._id || line?.categoryId || '';
    return Boolean(lineCatId && allowed.has(String(lineCatId)));
  }

  return true;
};

/** Shares `totalPaise` over `weights` exactly (largest remainder); never more than a line's weight. */
const shareExactly = (totalPaise, weights) => {
  const sum = weights.reduce((s, w) => s + w, 0);
  if (totalPaise <= 0 || sum <= 0) return weights.map(() => 0);
  const exact = weights.map((w) => (w * totalPaise) / sum);
  const shares = exact.map((x) => Math.floor(x + 1e-9));
  let left = totalPaise - shares.reduce((s, x) => s + x, 0);
  const order = exact.map((x, i) => [x - Math.floor(x + 1e-9), i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (const [, i] of order) {
    if (left <= 0) break;
    if (shares[i] < weights[i]) {
      shares[i] += 1;
      left -= 1;
    }
  }
  return shares;
};

/**
 * lines: [{ quantity, unitPrice, discountType: 'Percentage' | 'Amount', discountValue, gstRate, shopDiscountEligible? }]
 * billDiscount: rupees off the whole bill (after line discounts, allocated across eligible lines)
 * gstType: 'CGST_SGST' (default) or 'IGST'
 * pricesIncludeGst: false (default) adds GST on top of the price. true means the price already
 *   contains GST: per rate, taxable = amount × 100 / (100 + rate) and GST is the rest, so the
 *   customer pays exactly the entered amount.
 */
export const calculateBill = ({ lines = [], billDiscount = 0, gstType = 'CGST_SGST', pricesIncludeGst = false } = {}) => {
  const isIgst = gstType === 'IGST';
  const prepared = lines.map(computeLineBase);

  const eligibleWeights = prepared.map((l) => (l.shopDiscountEligible ? l.afterDiscountPaise : 0));
  const eligibleAfterDiscountPaise = eligibleWeights.reduce((s, w) => s + w, 0);
  const billDiscountPaise = Math.min(eligibleAfterDiscountPaise, Math.max(0, toPaise(billDiscount)));
  const billShares = shareExactly(billDiscountPaise, eligibleWeights);

  // Amount of each line after all discounts (GST included when prices include GST)
  const taxableByLine = prepared.map((l, i) => l.afterDiscountPaise - billShares[i]);
  const cgstByLine = prepared.map(() => 0);
  const sgstByLine = prepared.map(() => 0);
  const igstByLine = prepared.map(() => 0);
  for (const rate of new Set(prepared.map((l) => l.gstRate))) {
    if (rate <= 0) continue;
    const indexes = prepared.map((l, i) => (l.gstRate === rate ? i : -1)).filter((i) => i >= 0);
    const weights = indexes.map((i) => taxableByLine[i]);
    const groupAmount = weights.reduce((s, w) => s + w, 0);
    if (pricesIncludeGst) {
      // GST is inside the amount: take it out per rate, then share the taxable value over the lines
      const groupTaxable = sharePaise(groupAmount, 100, 100 + rate);
      const taxableShares = shareExactly(groupTaxable, weights);
      indexes.forEach((lineIndex, k) => {
        const lineTax = weights[k] - taxableShares[k];
        taxableByLine[lineIndex] = taxableShares[k];
        if (isIgst) igstByLine[lineIndex] = lineTax;
        else {
          cgstByLine[lineIndex] = Math.ceil(lineTax / 2);
          sgstByLine[lineIndex] = lineTax - Math.ceil(lineTax / 2);
        }
      });
      continue;
    }
    const tax = isIgst ? percentOfPaise(groupAmount, rate) : percentOfPaise(groupAmount, rate / 2);
    const shares = shareExactly(tax, weights.map((w) => w * 1000));
    indexes.forEach((lineIndex, k) => {
      if (isIgst) igstByLine[lineIndex] = shares[k];
      else {
        cgstByLine[lineIndex] = shares[k];
        sgstByLine[lineIndex] = shares[k];
      }
    });
  }

  let cgstPaise = 0;
  let sgstPaise = 0;
  let igstPaise = 0;
  const outLines = prepared.map((l, i) => {
    const taxablePaise = taxableByLine[i];
    const lineCgst = cgstByLine[i];
    const lineSgst = sgstByLine[i];
    const lineIgst = igstByLine[i];
    cgstPaise += lineCgst;
    sgstPaise += lineSgst;
    igstPaise += lineIgst;
    const gstPaise = lineCgst + lineSgst + lineIgst;
    return {
      quantity: l.quantity,
      unitPrice: fromPaise(l.pricePaise),
      grossAmount: fromPaise(l.grossPaise),
      discountType: l.discountType,
      discountValue: l.discountValue,
      discountPct: l.discountType === 'Percentage' ? Math.min(l.discountValue, 100) : 0,
      discountAmount: fromPaise(l.discountPaise),
      billDiscountAmount: fromPaise(billShares[i]),
      taxableAmount: fromPaise(taxablePaise),
      gstRate: l.gstRate,
      cgstAmount: fromPaise(lineCgst),
      sgstAmount: fromPaise(lineSgst),
      igstAmount: fromPaise(lineIgst),
      gstAmount: fromPaise(gstPaise),
      lineTotal: fromPaise(taxablePaise + gstPaise),
    };
  });

  const subtotalPaise = prepared.reduce((s, l) => s + l.grossPaise, 0);
  const productDiscountPaise = prepared.reduce((s, l) => s + l.discountPaise, 0);
  const taxablePaise = taxableByLine.reduce((s, x) => s + x, 0);
  const gstPaise = cgstPaise + sgstPaise + igstPaise;
  const exactTotalPaise = taxablePaise + gstPaise;
  const grandTotalPaise = Math.floor((exactTotalPaise + 50) / 100) * 100;

  return {
    lines: outLines,
    subtotal: fromPaise(subtotalPaise),
    productDiscountAmount: fromPaise(productDiscountPaise),
    billDiscountAmount: fromPaise(billDiscountPaise),
    discountAmount: fromPaise(productDiscountPaise + billDiscountPaise),
    taxableAmount: fromPaise(taxablePaise),
    cgstAmount: fromPaise(cgstPaise),
    sgstAmount: fromPaise(sgstPaise),
    igstAmount: fromPaise(igstPaise),
    gstAmount: fromPaise(gstPaise),
    totalBeforeRoundOff: fromPaise(exactTotalPaise),
    roundOff: fromPaise(grandTotalPaise - exactTotalPaise),
    grandTotal: fromPaise(grandTotalPaise),
    pricesIncludeGst: Boolean(pricesIncludeGst),
  };
};

/**
 * Sequential billing engine combining Product Discount + Shop/Manual Bill Discount:
 * 1. Line selling gross amount
 * 2. Product-specific discount
 * 3. Net after product discount
 * 4. Shop Discount (or manual override) on eligible net amount ONLY
 * 5. GST on taxable amounts after both discounts
 * 6. Round off once at final invoice stage
 */
export const calculateBillWithShopDiscount = ({
  lines = [],
  shopDiscount = null,
  manualDiscount = null,
  gstType = 'CGST_SGST',
  referenceDate = new Date(),
  pricesIncludeGst = false,
} = {}) => {
  const preparedBase = lines.map(computeLineBase);
  const totalAfterProductPaise = preparedBase.reduce((s, l) => s + l.afterDiscountPaise, 0);

  const rawManualVal = Number(manualDiscount?.value);
  const isManualEntered = Boolean(manualDiscount && Number.isFinite(rawManualVal) && rawManualVal > 0);
  const shopActive = !isManualEntered && isShopDiscountActive(shopDiscount, referenceDate);

  let requestedBillDiscountPaise = 0;
  let billDiscountSource = 'none';
  let billDiscountValue = 0;
  let billDiscountType = 'amount';
  let eligibilityFlags;
  let eligibleNetPaise = 0;

  if (isManualEntered) {
    const rawType = String(manualDiscount.type || 'amount').toLowerCase();
    billDiscountType = rawType === 'percentage' || rawType === '%' ? 'percentage' : 'amount';
    billDiscountValue = billDiscountType === 'percentage' ? Math.min(100, Math.max(0, rawManualVal)) : Math.max(0, rawManualVal);
    eligibilityFlags = preparedBase.map(() => true);
    eligibleNetPaise = totalAfterProductPaise;
    requestedBillDiscountPaise = billDiscountType === 'percentage'
      ? percentOfPaise(eligibleNetPaise, billDiscountValue)
      : Math.min(eligibleNetPaise, toPaise(billDiscountValue));
    billDiscountSource = requestedBillDiscountPaise > 0 ? 'manual' : 'none';
  } else if (shopActive) {
    eligibilityFlags = lines.map((line) => isLineEligibleForShopDiscount(line, shopDiscount));
    eligibleNetPaise = preparedBase.reduce(
      (sum, base, idx) => (eligibilityFlags[idx] ? sum + base.afterDiscountPaise : sum),
      0
    );
    const rawShopVal = Number(shopDiscount.discountValue);
    const rawShopType = String(shopDiscount.discountType || 'percentage').toLowerCase();
    billDiscountType = rawShopType === 'percentage' || rawShopType === '%' ? 'percentage' : 'amount';
    billDiscountValue = billDiscountType === 'percentage' ? Math.min(100, Math.max(0, rawShopVal)) : Math.max(0, rawShopVal);
    requestedBillDiscountPaise = billDiscountType === 'percentage'
      ? percentOfPaise(eligibleNetPaise, billDiscountValue)
      : Math.min(eligibleNetPaise, toPaise(billDiscountValue));
    billDiscountSource = requestedBillDiscountPaise > 0 ? 'shop' : 'none';
  } else {
    eligibilityFlags = preparedBase.map(() => false);
  }

  const linesWithEligibility = lines.map((line, idx) => ({
    ...line,
    shopDiscountEligible: eligibilityFlags[idx],
  }));

  const bill = calculateBill({
    lines: linesWithEligibility,
    billDiscount: fromPaise(requestedBillDiscountPaise),
    gstType,
    pricesIncludeGst,
  });

  const eligibleItemsCount = eligibilityFlags.filter(Boolean).length;

  return {
    ...bill,
    lineEligibility: eligibilityFlags,
    netAfterProductDiscount: fromPaise(totalAfterProductPaise),
    billDiscountSource,
    billDiscountValue: bill.billDiscountAmount > 0 ? billDiscountValue : 0,
    billDiscountType: bill.billDiscountAmount > 0 ? billDiscountType : 'amount',
    shopDiscountAmount: billDiscountSource === 'shop' ? bill.billDiscountAmount : 0,
    shopDiscountActive: shopActive,
    applicabilityMode: shopDiscount?.applicabilityMode || SHOP_DISCOUNT_APPLICABILITY.ALL_PRODUCTS,
    eligibleNetAmount: fromPaise(eligibleNetPaise),
    excludedNetAmount: fromPaise(Math.max(0, totalAfterProductPaise - eligibleNetPaise)),
    eligibleItemsCount,
    excludedItemsCount: Math.max(0, lines.length - eligibleItemsCount),
  };
};
