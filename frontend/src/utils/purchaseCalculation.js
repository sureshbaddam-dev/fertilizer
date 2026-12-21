import { toPaise, fromPaise, percentOfPaise, sharePaise } from './money.js';

/**
 * Totals of a supplier purchase invoice, exact to the paisa. The server and the purchase
 * screen use this same file (backend/src/utils and frontend/src/utils), so both always agree.
 *
 * Per line:
 *  - gross    = quantity × rate
 *  - discount = Percentage: percent of gross; Amount: rupees for the whole line. Never more than gross.
 *  - net      = gross − discount
 *
 * GST, per invoice (options):
 *  - gstType: 'CGST_SGST' (default) or 'IGST', as printed on the supplier's invoice
 *  - ratesIncludeGst: false (default) = the rates are before GST and GST is added;
 *    true = the rates already contain GST and the taxable value is taken out of them.
 * A line with a GST rate (purchaseGstRate) gets its GST worked out per rate for the whole
 * invoice and shared over the lines. A line without one keeps the GST amount typed for it
 * (taxAmount, default 0), as before. Lines without either have no GST, as before.
 *
 * Stock cost per unit (netUnitCost) is the taxable value per unit, never including GST.
 */
export const PURCHASE_GST_RATES = [0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 18, 28, 40];

export const readPurchaseGstRate = (item) => {
  const raw = item?.purchaseGstRate;
  if (raw === undefined || raw === null || raw === '') return null;
  const rate = Number(raw);
  return PURCHASE_GST_RATES.includes(rate) ? rate : NaN;
};

/** Shares `total` paise over `weights` exactly (largest remainder). */
const shareExactly = (total, weights) => {
  const sum = weights.reduce((s, w) => s + w, 0);
  if (total <= 0 || sum <= 0) return weights.map(() => 0);
  const exact = weights.map((w) => (w * total) / sum);
  const shares = exact.map((x) => Math.floor(x + 1e-9));
  let left = total - shares.reduce((s, x) => s + x, 0);
  const order = exact.map((x, i) => [x - Math.floor(x + 1e-9), i]).sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (const [, i] of order) {
    if (left <= 0) break;
    shares[i] += 1;
    left -= 1;
  }
  return shares;
};

