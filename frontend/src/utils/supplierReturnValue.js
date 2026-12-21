import { toPaise, fromPaise, sharePaise } from './money.js';

/**
 * Value of goods sent back to a supplier, exact to the paisa. The server and the return screen
 * use this same file (backend/src/utils and frontend/src/utils), so both always agree.
 *
 * A purchase line is valued at what the shop really owes for it: the amount after the supplier's
 * discount (before GST) plus the GST on the line. A return gets its share of both by quantity.
 * The return that completes the line takes exactly what is left, so returning every unit
 * reverses the whole line, GST included, without a stray paisa.
 */

/** What a purchase line cost, in paise: { quantity, netPaise, taxPaise }. */
export const purchaseLineBasis = (line = {}) => {
  const quantity = Number(line.quantity) || 0;
  const taxable = Number(line.taxableAmount) || Number(line.lineTotal) || 0;
  const netPaise = taxable > 0 ? toPaise(taxable) : Math.round(quantity * toPaise(Number(line.purchaseRate) || 0));
  return { quantity, netPaise, taxPaise: Math.max(0, toPaise(Number(line.taxAmount) || 0)) };
};

/** What earlier returns of the line already took back: { quantity, netPaise, taxPaise }. */
export const sumReturns = (returns = []) => returns.reduce((sum, r) => {
  const taxPaise = Math.max(0, toPaise(Number(r.taxAmount) || 0));
  return {
    quantity: sum.quantity + (Number(r.quantity) || 0),
    netPaise: sum.netPaise + Math.max(0, toPaise(Number(r.returnValue) || 0) - taxPaise),
    taxPaise: sum.taxPaise + taxPaise,
  };
}, { quantity: 0, netPaise: 0, taxPaise: 0 });

/**
 * Value of returning `quantity` units of a line, after `returned` (from sumReturns).
 * Returns rupees: { netAmount, taxAmount, returnValue, unitCost } (unitCost: before GST, for display and stock).
 */
export const supplierReturnValue = (basis, returned, quantity) => {
  const qty = Math.max(0, Number(quantity) || 0);
  const done = returned || { quantity: 0, netPaise: 0, taxPaise: 0 };
  const unitCost = basis.quantity > 0 ? fromPaise(Math.round(basis.netPaise / basis.quantity)) : 0;
  if (!(basis.quantity > 0) || qty <= 0) return { netAmount: 0, taxAmount: 0, returnValue: 0, unitCost };
  const completesLine = done.quantity + qty >= basis.quantity - 1e-9;
  const part = (totalPaise, donePaise) => (completesLine
    ? Math.max(0, totalPaise - donePaise)
    : sharePaise(totalPaise, Math.round(qty * 1000), Math.round(basis.quantity * 1000)));
  const netPaise = part(basis.netPaise, done.netPaise);
  const taxPaise = part(basis.taxPaise, done.taxPaise);
  return { netAmount: fromPaise(netPaise), taxAmount: fromPaise(taxPaise), returnValue: fromPaise(netPaise + taxPaise), unitCost };
};
