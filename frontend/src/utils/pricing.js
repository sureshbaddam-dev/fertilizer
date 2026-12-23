import {
  calculateBillWithShopDiscount,
  isShopDiscountActive,
  SHOP_DISCOUNT_APPLICABILITY,
} from './billCalculation.js';
import { roundPaise, formatAmount } from './money.js';

export { isShopDiscountActive, SHOP_DISCOUNT_APPLICABILITY };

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

export const formatRupees = (val) => `₹ ${formatAmount(val)}`;

/**
 * Standardized INR currency formatter throughout the application.
 * Formats rounded monetary amounts with Indian Numbering System and 'Rs. ' prefix.
 * Consistent across PDFs, Invoices, Receipts, and UI elements.
 */
export const formatCurrency = (val) => `Rs. ${formatAmount(val)}`;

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
 * Utility to extract the unit price from an invoice item or product.
 * Returns the actual unitPrice from database schema, or fallback fields if present.
 */
export const getItemUnitPrice = (item) => {
  if (!item) return 0;

  // Primary backend schema property
  if (item.unitPrice !== undefined && item.unitPrice !== null) {
    const val = Number(item.unitPrice);
    if (!isNaN(val)) return val;
  }

  // Fallback properties for legacy or external product models
  if (item.sellingPrice !== undefined && item.sellingPrice !== null) {
    const val = Number(item.sellingPrice);
    if (!isNaN(val)) return val;
  }

  if (item.price !== undefined && item.price !== null) {
    const val = Number(item.price);
    if (!isNaN(val)) return val;
  }

  if (item.rate !== undefined && item.rate !== null) {
    const val = Number(item.rate);
    if (!isNaN(val)) return val;
  }

  if (item.salePrice !== undefined && item.salePrice !== null) {
    const val = Number(item.salePrice);
    if (!isNaN(val)) return val;
  }

  if (item.itemPrice !== undefined && item.itemPrice !== null) {
    const val = Number(item.itemPrice);
    if (!isNaN(val)) return val;
  }

  return 0;
};

/**
 * Formats a clean, professional discount string for display on invoices and tables.
 * Example outputs: "10% (₹300)", "₹300", "Rs. 0"
 */
export const formatItemDiscount = (item, effectiveDisc = null, currencyPrefix = 'Rs. ') => {
  const discAmt = effectiveDisc !== null
    ? Number(effectiveDisc)
    : Number(item?.discountAmount !== undefined ? item.discountAmount : (item?.discountVal ?? item?.discount ?? 0));

  // A fixed rupee discount is shown in rupees only; its stored percentage is rounded
  const isAmount = ['amount', '₹'].includes(String(item?.discType || item?.discountType || '').toLowerCase());

  let discPct = 0;
  if (isAmount) {
    discPct = 0;
  } else if (item?.discountPct !== undefined && item?.discountPct !== null && Number(item.discountPct) > 0) {
    discPct = Number(item.discountPct);
  } else if (item?.discountType === 'Percentage' || item?.discType === 'Percentage') {
    if (item?.discVal !== undefined && Number(item.discVal) > 0) {
      discPct = Number(item.discVal);
    } else if (item?.discountVal !== undefined && Number(item.discountVal) > 0) {
      discPct = Number(item.discountVal);
    } else if (item?.discount !== undefined && Number(item.discount) > 0 && Number(item.discount) <= 100) {
      discPct = Number(item.discount);
    }
  }

  if (discAmt <= 0 && discPct <= 0) {
    return `${currencyPrefix}0`;
  }

  if (discPct > 0 && discAmt > 0) {
    return `${discPct}% (${currencyPrefix}${Math.round(discAmt).toLocaleString('en-IN')})`;
  }

  if (discPct > 0) {
    return `${discPct}%`;
  }

  return `${currencyPrefix}${Math.round(discAmt).toLocaleString('en-IN')}`;
};

/**
 * Bill calculation for the billing screen. The money rules live in billCalculation.js, which the
 * server uses unchanged, so the screen and the saved bill always agree to the paisa.
 * Bill discount priority: manual bill discount, then the shop's automatic discount, then none.
 */
/**
 * GST options for showing a saved invoice again (e.g. on the edit page): always what the invoice
 * was billed with, never today's shop settings, so changing those settings affects new bills only.
 * Line GST rates come from the saved lines, so no default rate is applied.
 */
export const savedInvoiceGstOptions = (invoice = {}) => ({
  isGstEnabled: true,
  gstType: invoice?.gstType === 'IGST' ? 'IGST' : 'CGST_SGST',
  defaultGstRate: 0,
  pricesIncludeGst: invoice?.pricesIncludeGst === true,
});