export const calculatePurchaseTotals = (items = [], { gstType = 'CGST_SGST', ratesIncludeGst = false } = {}) => {
  const isIgst = gstType === 'IGST';
  const lines = items.map((item) => {
    const quantity = Number(item.quantity) || 0;
    const ratePaise = toPaise(item.purchaseRate ?? item.unitPrice ?? 0);
    const grossPaise = Math.round(quantity * ratePaise);
    const isAmount = ['amount', '₹'].includes(String(item.discountType || '').toLowerCase());
    const discountValue = Math.max(0, Number(item.discount ?? (isAmount ? item.discountAmount : item.discountPercent)) || 0);
    const discountPaise = Math.min(grossPaise, isAmount ? toPaise(discountValue) : percentOfPaise(grossPaise, discountValue));
    const netPaise = grossPaise - discountPaise;
    const gstRate = readPurchaseGstRate(item);
    const hasRate = Number.isFinite(gstRate);
    return {
      quantity,
      ratePaise,
      grossPaise,
      discountPaise,
      netPaise,
      isAmount,
      discountValue,
      gstRate: hasRate ? gstRate : null,
      // Lines with a rate are worked out below; others keep the typed GST amount
      taxablePaise: netPaise,
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: hasRate ? 0 : Math.max(0, toPaise(item.taxAmount || 0)),
      typedTax: !hasRate,
    };
  });

  const breakdown = [];
  for (const rate of [...new Set(lines.filter((l) => l.gstRate > 0).map((l) => l.gstRate))].sort((a, b) => a - b)) {
    const group = lines.filter((l) => l.gstRate === rate);
    const weights = group.map((l) => l.netPaise);
    const groupAmount = weights.reduce((s, w) => s + w, 0);
    if (ratesIncludeGst) {
      const taxableShares = shareExactly(sharePaise(groupAmount, 100, 100 + rate), weights);
      group.forEach((l, k) => {
        const tax = l.netPaise - taxableShares[k];
        l.taxablePaise = taxableShares[k];
        if (isIgst) l.igstPaise = tax;
        else {
          l.cgstPaise = Math.ceil(tax / 2);
          l.sgstPaise = tax - l.cgstPaise;
        }
      });
    } else if (isIgst) {
      const shares = shareExactly(percentOfPaise(groupAmount, rate), weights);
      group.forEach((l, k) => { l.igstPaise = shares[k]; });
    } else {
      const shares = shareExactly(percentOfPaise(groupAmount, rate / 2), weights);
      group.forEach((l, k) => { l.cgstPaise = shares[k]; l.sgstPaise = shares[k]; });
    }
    const sumOf = (key) => group.reduce((s, l) => s + l[key], 0);
    breakdown.push({
      rate,
      taxableAmount: fromPaise(sumOf('taxablePaise')),
      cgstAmount: fromPaise(sumOf('cgstPaise')),
      sgstAmount: fromPaise(sumOf('sgstPaise')),
      igstAmount: fromPaise(sumOf('igstPaise')),
      taxAmount: fromPaise(sumOf('cgstPaise') + sumOf('sgstPaise') + sumOf('igstPaise')),
    });
  }

  const outLines = lines.map((l) => {
    const taxPaise = l.cgstPaise + l.sgstPaise + l.igstPaise;
    return {
      quantity: l.quantity,
      purchaseRate: fromPaise(l.ratePaise),
      grossAmount: fromPaise(l.grossPaise),
      discountType: l.isAmount ? 'Amount' : 'Percentage',
      discountPercent: l.isAmount ? 0 : l.discountValue,
      discountAmount: fromPaise(l.discountPaise),
      gstPercent: l.gstRate ?? 0,
      taxableAmount: fromPaise(l.taxablePaise),
      cgstAmount: l.typedTax ? 0 : fromPaise(l.cgstPaise),
      sgstAmount: l.typedTax ? 0 : fromPaise(l.sgstPaise),
      igstAmount: l.typedTax ? 0 : fromPaise(l.igstPaise),
      taxAmount: fromPaise(taxPaise),
      lineTotal: fromPaise(l.taxablePaise),
      totalAmount: fromPaise(l.taxablePaise + taxPaise),
      // What one unit really cost after the discount, before GST: used for stock value, profit and returns
      netUnitCost: l.quantity > 0 ? fromPaise(Math.round(l.taxablePaise / l.quantity)) : 0,
      grossPaise: l.grossPaise,
      discountPaise: l.discountPaise,
      netPaise: l.netPaise,
      taxPaise,
    };
  });

  const sum = (key) => outLines.reduce((total, line) => total + line[key], 0);
  const sumLines = (key) => lines.filter((l) => !l.typedTax).reduce((s, l) => s + l[key], 0);
  const taxablePaise = lines.reduce((s, l) => s + l.taxablePaise, 0);
  return {
    lines: outLines,
    gstType: isIgst ? 'IGST' : 'CGST_SGST',
    ratesIncludeGst: Boolean(ratesIncludeGst),
    subtotal: fromPaise(sum('grossPaise')),
    discountAmount: fromPaise(sum('discountPaise')),
    taxableAmount: fromPaise(taxablePaise),
    cgstAmount: fromPaise(sumLines('cgstPaise')),
    sgstAmount: fromPaise(sumLines('sgstPaise')),
    igstAmount: fromPaise(sumLines('igstPaise')),
    taxAmount: fromPaise(sum('taxPaise')),
    gstBreakdown: breakdown,
    totalInvoiceAmount: fromPaise(taxablePaise + sum('taxPaise')),
  };
};

/**
 * How money paid together with a new purchase bill is applied. The purchase screen, its confirmation
 * and the server all use this one rule, so they always show and save the same figures.
 *  - An advance the supplier already holds (negative balance) is used for this bill first.
 *  - Money paid now settles older dues first, then this bill.
 *  - Nothing more than what is owed (older dues + this bill after the advance) may be paid with the bill;
 *    an advance to the supplier is recorded as a separate supplier payment.
 *
 * @param {{ totalInvoiceAmount: number, supplierBalance: number, paidAmount: number }} input
 *   supplierBalance: what the shop owed the supplier before this bill (negative = advance held by the supplier)
 */
export const allocatePurchasePayment = ({ totalInvoiceAmount = 0, supplierBalance = 0, paidAmount = 0 } = {}) => {
  const bill = Math.max(0, toPaise(totalInvoiceAmount));
  const balance = toPaise(supplierBalance);
  const paid = toPaise(paidAmount);
  const advanceUsed = balance < 0 ? Math.min(-balance, bill) : 0;
  const previousDue = balance > 0 ? balance : 0;
  const payableNow = bill - advanceUsed;
  const maxPayable = previousDue + payableNow;
  const usable = Math.max(0, paid);
  const towardBill = Math.min(payableNow, Math.max(0, usable - previousDue));
  return {
    totalInvoiceAmount: fromPaise(bill),
    advanceUsed: fromPaise(advanceUsed),
    previousDue: fromPaise(previousDue),
    payableNow: fromPaise(payableNow),
    maxPayable: fromPaise(maxPayable),
    paidAmount: fromPaise(paid),
    toEarlierDues: fromPaise(Math.min(usable, previousDue)),
    towardBill: fromPaise(towardBill),
    billDue: fromPaise(payableNow - towardBill),
    finalBalance: fromPaise(balance + bill - paid),
    isNegative: paid < 0,
    isOverpaid: paid > maxPayable,
  };
};
