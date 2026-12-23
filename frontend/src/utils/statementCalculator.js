import { toPaise, fromPaise, formatAmount } from './money.js';

function parseTxDate(tx) {
  if (!tx) return new Date();
  const raw = tx.rawDate || tx.createdAt || tx.date || tx.updatedAt;
  if (!raw) return new Date();

  if (raw instanceof Date && !isNaN(raw.getTime())) {
    return raw;
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    // If it's a full ISO timestamp with time (e.g. 2026-09-09T23:03:00.000Z), parse directly
    if (trimmed.includes('T')) {
      const d = new Date(trimmed);
      if (!isNaN(d.getTime())) return d;
    }

    // Otherwise, parse date parts (DD/MM/YYYY or YYYY-MM-DD)
    const parts = trimmed.split(/[-/ ]/);
    if (parts.length === 3) {
      const p1 = parseInt(parts[0], 10);
      const p2 = parseInt(parts[1], 10) - 1;
      const p3 = parseInt(parts[2], 10);
      const year = p3 > 1000 ? p3 : p1;
      const month = p3 > 1000 ? p2 : parseInt(parts[1], 10) - 1;
      const day = p3 > 1000 ? p1 : parseInt(parts[2], 10);
      const customD = new Date(year, month, day);

      if (tx.time && typeof tx.time === 'string') {
        const timeMatch = tx.time.trim().match(/(\d+):(\d+)(?::(\d+))?\s*(AM|PM)?/i);
        if (timeMatch) {
          let hours = parseInt(timeMatch[1], 10);
          const minutes = parseInt(timeMatch[2], 10) || 0;
          const seconds = parseInt(timeMatch[3], 10) || 0;
          const ampm = timeMatch[4] ? timeMatch[4].toUpperCase() : null;
          if (ampm === 'PM' && hours < 12) hours += 12;
          if (ampm === 'AM' && hours === 12) hours = 0;
          customD.setHours(hours, minutes, seconds, 0);
        }
      }
      if (!isNaN(customD.getTime())) return customD;
    }

    const fallback = new Date(trimmed);
    if (!isNaN(fallback.getTime())) return fallback;
  }

  return new Date();
}

function getTxTimestamp(tx) {
  const d = tx.rawDateObj || parseTxDate(tx);
  return d instanceof Date && !isNaN(d.getTime()) ? d.getTime() : 0;
}

/**
 * Ledger rows come from the backend customer ledger (getCustomerById). Each row has a type:
 * 'Opening Balance', 'Invoice', 'Credit Note', 'Payment', 'Advance' or 'Refund', and debit/credit
 * amounts. Debit adds to what the customer owes; credit reduces it (or becomes an advance).
 */
export const LEDGER_ROW_LABELS = Object.freeze({
  OPENING_DUE: 'Opening Due',
  OPENING_ADVANCE: 'Opening Advance',
  INVOICE: 'Purchase',
  CREDIT_NOTE: 'Return',
  REFUND: 'Refund',
  ADVANCE: 'Advance',
  PAYMENT: 'Payment',
});

const TYPE_ORDER = { OPENING_DUE: 0, OPENING_ADVANCE: 0, INVOICE: 1, CREDIT_NOTE: 2, PAYMENT: 3, ADVANCE: 3, REFUND: 4 };

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const has = (v) => v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v));

export function isOpeningRow(tx) {
  return Boolean(tx) && (tx.type === 'Opening Balance' || tx.type === 'OPENING_BALANCE' || (tx.refNo === 'OPENING' && tx.type !== 'Invoice'));
}

/** What a ledger row is: OPENING_DUE, OPENING_ADVANCE, INVOICE, CREDIT_NOTE, REFUND, ADVANCE or PAYMENT. */
export function ledgerRowKind(tx) {
  if (!tx) return 'PAYMENT';
  if (isOpeningRow(tx)) {
    if (tx.openingType === 'ADVANCE') return 'OPENING_ADVANCE';
    if (tx.openingType === 'DUE') return 'OPENING_DUE';
    return num(tx.credit) > 0 && !(num(tx.debit) > 0) ? 'OPENING_ADVANCE' : 'OPENING_DUE';
  }
  if (tx.type === 'Invoice') return 'INVOICE';
  if (tx.type === 'Credit Note') return 'CREDIT_NOTE';
  if (tx.type === 'Refund') return 'REFUND';
  if (tx.type === 'Advance') return 'ADVANCE';
  return 'PAYMENT';
}