export const calculateInvoiceTotals = ({
  items = [],
  manualDiscountValue = '',
  manualDiscountType = 'percentage',
  shopDiscountData = null,
  isGstEnabled = true,
  gstType = 'CGST_SGST',
  defaultGstRate = 0,
  referenceDate = new Date(),
  pricesIncludeGst = false,
}) => {
  const lines = items.map((item) => {
    const qty = Math.max(0, Number(item.qty !== undefined ? item.qty : item.quantity !== undefined ? item.quantity : 1));
    const price = getItemUnitPrice(item);
    const requested = resolveLineDiscount(item);
    let gstRate = 0;
    if (isGstEnabled) {
      if (isConfigured(item.gstRate)) gstRate = Number(item.gstRate);
      else if (isConfigured(item.gstPercent)) gstRate = Number(item.gstPercent);
      else if (defaultGstRate > 0) gstRate = Number(defaultGstRate);
      if (!Number.isFinite(gstRate) || gstRate < 0) gstRate = 0;
    }
    return {
      item,
      qty,
      price,
      gstRate,
      categoryId: item.categoryId?._id || item.categoryId || null,
      discountType: requested?.discountType || 'Percentage',
      discountValue: requested?.discount || Math.max(0, Number(item.discount) || 0),
    };
  });

  const toBillLine = (l) => ({
    quantity: l.qty,
    unitPrice: l.price,
    discountType: l.discountType,
    discountValue: l.discountValue,
    gstRate: l.gstRate,
    categoryId: l.categoryId,
  });

  const manualInput = String(manualDiscountValue || '').trim();
  const isManualEntered = manualInput !== '' && !Number.isNaN(Number(manualInput)) && Number(manualInput) > 0;
  const manualDiscount = isManualEntered
    ? {
        type: manualDiscountType === 'percentage' || manualDiscountType === '%' ? 'percentage' : 'amount',
        value: Number(manualInput),
      }
    : null;

  const bill = calculateBillWithShopDiscount({
    lines: lines.map(toBillLine),
    shopDiscount: shopDiscountData,
    manualDiscount,
    gstType,
    referenceDate,
    pricesIncludeGst,
  });

  let activeBillDiscount = { type: 'none', value: 0, amount: 0, source: 'none', label: 'No Discount' };
  if (bill.billDiscountSource === 'manual') {
    activeBillDiscount = {
      type: bill.billDiscountType,
      value: bill.billDiscountValue,
      amount: bill.billDiscountAmount,
      source: 'manual',
      label: `Bill Discount (${bill.billDiscountType === 'percentage' ? `${bill.billDiscountValue}%` : `₹${bill.billDiscountValue}`})`,
    };
  } else if (bill.billDiscountSource === 'shop' || bill.shopDiscountActive) {
    const val = Number(shopDiscountData?.discountValue || bill.billDiscountValue || 0);
    const type = shopDiscountData?.discountType === 'percentage' ? 'percentage' : 'amount';
    const baseLabel = shopDiscountData?.title || shopDiscountData?.notes?.trim() || (type === 'percentage' ? `Shop Discount (${val}%)` : `Shop Discount (₹${val})`);
    activeBillDiscount = {
      type,
      value: val,
      amount: bill.billDiscountAmount,
      source: bill.billDiscountAmount > 0 ? 'shop' : 'none',
      label: baseLabel,
    };
  }

  const finalItems = lines.map((l, i) => {
    const out = bill.lines[i];
    return {
      ...l.item,
      qty: l.qty,
      quantity: l.qty,
      price: l.price,
      unitPrice: l.price,
      categoryId: l.categoryId || l.item.categoryId || null,
      shopDiscountEligible: bill.lineEligibility ? Boolean(bill.lineEligibility[i]) : false,
      rawGross: out.grossAmount,
      grossTotal: out.grossAmount,
      discVal: out.discountValue,
      discType: out.discountType,
      discountPct: out.discountPct,
      unitDiscount: l.qty > 0 ? roundPaise(out.discountAmount / l.qty) : 0,
      discountAmount: out.discountAmount,
      taxableBeforeBillDisc: roundPaise(out.taxableAmount + out.billDiscountAmount),
      billDiscountAmount: out.billDiscountAmount,
      taxableAmount: out.taxableAmount,
      gstRate: out.gstRate,
      gstAmount: out.gstAmount,
      cgstAmount: out.cgstAmount,
      sgstAmount: out.sgstAmount,
      igstAmount: out.igstAmount,
      lineTotal: out.lineTotal,
      totalAmount: out.lineTotal,
      hsnCode: l.item.hsnCode || '',
    };
  });

  const distinctGstRates = new Set(lines.map((l) => l.gstRate).filter((r) => r > 0));
  let gstRateLabel = '0%';
  if (isGstEnabled) {
    if (distinctGstRates.size === 1) gstRateLabel = `${[...distinctGstRates][0]}%`;
    else if (distinctGstRates.size > 1) gstRateLabel = 'Mixed';
    else if (defaultGstRate > 0) gstRateLabel = `${defaultGstRate}%`;
  }
  const isIgst = gstType === 'IGST';

  return {
    grossSubtotal: bill.subtotal,
    productDiscountTotal: bill.productDiscountAmount,
    netAfterProductDiscount: bill.netAfterProductDiscount,
    billDiscountAmount: bill.billDiscountAmount,
    shopDiscountAmount: bill.shopDiscountAmount,
    totalDiscount: bill.discountAmount,
    taxableSubtotal: bill.taxableAmount,
    gstTotal: bill.gstAmount,
    gstCalculation: {
      isGstEnabled: Boolean(isGstEnabled && (bill.gstAmount > 0 || distinctGstRates.size > 0 || defaultGstRate > 0)),
      gstRate: distinctGstRates.size === 1 ? [...distinctGstRates][0] : defaultGstRate,
      gstRateLabel,
      gstAmount: bill.gstAmount,
      cgst: bill.cgstAmount,
      sgst: bill.sgstAmount,
      igst: bill.igstAmount,
      gstType: isIgst ? 'IGST' : 'CGST_SGST',
    },
    totalBeforeRoundOff: bill.totalBeforeRoundOff,
    roundOff: bill.roundOff,
    grandTotal: bill.grandTotal,
    activeBillDiscount,
    shopDiscountInfo: {
      isActive: bill.shopDiscountActive,
      applicabilityMode: bill.applicabilityMode,
      eligibleNetAmount: bill.eligibleNetAmount,
      excludedNetAmount: bill.excludedNetAmount,
      eligibleItemsCount: bill.eligibleItemsCount,
      excludedItemsCount: bill.excludedItemsCount,
    },
    items: finalItems,
  };
};
