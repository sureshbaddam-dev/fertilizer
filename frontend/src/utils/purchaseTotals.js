import { fromPaise } from './money.js';
import { calculatePurchaseTotals as calculateInvoice } from './purchaseCalculation.js';

/**
 * Purchase totals as shown on the purchase screen. It runs the same file the server runs
 * (purchaseCalculation.js, identical in backend/src/utils), so both agree to the paisa.
 * options: { gstType: 'CGST_SGST' | 'IGST', ratesIncludeGst: boolean } for the whole invoice.
 */
export const calculatePurchaseLine = (item, options) => {
  const [line] = calculateInvoice([item], options).lines;
  return {
    gross: fromPaise(line.grossPaise),
    discount: fromPaise(line.discountPaise),
    net: fromPaise(line.netPaise),
    grossPaise: line.grossPaise,
    discountPaise: line.discountPaise,
  };
};

export const calculatePurchaseTotals = (items = [], options = {}) => {
  const totals = calculateInvoice(items, options);
  return {
    ...totals,
    totalGross: totals.subtotal,
    totalDiscount: totals.discountAmount,
  };
};

/** The fields the server needs to repeat this calculation. */
export const purchaseLinePayload = (item) => {
  const payload = {
    quantity: Number(item.quantity),
    purchaseRate: Number(item.purchaseRate) || 0,
    discount: Math.max(0, Number(item.discount) || 0),
    discountType: ['amount', '₹'].includes(String(item.discountType || '').toLowerCase()) ? 'Amount' : 'Percentage',
  };
  if (item.purchaseGstRate !== undefined && item.purchaseGstRate !== null && item.purchaseGstRate !== '') {
    payload.purchaseGstRate = Number(item.purchaseGstRate);
  }
  return payload;
};
