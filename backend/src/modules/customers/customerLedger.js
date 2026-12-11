import { toPaise, fromPaise } from '../../utils/money.js';
import { calculateInvoicePaymentStatus } from '../../utils/pricingUtils.js';

const time = (value) => new Date(value || 0).getTime();

/**
 * Settles a customer's account. Pure function: same input, same result.
 *
 *  - Money paid against a bill settles that bill ("paid").
 *  - Money not tied to a bill (advance, general payment, opening-balance payment, payments of
 *    cancelled bills, an opening advance, or more than a bill needed) settles the oldest open dues
 *    first ("advance adjusted"), the opening due before any bill.
 *  - What is left over is the customer's advance; what stays open is the outstanding balance.
 *
 * Returned goods (credit notes) lower the bill they belong to; a cash refund pays out advance.
 * For every bill: total − returned = paid + advanceAdjusted + due.
 */
export const settleCustomerAccount = ({ customer, invoices = [], payments = [], creditNotes = [] }) => {
  const byId = new Map();
  const byNumber = new Map();
  for (const inv of invoices) {
    byId.set(String(inv._id), inv);
    const number = (inv.invoiceNumber || '').trim();
    if (number && !byNumber.has(number)) byNumber.set(number, inv);
  }

  const direct = new Map();
  const paymentRecords = new Map();
  let poolPaise = 0;
  const unlinkedPayments = [];
  for (const p of payments) {
    const amountPaise = toPaise(p.amount);
    if (amountPaise <= 0) continue;
    let inv = null;
    if (p.paymentType !== 'ADVANCE') {
      inv = (p.invoiceId && byId.get(String(p.invoiceId)))
        || (p.invoiceNumber && byNumber.get(p.invoiceNumber.trim()))
        || (p.refNo?.startsWith('PAY-BILL-') && byNumber.get(p.refNo.replace('PAY-BILL-', '').trim()))
        || null;
    }
    if (inv) {
      const key = String(inv._id);
      direct.set(key, (direct.get(key) || 0) + amountPaise);
      paymentRecords.set(key, [...(paymentRecords.get(key) || []), p]);
    } else {
      poolPaise += amountPaise;
      unlinkedPayments.push(p);
    }
  }

  const refundedPaise = creditNotes.reduce((s, cn) => s + toPaise(cn.refundAmount || 0), 0);
  const openingPaise = toPaise(customer?.openingBalance || 0);
  const openingIsAdvance = customer?.openingBalanceType === 'ADVANCE';
  if (openingIsAdvance) poolPaise += openingPaise;

  const dues = [];
  if (!openingIsAdvance && openingPaise > 0) {
    dues.push({ key: 'OPENING', date: customer.openingBalanceDate || customer.createdAt, totalPaise: openingPaise, paidPaise: 0 });
  }
  let legacyPaidPaise = 0;
  for (const inv of invoices) {
    const key = String(inv._id);
    const totalPaise = toPaise(inv.totalAmount) - toPaise(inv.returnedAmount || 0);
    let paidPaise;
    // Bills whose payments are recorded separately take their paid amount only from those payments
    if (direct.has(key) || inv.paymentsTracked) {
      paidPaise = direct.get(key) || 0;
    } else {
      // Bills from before payments were recorded separately keep their stored paid amount
      paidPaise = Math.min(totalPaise, toPaise(inv.paidAmount || 0));
      legacyPaidPaise += paidPaise;
    }
    const receivedPaise = paidPaise;
    if (paidPaise > totalPaise) {
      poolPaise += paidPaise - totalPaise;
      paidPaise = totalPaise;
    }
    dues.push({ key, inv, date: inv.date || inv.createdAt, totalPaise, paidPaise, receivedPaise });
  }
  // Money refunded for returns has left the shop
  poolPaise = Math.max(0, poolPaise - refundedPaise);
  dues.sort((a, b) => (a.key === 'OPENING' ? -1 : b.key === 'OPENING' ? 1 : time(a.date) - time(b.date)));

  const invoiceResults = new Map();
  let outstandingPaise = 0;
  let opening = null;
  for (const due of dues) {
    const openPaise = due.totalPaise - due.paidPaise;
    const adjustedPaise = Math.min(openPaise, poolPaise);
    poolPaise -= adjustedPaise;
    const duePaise = openPaise - adjustedPaise;
    outstandingPaise += duePaise;
    if (due.key === 'OPENING') {
      opening = { amount: fromPaise(due.totalPaise), adjusted: fromPaise(adjustedPaise), due: fromPaise(duePaise) };
      continue;
    }
    const total = fromPaise(due.totalPaise);
    const paid = fromPaise(due.paidPaise);
    const advanceAdjusted = fromPaise(adjustedPaise);
    const dueAmount = fromPaise(duePaise);
    invoiceResults.set(due.key, {
      total,
      paid,
      advanceAdjusted,
      dueAmount,
      returnedAmount: Number(due.inv.returnedAmount) || 0,
      // All money received for this bill, even beyond what it now needs after returns
      received: fromPaise(due.receivedPaise),
      paymentsTracked: direct.has(due.key) || Boolean(due.inv.paymentsTracked),
      status: calculateInvoicePaymentStatus(total, paid + advanceAdjusted, dueAmount, due.inv.status),
      dueStatus: duePaise <= 0 ? 'No Due' : 'Due In 30 Days',
      paymentRecords: paymentRecords.get(due.key) || [],
    });
  }

  const invoicesPaise = invoices.reduce((sum, inv) => sum + toPaise(inv.totalAmount) - toPaise(inv.returnedAmount || 0), 0);
  const paymentsPaise = payments.reduce((sum, p) => sum + Math.max(0, toPaise(p.amount)), 0);
  return {
    invoiceResults,
    unlinkedPayments,
    opening,
    totalPurchases: fromPaise(invoicesPaise + (openingIsAdvance ? 0 : openingPaise)),
    totalPaid: fromPaise(paymentsPaise + legacyPaidPaise - refundedPaise + (openingIsAdvance ? openingPaise : 0)),
    totalInvoicePaid: fromPaise([...invoiceResults.values()].reduce((s, r) => s + toPaise(r.paid + r.advanceAdjusted), 0)),
    totalInvoiceDue: fromPaise([...invoiceResults.values()].reduce((s, r) => s + toPaise(r.dueAmount), 0)),
    outstandingBalance: fromPaise(outstandingPaise),
    advanceBalance: fromPaise(poolPaise),
  };
};

/** Credit limit of a customer: 0 means no credit at all; missing means the default of ₹50,000. */
export const creditLimitOf = (customer) => {
  const limit = customer?.creditLimit;
  return limit === undefined || limit === null || limit === '' || !Number.isFinite(Number(limit)) ? 50000 : Math.max(0, Number(limit));
};