/** The row's debit and credit in whole paise. */
export function ledgerRowDebitCreditPaise(tx) {
  const kind = ledgerRowKind(tx);
  if (kind === 'INVOICE') {
    const amount = has(tx.amount) ? tx.amount : has(tx.totalAmount) ? tx.totalAmount : tx.debit;
    const paid = has(tx.paid) ? tx.paid : has(tx.paidAmount) ? tx.paidAmount : tx.credit;
    return { kind, debitPaise: toPaise(num(amount)), creditPaise: toPaise(num(paid)) };
  }
  if (kind === 'OPENING_DUE' || kind === 'OPENING_ADVANCE') {
    const amount = num(has(tx.amount) ? tx.amount : (num(tx.debit) || num(tx.credit)));
    return kind === 'OPENING_DUE'
      ? { kind, debitPaise: toPaise(amount), creditPaise: 0 }
      : { kind, debitPaise: 0, creditPaise: toPaise(amount) };
  }
  if (kind === 'CREDIT_NOTE') {
    return { kind, debitPaise: 0, creditPaise: toPaise(num(has(tx.credit) ? tx.credit : tx.amount)) };
  }
  if (kind === 'REFUND') {
    return { kind, debitPaise: toPaise(num(has(tx.debit) ? tx.debit : tx.amount)), creditPaise: 0 };
  }
  // Payments and advances: the credit the ledger gives; older rows carry only paid or amount
  const credit = has(tx.credit) && (num(tx.credit) > 0 || !has(tx.paid)) ? tx.credit : has(tx.paid) ? tx.paid : tx.amount;
  return { kind, debitPaise: toPaise(num(tx.debit)), creditPaise: toPaise(num(credit)) };
}

/** A signed balance as the customer reads it: "₹1,200 Due", "₹300 Advance" or "₹0". */
export function formatLedgerBalance(value) {
  const paise = toPaise(num(value));
  if (paise > 0) return `₹${formatAmount(fromPaise(paise))} Due`;
  if (paise < 0) return `₹${formatAmount(fromPaise(-paise))} Advance`;
  return '₹0';
}

function compareRowsAsc(a, b) {
  const openA = TYPE_ORDER[a.kind] === 0;
  const openB = TYPE_ORDER[b.kind] === 0;
  if (openA !== openB) return openA ? -1 : 1;
  const timeA = getTxTimestamp(a);
  const timeB = getTxTimestamp(b);
  if (timeA !== timeB) return timeA - timeB;
  const orderDiff = (TYPE_ORDER[a.kind] ?? 3) - (TYPE_ORDER[b.kind] ?? 3);
  if (orderDiff !== 0) return orderDiff;
  const idA = String(a.id || a._id || a.refNo || '');
  const idB = String(b.id || b._id || b.refNo || '');
  return idA.localeCompare(idB);
}

/** Ledger rows oldest first, with the opening line on top: the order used for print and PDF. */
export function toChronologicalRows(rows = []) {
  return (Array.isArray(rows) ? rows.filter(Boolean) : [])
    .map((r, index) => ({ r, index, kind: r.kind || ledgerRowKind(r) }))
    .sort((a, b) => compareRowsAsc({ ...a.r, kind: a.kind }, { ...b.r, kind: b.kind }) || a.index - b.index)
    .map((x) => x.r);
}

/**
 * Centralized customer statement calculator for Monthly, Custom and Full statements.
 *
 * The opening balance is always the first line of the account. It is never a purchase or a payment:
 * - Full statement: the opening line is listed first.
 * - Monthly / Custom: everything before the period (the opening line included, when it is earlier)
 *   becomes the brought-forward balance.
 * Every row adds its debit and subtracts its credit, in whole paise, so returns, refunds and an
 * opening advance all count. Positive balances are Due; negative balances are Advance.
 *
 * Returns the rows newest first (transactions / monthlyTransactions) for the screen and oldest first
 * (chronologicalTransactions) for print and PDF.
 */
