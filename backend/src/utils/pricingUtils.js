/**
 * Centralized money rounding helper throughout the entire application.
 * All monetary amounts are strictly rounded to the nearest whole rupee (0 paise/decimals).
 * Examples: 1593.42 -> 1593, 1593.50 -> 1594, 243.20 -> 243, 243.80 -> 244.
 */
export const roundMoney = (val) => {
  if (val === null || val === undefined || val === '') return 0;
  const num = Number(val);
  if (isNaN(num)) return 0;
  return Math.round(num);
};

export const normalizeMoney = roundMoney;

export const MONEY_TOLERANCE = 0;

/**
 * Helper to check if a value is genuinely configured (distinguishing explicit 0 from null/undefined/missing/empty string).
 */
export const isConfigured = (val) => {
  if (val === null || val === undefined || val === '') return false;
  const num = Number(val);
  return !isNaN(num);
};

/**
 * Single source of truth for resolving effective GST rate.
 * Priority:
 * 1. Batch GST rate > 0 -> returns batch.gstRate
 * 2. Batch GST rate === 0:
 *    - If explicitly marked zero (isExplicitGstZero / isExplicitZero) -> returns 0
 *    - If product GST rate is configured and > 0 -> returns product.gstRate (legacy default 0 fallback)
 *    - Else -> returns 0
 * 3. Batch GST rate null/undefined/missing:
 *    - If product GST rate is configured -> returns product.gstRate
 *    - Else -> returns 0
 */
export const resolveEffectiveGstRate = (batch, product) => {
  if (batch && isConfigured(batch.gstRate)) {
    const bGst = Number(batch.gstRate);
    if (bGst > 0) {
      return bGst;
    }
    if (batch.isExplicitGstZero === true || batch.isExplicitZero === true) {
      return 0;
    }
    if (product && isConfigured(product.gstRate) && Number(product.gstRate) > 0) {
      return Number(product.gstRate);
    }
    return 0;
  }
  if (product && isConfigured(product.gstRate)) {
    return Number(product.gstRate);
  }
  return 0;
};

/**
 * Single source of truth for resolving effective discount.
 * Priority:
 * 1. Batch discount > 0 -> returns { discount: batch.discount, discountType }
 * 2. Batch discount === 0:
 *    - If explicitly marked zero (isExplicitDiscountZero / isExplicitZero) -> returns { discount: 0, discountType }
 *    - If product discount is configured and > 0 -> returns { discount: product.discount, discountType: product.discountType } (legacy default 0 fallback)
 *    - Else -> returns { discount: 0, discountType }
 * 3. Batch discount null/undefined/missing:
 *    - If product discount is configured -> returns { discount: product.discount, discountType: product.discountType }
 *    - Else -> returns { discount: 0, discountType: 'Percentage' }
 */
export const resolveEffectiveDiscount = (batch, product) => {
  if (batch && isConfigured(batch.discount)) {
    const bDisc = Number(batch.discount);
    const discType = batch.discountType || product?.discountType || 'Percentage';
    if (bDisc > 0) {
      return {
        discount: bDisc,
        discountType: discType,
      };
    }
    if (batch.isExplicitDiscountZero === true || batch.isExplicitZero === true) {
      return {
        discount: 0,
        discountType: discType,
      };
    }
    if (product && isConfigured(product.discount) && Number(product.discount) > 0) {
      return {
        discount: Number(product.discount),
        discountType: product.discountType || 'Percentage',
      };
    }
    return {
      discount: 0,
      discountType: discType,
    };
  }
  if (product && isConfigured(product.discount)) {
    return {
      discount: Number(product.discount),
      discountType: product.discountType || 'Percentage',
    };
  }
  return {
    discount: 0,
    discountType: 'Percentage',
  };
};

/**
 * Picks the discount a bill line asks for, in the unit of its type:
 *  - Amount:     rupees per unit (discVal / discountVal / discount). discountPct is only a rounded
 *                percentage for display there and must never be read as rupees.
 *  - Percentage: percent (discountPct / discVal / discountVal, else a non-zero discount).
 * Returns null when the line does not name a discount.
 */
export const resolveLineDiscount = (item) => {
  const type = String(item?.discType || item?.discountType || 'Percentage');
  const isAmount = type.toLowerCase() === 'amount' || type === '₹';
  const candidates = isAmount
    ? [item?.discVal, item?.discountVal, item?.discount]
    : [item?.discountPct, item?.discVal, item?.discountVal];
  const value = candidates.find(isConfigured);
  if (value !== undefined) {
    return { discount: Math.max(0, Number(value)), discountType: isAmount ? 'Amount' : 'Percentage' };
  }
  if (isAmount && isConfigured(item?.discountPct)) {
    return { discount: Math.max(0, Number(item.discountPct)), discountType: 'Percentage' };
  }
  // A percentage sent only as `discount` (other apps and API clients) counts too. A 0 there is not read
  // as "no discount", so the product's own discount still applies when nothing else is named.
  if (!isAmount && isConfigured(item?.discount) && Number(item.discount) > 0) {
    return { discount: Math.max(0, Number(item.discount)), discountType: 'Percentage' };
  }
  return null;
};

/**
 * Authoritative Invoice Payment Status Calculator with Floating-Point Protection.
 *
 * Status Rules:
 * 1. Cancelled: If currentStatus is 'Cancelled' or 'cancelled', returns 'Cancelled'.
 * 2. Paid: If dueAmount <= MONEY_TOLERANCE (0.01), returns 'Paid'.
 * 3. Partial: If paidAmount > MONEY_TOLERANCE AND dueAmount > MONEY_TOLERANCE, returns 'Partial'.
 * 4. Due: If paidAmount <= MONEY_TOLERANCE AND dueAmount > MONEY_TOLERANCE, returns 'Due'.
 */
export const calculateInvoicePaymentStatus = (totalAmount, paidAmount, dueAmount, currentStatus = '') => {
  const statusStr = (currentStatus || '').toString().trim().toLowerCase();
  if (statusStr === 'cancelled') {
    return 'Cancelled';
  }

  const normTotal = Math.max(0, normalizeMoney(totalAmount));
  const normPaid = Math.max(0, normalizeMoney(paidAmount));

  let normDue = dueAmount !== undefined && dueAmount !== null
    ? normalizeMoney(dueAmount)
    : normalizeMoney(normTotal - normPaid);

  if (normDue < 0) normDue = 0;

  if (normDue <= MONEY_TOLERANCE) {
    return 'Paid';
  }

  if (normPaid > MONEY_TOLERANCE && normDue > MONEY_TOLERANCE) {
    return 'Partial';
  }

  return 'Due';
};