export function calculateCustomerStatement({
  transactions = [],
  statementType = 'MONTHLY', // 'MONTHLY' | 'CUSTOM' | 'FULL'
  selectedMonth = '', // 'YYYY-MM'
  fromDate = '', // 'YYYY-MM-DD'
  toDate = '', // 'YYYY-MM-DD'
}) {
  const rawList = Array.isArray(transactions) ? transactions.filter(Boolean) : [];

  // Identify all existing invoice numbers to safely filter out duplicate standalone payment rows for the same invoice
  const invoiceNumbers = new Set(
    rawList
      .filter((tx) => tx.type === 'Invoice')
      .map((tx) => String(tx.refNo || tx.invoiceNumber || '').trim())
      .filter(Boolean)
  );

  const cleanList = rawList.filter((tx) => {
    if (tx.type === 'Payment' || tx.paymentType === 'INVOICE_PAYMENT') {
      if (tx.refNo?.startsWith('PAY-BILL-')) {
        const invNum = tx.refNo.replace('PAY-BILL-', '').trim();
        if (invoiceNumbers.has(invNum)) return false;
      }
      if (tx.invoiceNumber && invoiceNumbers.has(String(tx.invoiceNumber).trim())) {
        return false;
      }
    }
    return true;
  });

  const rows = cleanList.map((tx) => {
    const { kind, debitPaise, creditPaise } = ledgerRowDebitCreditPaise(tx);
    const isInvoice = kind === 'INVOICE';
    return {
      ...tx,
      kind,
      label: LEDGER_ROW_LABELS[kind],
      rawDateObj: parseTxDate(tx),
      debitPaise,
      creditPaise,
      debit: fromPaise(debitPaise),
      credit: fromPaise(creditPaise),
      amount: isInvoice ? fromPaise(debitPaise) : (has(tx.amount) ? num(tx.amount) : fromPaise(debitPaise || creditPaise)),
      paid: isInvoice ? fromPaise(creditPaise) : fromPaise(creditPaise),
    };
  });

  // The opening line comes before everything else, even a row dated earlier than the opening date
  const others = rows.filter((r) => TYPE_ORDER[r.kind] !== 0);
  const earliestOther = others.reduce((min, r) => Math.min(min, getTxTimestamp(r)), Infinity);
  rows.forEach((r) => {
    if (TYPE_ORDER[r.kind] === 0) {
      const own = getTxTimestamp(r);
      const effective = Math.min(own || Infinity, earliestOther) - 1;
      if (Number.isFinite(effective)) r.effectiveDateObj = new Date(effective);
    }
  });
  const timeOf = (r) => (r.effectiveDateObj ? r.effectiveDateObj.getTime() : getTxTimestamp(r));

  let start = -Infinity;
  let end = Infinity;
  let periodLabel = 'Full Historical Ledger';
  let monthLabel = 'Full Ledger Statement';
  if (statementType === 'CUSTOM') {
    start = fromDate ? new Date(`${fromDate}T00:00:00`).getTime() : -Infinity;
    end = toDate ? new Date(`${toDate}T23:59:59.999`).getTime() : Date.now();
    const fromLabel = fromDate ? new Date(fromDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : 'Beginning';
    const toLabel = toDate ? new Date(toDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : 'Today';
    periodLabel = `${fromLabel} to ${toLabel}`;
    monthLabel = periodLabel;
  } else if (statementType !== 'FULL') {
    const now = new Date();
    const mStr = selectedMonth || `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const [yrStr, moStr] = mStr.split('-');
    const year = parseInt(yrStr, 10) || now.getFullYear();
    const monthIdx = (parseInt(moStr, 10) || (now.getMonth() + 1)) - 1;
    const startOfMonth = new Date(year, monthIdx, 1, 0, 0, 0, 0);
    start = startOfMonth.getTime();
    end = new Date(year, monthIdx + 1, 0, 23, 59, 59, 999).getTime();
    monthLabel = startOfMonth.toLocaleDateString('en-IN', { month: 'long', year: 'numeric' });
    periodLabel = monthLabel;
  }

  let broughtForwardPaise = 0;
  const periodRows = [];
  rows.forEach((r) => {
    const t = timeOf(r);
    if (t < start) broughtForwardPaise += r.debitPaise - r.creditPaise;
    else if (t <= end) periodRows.push(r);
  });
  periodRows.sort(compareRowsAsc);

  let openingInPeriodPaise = 0;
  let purchasesPaise = 0;
  let paymentsPaise = 0;
  let returnsPaise = 0;
  let refundsPaise = 0;
  let runningPaise = broughtForwardPaise;
  let openingEntry = null;
  const chronological = periodRows.map((r) => {
    runningPaise += r.debitPaise - r.creditPaise;
    if (r.kind === 'OPENING_DUE' || r.kind === 'OPENING_ADVANCE') {
      openingInPeriodPaise += r.debitPaise - r.creditPaise;
    } else if (r.kind === 'INVOICE') {
      purchasesPaise += r.debitPaise;
      paymentsPaise += r.creditPaise;
    } else if (r.kind === 'CREDIT_NOTE') {
      returnsPaise += r.creditPaise;
    } else if (r.kind === 'REFUND') {
      refundsPaise += r.debitPaise;
    } else {
      paymentsPaise += r.creditPaise;
      purchasesPaise += r.debitPaise;
    }
    const { debitPaise: _d, creditPaise: _c, ...row } = r;
    const balance = fromPaise(runningPaise);
    const entry = { ...row, balance, runningBalance: balance, formattedBalance: formatLedgerBalance(balance) };
    if (TYPE_ORDER[r.kind] === 0) openingEntry = entry;
    return entry;
  });

  const openingPaise = broughtForwardPaise + openingInPeriodPaise;
  const closingPaise = runningPaise;
  const displayList = [...chronological].reverse();

  return {
    statementType: statementType === 'FULL' || statementType === 'CUSTOM' ? statementType : 'MONTHLY',
    periodLabel,
    monthLabel,
    // Balance carried in from before the period: the starting balance of the period's table
    broughtForward: fromPaise(broughtForwardPaise),
    // Opening balance of the statement: brought forward plus the opening line when it falls in the period
    openingBalance: fromPaise(openingPaise),
    openingDue: fromPaise(Math.max(0, openingPaise)),
    openingAdvance: fromPaise(Math.max(0, -openingPaise)),
    openingEntry,
    newPurchases: fromPaise(purchasesPaise),
    payments: fromPaise(paymentsPaise),
    returns: fromPaise(returnsPaise),
    refunds: fromPaise(refundsPaise),
    closingBalance: fromPaise(closingPaise),
    closingDue: fromPaise(Math.max(0, closingPaise)),
    closingAdvance: fromPaise(Math.max(0, -closingPaise)),
    monthlyTransactions: displayList,
    transactions: displayList,
    chronologicalTransactions: chronological,
  };
}

/**
 * Formats the standard WhatsApp statement message with a UPI payment link and shop details.
 * The opening (brought-forward) balance and any advance are shown on their own lines; they are
 * never counted as purchases or payments.
 */
export function buildWhatsAppStatementMessage({
  monthLabel = '',
  invoiceNumber = '',
  newPurchases = 0,
  totalPurchases = 0,
  payments = 0,
  due = 0,
  openingBalance = 0,
  returns = 0,
  refunds = 0,
  advance = 0,
  shopSettings = {},
  isFromBillDrawer = false,
}) {
  const shopName = (shopSettings.shopName || shopSettings.name || 'Agri Store').trim();
  const upiId = (shopSettings.upiId || shopSettings.upi || '').trim();
  const monthUpper = (monthLabel || new Date().toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })).toUpperCase();

  const fmt = (v) => `₹${formatAmount(num(v))}`;
  const opening = toPaise(num(openingBalance));
  const duePaise = Math.max(0, toPaise(num(due)));
  const advancePaise = Math.max(0, toPaise(num(advance)));

  let msg = `CUSTOMER ACCOUNT STATEMENT – ${monthUpper}\n\n`;

  if (isFromBillDrawer && invoiceNumber) {
    msg += `Bill No: ${invoiceNumber} (${fmt(newPurchases)})\n`;
  }

  if (opening > 0) msg += `Opening Due: ${fmt(fromPaise(opening))}\n`;
  else if (opening < 0) msg += `Opening Advance: ${fmt(fromPaise(-opening))}\n`;

  if (isFromBillDrawer && newPurchases > 0 && totalPurchases > newPurchases) {
    msg += `New Purchases: ${fmt(newPurchases)}\n`;
    const priorMonthPurchases = Math.max(0, totalPurchases - newPurchases);
    msg += `${monthUpper} Month Purchases: ${fmt(priorMonthPurchases)}\n`;
    msg += `Total Purchases: ${fmt(totalPurchases)}\n`;
  } else {
    msg += `Total Purchases: ${fmt(totalPurchases)}\n`;
  }

  msg += `Payments: ${fmt(payments)}\n`;
  if (num(returns) > 0) msg += `Returns: ${fmt(returns)}\n`;
  if (num(refunds) > 0) msg += `Refunds: ${fmt(refunds)}\n`;
  if (advancePaise > 0 && duePaise === 0) {
    msg += `Advance: ${fmt(fromPaise(advancePaise))}\n\n`;
  } else {
    msg += `Due: ${fmt(fromPaise(duePaise))}\n\n`;
  }

  if (upiId && duePaise > 0) {
    const encodedShop = encodeURIComponent(shopName);
    msg += `Pay Now:\nupi://pay?pa=${upiId}&pn=${encodedShop}&am=${fromPaise(duePaise)}&cu=INR\n\n`;
  }

  const shopWhatsapp = (shopSettings.whatsappNumber || shopSettings.mobile || '').trim();
  if (shopWhatsapp) {
    msg += `Thank you,\n${shopName}\nPhone: ${shopWhatsapp}`;
  } else {
    msg += `Thank you,\n${shopName}`;
  }

  return msg;
}

/**
 * Shared Formatter for Customer Ledger Address (Web + PDF).
 * Constructs address stopping at District. Intentionally excludes State and PIN Code.
 */
export function formatCustomerLedgerAddress(customer = {}) {
  const rawAddr = (customer?.address || '').trim();
  const village = (customer?.village || customer?.area || '').trim();
  const mandal = (customer?.mandal || '').trim();
  const district = (customer?.district || '').trim();

  const parts = [];
  if (rawAddr) parts.push(rawAddr);
  if (village && !rawAddr.toLowerCase().includes(village.toLowerCase())) parts.push(village);
  if (mandal && !rawAddr.toLowerCase().includes(mandal.toLowerCase())) parts.push(mandal);
  if (district && !rawAddr.toLowerCase().includes(district.toLowerCase())) parts.push(district);

  return parts.length > 0 ? parts.join(', ') : 'N/A';
}

/**
 * Shared Formatter for Invoice Customer Address (Print, PDF, and Preview).
 * Accepts an invoice or customer object.
 * Checks snapshot customerAddress first, then falls back to customer object/subdocument.
 * Returns formatted address string, or fallback (default 'N/A').
 */
export function formatInvoiceCustomerAddress(invoiceOrCustomer = {}, fallback = 'N/A') {
  if (!invoiceOrCustomer) return fallback;
  if (typeof invoiceOrCustomer === 'string') {
    const trimmed = invoiceOrCustomer.trim();
    return trimmed && trimmed !== 'N/A' && trimmed !== '-' ? trimmed : fallback;
  }

  // 1. Check direct customerAddress snapshot (from invoice document)
  if (
    invoiceOrCustomer.customerAddress &&
    typeof invoiceOrCustomer.customerAddress === 'string' &&
    invoiceOrCustomer.customerAddress.trim() &&
    invoiceOrCustomer.customerAddress.trim() !== 'N/A' &&
    invoiceOrCustomer.customerAddress.trim() !== '-'
  ) {
    return invoiceOrCustomer.customerAddress.trim();
  }

  // 2. Resolve customer target object
  const cust = invoiceOrCustomer.customer || invoiceOrCustomer.customerId || invoiceOrCustomer;
  const rawAddr = (typeof cust === 'object' ? (cust.address || cust.customerAddress || '') : '').trim();
  const village = (typeof cust === 'object' ? (cust.village || cust.customerVillage || cust.area || '') : (invoiceOrCustomer.customerVillage || '')).trim();
  const mandal = (typeof cust === 'object' ? (cust.mandal || '') : '').trim();
  const district = (typeof cust === 'object' ? (cust.district || '') : '').trim();

  const parts = [];
  if (rawAddr && rawAddr !== 'N/A' && rawAddr !== '-') parts.push(rawAddr);
  if (village && village !== 'N/A' && village !== '-' && !rawAddr.toLowerCase().includes(village.toLowerCase())) {
    if (!parts.some((p) => p.toLowerCase() === village.toLowerCase())) {
      parts.push(village);
    }
  }
  if (mandal && mandal !== 'N/A' && mandal !== '-' && !rawAddr.toLowerCase().includes(mandal.toLowerCase())) {
    if (!parts.some((p) => p.toLowerCase() === mandal.toLowerCase())) {
      parts.push(mandal);
    }
  }
  if (district && district !== 'N/A' && district !== '-' && !rawAddr.toLowerCase().includes(district.toLowerCase())) {
    if (!parts.some((p) => p.toLowerCase() === district.toLowerCase())) {
      parts.push(district);
    }
  }

  return parts.length > 0 ? parts.join(', ') : fallback;
}
