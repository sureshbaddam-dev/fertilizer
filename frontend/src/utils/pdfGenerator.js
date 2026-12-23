import { getItemUnitPrice, formatItemDiscount, normalizeMoney, formatCurrency } from './pricing.js';
import { formatCustomerLedgerAddress, formatInvoiceCustomerAddress, ledgerRowKind, toChronologicalRows } from './statementCalculator.js';
import { formatAmount, toPaise, fromPaise } from './money.js';
import { buildFullShopAddress } from './invoicePrintHelper.js';
import { VEDIXA_LOGO_BASE64 } from './vedixaLogoBase64.js';
import { buildGstInvoiceModel, isGstInvoice } from './gstInvoiceDocument.js';
import { createGstInvoicePdf } from './gstInvoicePdf.js';

export { buildFullShopAddress };

async function getJsPdf() {
  const jspdf = await import('jspdf');
  const autoTableModule = await import('jspdf-autotable');
  // The browser bundle exports jsPDF as the default; Node (used by tests) exports it by name
  const jsPDF = jspdf.jsPDF || jspdf.default?.jsPDF || jspdf.default;
  const autoTable = autoTableModule.default || autoTableModule;
  return { jsPDF, autoTable };
}

function printPdfDoc(doc) {
  const blobUrl = doc.output('bloburl');

  let iframe = document.getElementById('vedixa-pdf-print-iframe');
  if (!iframe) {
    iframe = document.createElement('iframe');
    iframe.id = 'vedixa-pdf-print-iframe';
    iframe.style.position = 'fixed';
    iframe.style.right = '0';
    iframe.style.bottom = '0';
    iframe.style.width = '0px';
    iframe.style.height = '0px';
    iframe.style.border = 'none';
    document.body.appendChild(iframe);
  }

  return new Promise((resolve) => {
    iframe.src = blobUrl;
    iframe.onload = () => {
      try {
        iframe.contentWindow.focus();
        iframe.contentWindow.print();
        resolve(true);
      } catch (err) {
        console.error('Print iframe error:', err);
        resolve(false);
      }
    };
  });
}

/**
 * Standardized PDF Top Header Generator across all PDF documents:
 * - Top-Left: Logged-in Shop Details (Shop Logo if available, Shop Name in bold green #047857, Address, Phone, GSTIN, Email)
 * - Top-Right: Official VEDIXA Branding ([VEDIXA LOGO] + VEDIXA text underneath)
 * - Green Divider Line at Y=28mm
 */
export function drawPdfDocumentHeader(doc, shopSettings = {}) {
  const shopName = (shopSettings.shopName || shopSettings.name || 'Agri Solutions Store').trim();
  const address = (shopSettings.address || '').trim();
  const mobile = (shopSettings.mobile || shopSettings.phone || '').trim();
  const gstin = (shopSettings.gstNumber || shopSettings.gstin || '').trim();
  const email = (shopSettings.email || '').trim();
  const customShopLogo = shopSettings.logoUrl || shopSettings.shopLogo || '';

  const pdfWidth = doc.internal.pageSize.getWidth() || 210;

  // 1. TOP-LEFT: SHOP LOGO & DETAILS
  let textLeftX = 8;
  if (customShopLogo) {
    try {
      doc.addImage(customShopLogo, 8, 7, 20, 15);
      textLeftX = 31;
    } catch (e) {
      console.warn('Could not render custom shop logo:', e);
      textLeftX = 8;
    }
  }

  // Logged-in Shop Name (Bold Green #047857)
  doc.setFontSize(14);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(4, 120, 87);
  doc.text(shopName, textLeftX, 13);

  // Shop Address & Contact Info
  doc.setFontSize(8);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(71, 85, 105);

  let currentY = 17;
  if (address) {
    const addressLines = doc.splitTextToSize(address, 110);
    doc.text(addressLines.slice(0, 2), textLeftX, currentY);
    currentY += addressLines.slice(0, 2).length * 3.5;
  }

  const contactParts = [];
  if (mobile) contactParts.push(`Ph: ${mobile}`);
  if (gstin) contactParts.push(`GSTIN: ${gstin}`);
  if (email) contactParts.push(`Email: ${email}`);

  if (contactParts.length > 0) {
    doc.text(contactParts.join(' | '), textLeftX, currentY);
  }

  // 2. TOP-RIGHT: VEDIXA BRANDING SYSTEM ([VEDIXA LOGO] + VEDIXA text directly underneath)
  const vedixaLogoWidth = 14;
  const vedixaLogoHeight = 14;
  const vedixaRightX = pdfWidth - 8;
  const vedixaLogoX = vedixaRightX - vedixaLogoWidth;
  const vedixaLogoY = 6;

  try {
    doc.addImage(VEDIXA_LOGO_BASE64, 'PNG', vedixaLogoX, vedixaLogoY, vedixaLogoWidth, vedixaLogoHeight);
  } catch (err) {
    console.warn('Could not render VEDIXA logo in PDF:', err);
  }

  // "VEDIXA" Text centered directly under logo
  doc.setFontSize(8);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(4, 120, 87);
  doc.text('VEDIXA', vedixaLogoX + (vedixaLogoWidth / 2), vedixaLogoY + vedixaLogoHeight + 3.5, { align: 'center' });

  // 3. GREEN DIVIDER LINE
  doc.setDrawColor(4, 120, 87);
  doc.setLineWidth(0.8);
  doc.line(8, 28, pdfWidth - 8, 28);
}

/** A PDF balance: "1,200 Due", "300 Advance" or "0" (the PDF font has no rupee sign). */
export function formatPdfBalance(value) {
  const paise = toPaise(Number(value) || 0);
  if (paise > 0) return `${formatAmount(fromPaise(paise))} Due`;
  if (paise < 0) return `${formatAmount(fromPaise(-paise))} Advance`;
  return '0';
}

const pdfAmountOrDash = (val) => {
  const n = Number(val || 0);
  return n > 0 ? formatAmount(n) : '—';
};

const pdfRowDate = (tx) => tx.dateFormatted || tx.date || (tx.createdAt ? new Date(tx.createdAt).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '-');

/** What a ledger row says in the PARTICULARS column: opening balances, returns and refunds are named as such. */
function pdfRowParticulars(tx, { detailedPayments = true } = {}) {
  const kind = tx.kind || ledgerRowKind(tx);
  const lines = [];
  const notes = String(tx.notes || '').trim();
  if (kind === 'INVOICE') {
    const rawInv = String(tx.invoiceNumber || tx.docNo || tx.refNo || '').replace(/^Bill\s*#?\s*/i, '').trim();
    const items = Array.isArray(tx.items) ? tx.items : [];
    const count = items.length;
    lines.push(count === 1
      ? (rawInv ? `Purchase - 1 Item, ${rawInv}` : 'Purchase - 1 Item')
      : (rawInv ? `Purchase - ${count || 1} Items, ${rawInv}` : `Purchase - ${count || 1} Items`));
    items.forEach((it) => {
      const name = String(it.productName || it.name || 'Item').trim();
      const qty = Number(it.quantity || it.qty || 1);
      const price = Number(it.unitPrice || it.price || (qty > 0 ? (it.total || 0) / qty : 0));
      lines.push(`${name}       ${qty}       ${price > 0 ? formatAmount(price) : '0'}`);
    });
  } else if (kind === 'OPENING_DUE' || kind === 'OPENING_ADVANCE') {
    lines.push(`${kind === 'OPENING_DUE' ? 'Opening Due' : 'Opening Advance'} (balance brought forward)`);
    if (notes) lines.push(`Note: ${notes}`);
  } else if (kind === 'CREDIT_NOTE') {
    lines.push(`Return${tx.refNo ? ` ${tx.refNo}` : ''}${tx.invoiceNumber ? ` (Bill ${tx.invoiceNumber})` : ''}`);
  } else if (kind === 'REFUND') {
    lines.push(`Refund paid to customer${tx.refNo ? ` ${tx.refNo}` : ''} • Mode: ${tx.paymentMode || tx.mode || 'Cash'}`);
  } else if (!detailedPayments) {
    lines.push(kind === 'ADVANCE' ? 'Advance' : 'Payment');
  } else {
    const pType = tx.paymentType || 'Payment';
    const pMode = tx.paymentMode || tx.mode || 'Cash';
    if (pType === 'INVOICE_PAYMENT') {
      const invRef = tx.invoiceNumber || tx.refNo || '';
      lines.push(`Invoice Payment ${invRef ? `(${invRef}) ` : ''}• Mode: ${pMode}`);
    } else if (pType === 'ADVANCE' || kind === 'ADVANCE') {
      lines.push(`Advance Deposit • Mode: ${pMode}`);
    } else {
      lines.push(`Payment • Mode: ${pMode}`);
    }
    if (notes && !lines[0].includes(notes)) lines.push(`Note: ${notes}`);
  }
  return lines.join('\n');
}

/**
 * Statement table rows, oldest first. Monthly and custom statements start with the balance brought
 * forward; every row shows its debit, credit and the running balance as Due or Advance.
 */
export function buildStatementPdfRows(transactions = [], { broughtForward = null, emptyText = 'No ledger transactions found', closingBalance = 0, detailedPayments = true } = {}) {
  const rows = [];
  if (broughtForward !== null) {
    rows.push(['', 'Balance brought forward', '—', '—', formatPdfBalance(broughtForward)]);
  }
  const list = toChronologicalRows(transactions);
  if (list.length === 0) {
    rows.push(['-', emptyText, '—', '—', formatPdfBalance(closingBalance)]);
    return rows;
  }
  list.forEach((tx) => {
    rows.push([
      pdfRowDate(tx),
      pdfRowParticulars(tx, { detailedPayments }),
      pdfAmountOrDash(tx.debit),
      pdfAmountOrDash(tx.credit),
      formatPdfBalance(tx.runningBalance ?? tx.balance ?? 0),
    ]);
  });
  return rows;
}

/**
 */
export async function buildLedgerPdfDoc(custArg, shopSettingsArg = {}, txsArg = [], totalsArg = {}, periodStrArg = 'Last 30 Days') {
  const { jsPDF, autoTable } = await getJsPdf();
  const doc = new jsPDF();

  // Normalize argument positions defensively
  let customer = custArg || {};
  let shopSettings = shopSettingsArg || {};
  let filteredTransactions = txsArg || [];
  let totals = totalsArg || {};
  let periodStr = periodStrArg || 'Last 30 Days';

  if (Array.isArray(custArg)) {
    filteredTransactions = custArg;
    customer = shopSettingsArg && typeof shopSettingsArg === 'object' && !Array.isArray(shopSettingsArg) ? shopSettingsArg : {};
    shopSettings = txsArg && typeof txsArg === 'object' && !Array.isArray(txsArg) ? txsArg : {};
  }

  const shopName = (shopSettings?.shopName || shopSettings?.name || 'Agri Solutions Store').trim();
  const custName = customer?.name || customer?.customerName || 'Valued Customer';
  const custMobile = customer?.mobile || customer?.phone || 'N/A';
  const custGstin = customer?.gstin || customer?.gstNumber || '';

  const custAddress = formatCustomerLedgerAddress(customer);

  const todayFormatted = new Date().toLocaleDateString('en-IN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });

  // 1. SHOP & VEDIXA BRANDING HEADER
  drawPdfDocumentHeader(doc, shopSettings);

  // 2. DOCUMENT TITLE & CUSTOMER DETAILS
  doc.setFontSize(12);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text('CUSTOMER LEDGER STATEMENT', 8, 35);

  doc.setFontSize(9);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(30, 41, 59);
  doc.text(`Customer Name  : ${custName}`, 8, 42);

  doc.setFont('helvetica', 'normal');
  doc.setTextColor(71, 85, 105);
  doc.text(`Customer Phone : ${custMobile}`, 8, 47);
  doc.text(`Customer Address: ${custAddress}`, 8, 52);
  doc.text(`Statement Period: ${periodStr || 'All Time'} | Generated: ${todayFormatted}${custGstin ? ` | GSTIN: ${custGstin}` : ''}`, 8, 57);

  // 3. ACCOUNT SUMMARY BOX: figures of the statement shown (the opening balance on its own line)
  const statement = totals || {};
  const hasStatement = statement.closingBalance !== undefined;
  const openingVal = Number(statement.openingBalance || 0);
  const purchasesVal = Number(hasStatement ? statement.newPurchases : (statement.totalPurchases ?? customer?.totalPurchases ?? 0)) || 0;
  const paymentsVal = Number(hasStatement ? statement.payments : (statement.totalPaid ?? customer?.totalPaid ?? 0)) || 0;
  const returnsVal = Number(statement.returns || 0);
  const refundsVal = Number(statement.refunds || 0);
  const closingVal = hasStatement
    ? Number(statement.closingBalance) || 0
    : (Number(statement.outstanding ?? customer?.outstandingBalance ?? 0) || 0) - (Number(customer?.advanceBalance ?? 0) || 0);

  doc.setFillColor(248, 250, 248);
  doc.roundedRect(8, 62, 194, 24, 2, 2, 'F');
  doc.setDrawColor(203, 213, 225);
  doc.roundedRect(8, 62, 194, 24, 2, 2, 'S');

  doc.setFontSize(8.5);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(4, 120, 87);
  doc.text('ACCOUNT SUMMARY', 12, 68);

  const summaryItem = (label, value, x, y, color = [15, 23, 42]) => {
    doc.setFontSize(8);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(71, 85, 105);
    doc.text(label, x, y);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(...color);
    doc.text(value, x + doc.getTextWidth(label) + 2, y);
  };
  summaryItem('Opening Balance:', formatPdfBalance(openingVal), 12, 75);
  summaryItem('Purchases:', formatCurrency(purchasesVal), 78, 75);
  summaryItem('Payments:', formatCurrency(paymentsVal), 140, 75, [4, 120, 87]);
  summaryItem('Returns:', formatCurrency(returnsVal), 12, 81);
  summaryItem('Refunds:', formatCurrency(refundsVal), 78, 81);
  summaryItem(
    closingVal < 0 ? 'Closing Advance:' : 'Closing Due:',
    formatCurrency(Math.abs(closingVal)),
    140,
    81,
    closingVal > 0 ? [220, 38, 38] : closingVal < 0 ? [4, 120, 87] : [71, 85, 105]
  );

  // 4. LEDGER TRANSACTIONS TABLE (5 COLUMNS: DATE | PARTICULARS | DEBIT | CREDIT | BALANCE), oldest first
  const isPeriodStatement = statement.statementType === 'CUSTOM' || statement.statementType === 'MONTHLY';
  const tableData = buildStatementPdfRows(Array.isArray(filteredTransactions) ? filteredTransactions : [], {
    broughtForward: isPeriodStatement ? Number(statement.broughtForward || 0) : null,
    closingBalance: closingVal,
  });

  autoTable(doc, {
    startY: 92,
    margin: { left: 8, right: 8, top: 10, bottom: 14 },
    head: [['DATE', 'PARTICULARS', 'DEBIT', 'CREDIT', 'BALANCE']],
    body: tableData,
    theme: 'striped',
    showHead: 'everyPage',
    tableLineWidth: 0,
    headStyles: {
      fillColor: [4, 120, 87],
      textColor: 255,
      fontSize: 9,
      fontStyle: 'bold',
      cellPadding: 3.5,
      halign: 'center',
      valign: 'middle',
    },
    alternateRowStyles: {
      fillColor: [248, 250, 248],
    },
    bodyStyles: {
      fontSize: 8.5,
      cellPadding: 3.5,
      textColor: [30, 41, 59],
      valign: 'middle',
      halign: 'left',
      overflow: 'linebreak',
    },
    columnStyles: {
      0: { cellWidth: 28, halign: 'center' },
      1: { cellWidth: 86, halign: 'left', fontStyle: 'bold' },
      2: { cellWidth: 24, halign: 'center', fontStyle: 'bold' },
      3: { cellWidth: 24, halign: 'center', fontStyle: 'bold' },
      4: { cellWidth: 32, halign: 'center', fontStyle: 'bold' },
    },
    didDrawPage: (data) => {
      const pageCount = doc.internal.getNumberOfPages();
      doc.setFontSize(8);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(120, 120, 120);
      doc.text(
        `Computer Generated Ledger Statement • No Signature Required • Generated by ${shopName}`,
        8,
        287
      );
      doc.text(`Page ${data.pageNumber} of ${pageCount}`, 180, 287);
    },
  });

  return doc;
}

/**
 * Downloads the Customer Ledger PDF immediately without tab redirect or page navigation.
 */
export async function generateLedgerPdf(customer, shopSettings, filteredTransactions, totals, periodStr) {
  const doc = await buildLedgerPdfDoc(customer, shopSettings, filteredTransactions, totals, periodStr);
  const custName = customer?.name || 'Customer';
  const custNameClean = custName.replace(/[^a-zA-Z0-9]/g, '_');
  const todayStr = new Date().toISOString().split('T')[0];
  const filename = `Ledger_${custNameClean}_${todayStr}.pdf`;
  doc.save(filename);
  return filename;
}

/**
 * Triggers native browser print dialog for the vector PDF in-page via a hidden iframe (No page redirect or new tab).
 */
export async function printLedgerPdf(customer, shopSettings, filteredTransactions, totals, periodStr) {
  const doc = await buildLedgerPdfDoc(customer, shopSettings, filteredTransactions, totals, periodStr);
  return printPdfDoc(doc);
}

/**
 * Single Unified Vector jsPDF Generator for Customer Monthly Account Statement.
 * Includes Opening Balance, New Purchases, Payments, and Closing Due (highlighted in RED).
 */
export async function buildMonthlyStatementPdfDoc(customerArg = {}, shopSettingsArg = {}, monthlyDataArg = {}) {
  const { jsPDF, autoTable } = await getJsPdf();
  const doc = new jsPDF();

  const customer = customerArg || {};
  const shopSettings = shopSettingsArg || {};
  const monthlyData = monthlyDataArg || {};

  const shopName = (shopSettings.shopName || shopSettings.name || 'Agri Solutions Store').trim();

  const custName = customer?.name || customer?.customerName || 'Valued Customer';
  const custMobile = customer?.mobile || customer?.phone || 'N/A';
  const custAddress = formatCustomerLedgerAddress(customer);

  const monthLabel = (monthlyData.monthLabel || new Date().toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })).toUpperCase();

  const openBal = Number(monthlyData.openingBalance || 0);
  const newPurchases = Number(monthlyData.newPurchases || 0);
  const payments = Number(monthlyData.payments || 0);
  const returnsTotal = Number(monthlyData.returns || 0);
  const refundsTotal = Number(monthlyData.refunds || 0);
  const closingBalance = Number(monthlyData.closingBalance ?? monthlyData.closingDue ?? (openBal + newPurchases - payments - returnsTotal + refundsTotal));

  // 1. SHOP & VEDIXA BRANDING HEADER
  drawPdfDocumentHeader(doc, shopSettings);

  // 2. DOCUMENT TITLE & CUSTOMER DETAILS
  doc.setFontSize(12);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text('CUSTOMER ACCOUNT STATEMENT', 8, 35);

  doc.setFontSize(9);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(30, 41, 59);
  doc.text(`Customer Name  : ${custName}`, 8, 42);

  doc.setFont('helvetica', 'normal');
  doc.setTextColor(71, 85, 105);
  doc.text(`Customer Phone : ${custMobile}`, 8, 47);
  doc.text(`Customer Address: ${custAddress}`, 8, 52);
  doc.text(`Statement Month: ${monthLabel}`, 8, 57);

  // 3. SUMMARY BOX: opening balance, purchases, payments, returns/refunds and the closing Due or Advance
  const summaryRows = [
    ['OPENING BALANCE:', formatPdfBalance(openBal), [15, 23, 42]],
    ['PURCHASES:', formatCurrency(newPurchases), [15, 23, 42]],
    ['PAYMENTS:', formatCurrency(payments), [4, 120, 87]],
  ];
  if (returnsTotal > 0) summaryRows.push(['RETURNS:', formatCurrency(returnsTotal), [4, 120, 87]]);
  if (refundsTotal > 0) summaryRows.push(['REFUNDS:', formatCurrency(refundsTotal), [15, 23, 42]]);
  const boxHeight = 8 + summaryRows.length * 5.5 + 7;
  doc.setFillColor(248, 250, 248);
  doc.roundedRect(108, 32, 94, boxHeight, 2, 2, 'F');
  doc.setDrawColor(203, 213, 225);
  doc.roundedRect(108, 32, 94, boxHeight, 2, 2, 'S');

  doc.setFontSize(8.5);
  doc.setFont('helvetica', 'bold');
  let summaryY = 38;
  summaryRows.forEach(([label, value, color]) => {
    doc.setTextColor(71, 85, 105);
    doc.text(label, 112, summaryY);
    doc.setTextColor(...color);
    doc.text(value, 198, summaryY, { align: 'right' });
    summaryY += 5.5;
  });

  // Closing balance: Due in red, Advance in green
  summaryY += 1.5;
  doc.setFontSize(9.5);
  doc.setFont('helvetica', 'bold');
  if (closingBalance > 0) doc.setTextColor(220, 38, 38);
  else if (closingBalance < 0) doc.setTextColor(4, 120, 87);
  else doc.setTextColor(71, 85, 105);
  doc.text(closingBalance < 0 ? 'ADVANCE:' : 'DUE / OUTSTANDING:', 112, summaryY);
  doc.text(formatCurrency(Math.abs(closingBalance)), 198, summaryY, { align: 'right' });

  // 4. MONTHLY TRANSACTIONS TABLE (5 COLUMNS: DATE | PARTICULARS | DEBIT | CREDIT | BALANCE), oldest first
  const txList = monthlyData.chronologicalTransactions || monthlyData.monthlyTransactions || monthlyData.transactions || [];
  const tableRows = buildStatementPdfRows(txList, {
    broughtForward: monthlyData.statementType === 'FULL' ? null : Number(monthlyData.broughtForward ?? monthlyData.openingBalance ?? 0),
    emptyText: 'No transactions in this month',
    closingBalance,
    detailedPayments: false,
  });

  autoTable(doc, {
    startY: Math.max(66, 32 + boxHeight + 6),
    margin: { left: 8, right: 8, top: 10, bottom: 14 },
    head: [['DATE', 'PARTICULARS', 'DEBIT', 'CREDIT', 'BALANCE']],
    body: tableRows,
    theme: 'striped',
    showHead: 'everyPage',
    tableLineWidth: 0,
    headStyles: {
      fillColor: [4, 120, 87],
      textColor: 255,
      fontSize: 9,
      fontStyle: 'bold',
      cellPadding: 3.5,
      halign: 'center',
      valign: 'middle',
    },
    alternateRowStyles: {
      fillColor: [248, 250, 248],
    },
    bodyStyles: {
      fontSize: 8.5,
      cellPadding: 3.5,
      textColor: [30, 41, 59],
      valign: 'middle',
      halign: 'left',
      overflow: 'linebreak',
    },
    columnStyles: {
      0: { cellWidth: 28, halign: 'center' },
      1: { cellWidth: 86, halign: 'left', fontStyle: 'bold' },
      2: { cellWidth: 24, halign: 'center', fontStyle: 'bold' },
      3: { cellWidth: 24, halign: 'center', fontStyle: 'bold' },
      4: { cellWidth: 32, halign: 'center', fontStyle: 'bold' },
    },
    didDrawPage: (data) => {
      const pageCount = doc.internal.getNumberOfPages();
      doc.setFontSize(8);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(120, 120, 120);
      doc.text(
        `Computer Generated Monthly Statement • Generated by ${shopName}`,
        8,
        287
      );
      doc.text(`Page ${data.pageNumber} of ${pageCount}`, 180, 287);
    },
  });

  return doc;
}

/**
 * Downloads Monthly Customer Account Statement PDF.
 */
export async function generateMonthlyStatementPdf(customer, shopSettings, monthlyData) {
  const doc = await buildMonthlyStatementPdfDoc(customer, shopSettings, monthlyData);
  const custName = (customer?.name || 'Customer').replace(/[^a-zA-Z0-9]/g, '_');
  const monthStr = (monthlyData?.monthLabel || 'Statement').replace(/[^a-zA-Z0-9]/g, '_');
  const filename = `Statement_${custName}_${monthStr}.pdf`;
  doc.save(filename);
  return filename;
}

/**
 * Prints Monthly Customer Account Statement PDF via hidden iframe.
 */
export async function printMonthlyStatementPdf(customer, shopSettings, monthlyData) {
  const doc = await buildMonthlyStatementPdfDoc(customer, shopSettings, monthlyData);
  return printPdfDoc(doc);
}

/**
 * Single Unified Vector jsPDF Generator for Sales Retail Invoice.
 * Programmatically constructs a clean A4 retail invoice document.
 */
export async function buildInvoicePdfDoc(invoice = {}, shopSettings = {}) {
  // A bill that charged GST gets the GST tax invoice layout (same figures as the printed one)
  if (isGstInvoice(invoice)) {
    const { jsPDF, autoTable } = await getJsPdf();
    return createGstInvoicePdf(buildGstInvoiceModel(invoice, shopSettings), { JsPDF: jsPDF, autoTable });
  }
  const { jsPDF, autoTable } = await getJsPdf();
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const invoiceNo = invoice.invoiceNumber || invoice.refNo || invoice.id || invoice._id || 'INV-2026-1001';
  const rawDate = invoice.date || invoice.createdAt || new Date();
  const invoiceDate = typeof rawDate === 'string' && rawDate.includes('T')
    ? new Date(rawDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
    : String(rawDate);

  const custName = invoice.customerName || invoice.customer?.name || 'Walk-in Customer';
  const custMobile = invoice.customerMobile || invoice.customer?.mobile || invoice.customer?.phone || 'N/A';
  const custAddress = formatInvoiceCustomerAddress(invoice, 'N/A');

  // 1. TOP HEADER: SHOP & VEDIXA BRANDING
  drawPdfDocumentHeader(doc, shopSettings);

  // 2. INVOICE & CUSTOMER DETAILS
  doc.setFontSize(12);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text('TAX INVOICE', 8, 35);

  doc.setFontSize(9);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(30, 41, 59);
  doc.text(`Customer Name  : ${custName}`, 8, 42);

  doc.setFont('helvetica', 'normal');
  doc.setTextColor(71, 85, 105);
  doc.text(`Customer Phone : ${custMobile}`, 8, 47);
  doc.text(`Customer Address: ${custAddress || 'N/A'}`, 8, 52);
  doc.text(`Invoice Date    : ${invoiceDate}`, 8, 57);

  // Right Box: Invoice Meta (Aligned at X = 120mm)
  const payMode = invoice.paymentMethod || invoice.paymentMode || 'Cash';
  const statusStr = (invoice.status || 'PAID').toUpperCase();

  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text('Invoice No  :', 120, 42);
  doc.setTextColor(4, 120, 87);
  doc.text(String(invoiceNo), 145, 42);

  doc.setFont('helvetica', 'normal');
  doc.setTextColor(71, 85, 105);
  doc.text(`Payment Mode: ${payMode}`, 120, 47);

  doc.setFont('helvetica', 'bold');
  if (statusStr === 'PAID') {
    doc.setTextColor(4, 120, 87);
  } else if (statusStr === 'DUE' || statusStr === 'UNPAID') {
    doc.setTextColor(220, 38, 38);
  } else {
    doc.setTextColor(217, 119, 6);
  }
  doc.text(`Status      : ${statusStr}`, 120, 52);

  // 3. ITEMS TABLE (Printable width: 194mm, Margins 8mm left / 8mm right, Borderless, Alternating Colors, All Centered)
  const items = Array.isArray(invoice.items) ? invoice.items : [];
  const rawSubtotal = items.reduce((sum, it) => sum + (Number(it.quantity || it.qty || 1) * getItemUnitPrice(it)), 0);
  const totalBillDiscount = Number(invoice.discountAmount || invoice.discount || 0);

  const tableRows = items.map((it, idx) => {
    const pName = it.productName || it.name || 'Agri Product';
    const qty = Number(it.quantity || it.qty || 1);
    const unit = it.unit || it.unitName || 'Bag';
    const rate = getItemUnitPrice(it);
    const itemGross = qty * rate;

    const disc = Number(it.discountAmount !== undefined && it.discountAmount !== null ? it.discountAmount : (it.discount || 0));
    let total;
    if (it.lineTotal !== undefined && it.lineTotal !== null) {
      total = Number(it.lineTotal);
    } else if (it.totalAmount !== undefined && it.totalAmount !== null) {
      total = Number(it.totalAmount);
    } else if (it.taxableAmount !== undefined && it.taxableAmount !== null) {
      total = Number(it.taxableAmount) + Number(it.gstAmount || it.taxAmount || 0);
    } else {
      let fallbackDisc = disc;
      if (fallbackDisc <= 0 && totalBillDiscount > 0 && rawSubtotal > 0) {
        fallbackDisc = Math.round((itemGross / rawSubtotal) * totalBillDiscount * 100) / 100;
      }
      total = Math.max(0, itemGross - fallbackDisc);
    }

    const discountDisplay = formatItemDiscount(it, disc);

    return [
      idx + 1,
      pName,
      `${qty} ${unit}`,
      formatCurrency(rate),
      discountDisplay,
      formatCurrency(total),
    ];
  });

  autoTable(doc, {
    startY: 62,
    margin: { left: 8, right: 8, top: 8, bottom: 8 },
    head: [['#', 'PRODUCT DESCRIPTION', 'QTY / UNIT', 'RATE', 'DISCOUNT', 'TOTAL AMOUNT']],
    body: tableRows,
    theme: 'striped',
    showHead: 'everyPage',
    tableLineWidth: 0,
    headStyles: {
      fillColor: [4, 120, 87],
      textColor: 255,
      fontSize: 8.5,
      fontStyle: 'bold',
      cellPadding: 2.8,
      halign: 'center',
      valign: 'middle',
    },
    alternateRowStyles: {
      fillColor: [248, 250, 248],
    },
    bodyStyles: {
      fontSize: 8,
      cellPadding: 2.5,
      textColor: [30, 41, 59],
      valign: 'middle',
      halign: 'center',
      overflow: 'linebreak',
    },
    columnStyles: {
      0: { cellWidth: 10, halign: 'center' },
      1: { cellWidth: 68, halign: 'center', fontStyle: 'bold' },
      2: { cellWidth: 24, halign: 'center' },
      3: { cellWidth: 28, halign: 'center', fontStyle: 'bold' },
      4: { cellWidth: 26, halign: 'center' },
      5: { cellWidth: 38, halign: 'center', fontStyle: 'bold' },
    },
  });

  // 4. STATEMENT SUMMARY CARD (Positioned dynamically below lastAutoTable.finalY + 5, X=110mm, width=92mm, right edge=202mm)
  const finalY = (doc.lastAutoTable ? doc.lastAutoTable.finalY : 110) + 5;

  const subtotal = Number(invoice.subtotal || rawSubtotal || invoice.subTotal || invoice.totalAmount || 0);
  const productDiscount = Number(invoice.productDiscountAmount || 0);
  const billDiscount = Number(invoice.billDiscountAmount || 0);
  const discountVal = Number(invoice.discountAmount || (productDiscount + billDiscount) || invoice.discount || 0);
  const taxableVal = Number(
    invoice.taxableAmount !== undefined
      ? invoice.taxableAmount
      : Math.max(0, normalizeMoney(subtotal - discountVal))
  );
  const taxAmount = Number(invoice.taxAmount || 0);
  const grandTotal = Number(invoice.grandTotal || invoice.totalAmount || invoice.total || (taxableVal + taxAmount));
  const paidAmount = Number(invoice.paidAmount !== undefined ? invoice.paidAmount : (invoice.paid || (statusStr === 'PAID' ? grandTotal : 0)));
  const dueAmount = Number(invoice.dueAmount !== undefined ? invoice.dueAmount : (invoice.due || Math.max(0, grandTotal - paidAmount)));

  const hasCgstSgst = Number(invoice.cgstAmount) > 0 || Number(invoice.sgstAmount) > 0;
  const hasIgst = Number(invoice.igstAmount) > 0;
  const hasRoundOff = Number(invoice.roundOff || 0) !== 0;
  const summaryRows =
    5 +
    (productDiscount > 0 ? 1 : (discountVal > 0 && billDiscount <= 0 ? 1 : 0)) +
    (billDiscount > 0 ? 1 : 0) +
    (taxAmount > 0 ? 1 : 0) +
    (hasCgstSgst ? 2 : 0) +
    (hasIgst ? 1 : 0) +
    (hasRoundOff ? 1 : 0);
  const summaryHeight = 8 + summaryRows * 5;

  doc.setFillColor(248, 250, 248);
  doc.roundedRect(110, finalY, 92, summaryHeight, 2, 2, 'F');
  doc.setDrawColor(203, 213, 225);
  doc.roundedRect(110, finalY, 92, summaryHeight, 2, 2, 'S');

  doc.setFontSize(9);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(4, 120, 87);
  doc.text('STATEMENT SUMMARY', 114, finalY + 5.5);

  doc.setFontSize(8);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(71, 85, 105);

  let currentLineY = finalY + 10.5;
  doc.text('Subtotal:', 114, currentLineY);
  doc.setTextColor(15, 23, 42);
  doc.text(formatCurrency(subtotal), 198, currentLineY, { align: 'right' });

  if (productDiscount > 0) {
    currentLineY += 5;
    doc.setTextColor(71, 85, 105);
    doc.text('Product Discount:', 114, currentLineY);
    doc.setTextColor(220, 38, 38);
    doc.text(`- ${formatCurrency(productDiscount)}`, 198, currentLineY, { align: 'right' });
  } else if (discountVal > 0 && billDiscount <= 0) {
    currentLineY += 5;
    doc.setTextColor(71, 85, 105);
    doc.text('Discount:', 114, currentLineY);
    doc.setTextColor(220, 38, 38);
    doc.text(`- ${formatCurrency(discountVal)}`, 198, currentLineY, { align: 'right' });
  }

  if (billDiscount > 0) {
    currentLineY += 5;
    doc.setTextColor(71, 85, 105);
    doc.text(invoice?.billDiscountSource === 'shop' ? 'Shop Discount:' : 'Bill Discount:', 114, currentLineY);
    doc.setTextColor(220, 38, 38);
    doc.text(`- ${formatCurrency(billDiscount)}`, 198, currentLineY, { align: 'right' });
  }

  currentLineY += 5;
  doc.setTextColor(71, 85, 105);
  doc.text('Taxable Amount:', 114, currentLineY);
  doc.setTextColor(15, 23, 42);
  doc.text(formatCurrency(taxableVal), 198, currentLineY, { align: 'right' });

  if (taxAmount > 0) {
    currentLineY += 5;
    doc.setTextColor(71, 85, 105);
    const gstRateDisplay = invoice.gstCalculation?.gstRateLabel || (invoice.gstRate ? `${invoice.gstRate}%` : '');
    doc.text(gstRateDisplay ? `GST / Tax (${gstRateDisplay}):` : 'GST / Tax:', 114, currentLineY);
    doc.setTextColor(15, 23, 42);
    doc.text(`+ ${formatCurrency(taxAmount)}`, 198, currentLineY, { align: 'right' });
  }

  const summaryLine = (label, value) => {
    currentLineY += 5;
    doc.setTextColor(71, 85, 105);
    doc.text(label, 114, currentLineY);
    doc.setTextColor(15, 23, 42);
    doc.text(value, 198, currentLineY, { align: 'right' });
  };
  if (Number(invoice.cgstAmount) > 0 || Number(invoice.sgstAmount) > 0) {
    summaryLine('   CGST:', formatCurrency(invoice.cgstAmount));
    summaryLine('   SGST:', formatCurrency(invoice.sgstAmount));
  }
  if (Number(invoice.igstAmount) > 0) summaryLine('   IGST:', formatCurrency(invoice.igstAmount));
  if (Number(invoice.roundOff)) {
    summaryLine('Round Off:', `${Number(invoice.roundOff) > 0 ? '+' : '-'} ${formatCurrency(Math.abs(Number(invoice.roundOff)))}`);
  }

  currentLineY += 5;
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text('Grand Total:', 114, currentLineY);
  doc.text(formatCurrency(grandTotal), 198, currentLineY, { align: 'right' });

  currentLineY += 5;
  doc.setTextColor(4, 120, 87);
  doc.text('Paid Amount:', 114, currentLineY);
  doc.text(formatCurrency(paidAmount), 198, currentLineY, { align: 'right' });

  currentLineY += 5;
  if (dueAmount > 0) {
    doc.setTextColor(220, 38, 38);
    doc.text('Due Amount:', 114, currentLineY);
    doc.text(formatCurrency(dueAmount), 198, currentLineY, { align: 'right' });
  } else {
    doc.setTextColor(4, 120, 87);
    doc.text('Due Amount:', 114, currentLineY);
    doc.text(formatCurrency(0), 198, currentLineY, { align: 'right' });
  }

  // 5. FOOTER & THANK YOU MESSAGE (Constrained to fit safely on single A4 page)
  const footerY = Math.min(280, Math.max(currentLineY + 10, 268));
  doc.setFontSize(9.5);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(4, 120, 87);
  doc.text('Thank You For Your Business! Visit Again.', 105, footerY, { align: 'center' });

  doc.setFontSize(7.5);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(148, 163, 184);
  doc.text(
    'This is a Computer Generated Tax Invoice • Powered by VEDIXA ERP',
    105,
    footerY + 4.5,
    { align: 'center' }
  );

  return doc;
}

/**
 * Generates and downloads a Sales Invoice PDF document directly from data.
 */
export async function generateInvoicePdf(invoice, shopSettings) {
  const doc = await buildInvoicePdfDoc(invoice, shopSettings);
  const invNo = invoice?.invoiceNumber || invoice?.refNo || 'INV-1001';
  const cleanInvNo = String(invNo).replace(/[^a-zA-Z0-9]/g, '_');
  const filename = `Invoice_${cleanInvNo}.pdf`;
  doc.save(filename);
  return filename;
}

/**
 * Triggers native browser print dialog for the vector Invoice PDF in-page via a hidden iframe.
 */
export async function printInvoicePdf(invoice, shopSettings) {
  const doc = await buildInvoicePdfDoc(invoice, shopSettings);
  return printPdfDoc(doc);
}

/**
 * Generates and downloads a Payment Receipt PDF document.
 */
export async function generatePaymentReceiptPdf(payment, customer, shopSettings) {
  const { jsPDF } = await getJsPdf();
  const doc = new jsPDF();

  const shopName = shopSettings.shopName || shopSettings.businessName || shopSettings.name || 'Agri Store';
  const address = shopSettings.address || '';
  const mobile = shopSettings.mobile || shopSettings.phone || '';

  doc.setFontSize(14);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(4, 120, 87);
  doc.text(shopName, 14, 14);

  doc.setFontSize(8);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(80, 80, 80);
  doc.text(address, 14, 19);
  doc.text(`Phone: ${mobile}`, 14, 23);

  doc.setLineWidth(0.5);
  doc.setDrawColor(4, 120, 87);
  doc.line(14, 26, 196, 26);

  doc.setFontSize(12);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(0, 0, 0);
  doc.text('PAYMENT RECEIPT', 14, 33);

  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  doc.text(`Receipt No : ${payment.refNo || 'PAY-1001'}`, 14, 39);
  doc.text(`Date       : ${payment.date || new Date().toLocaleDateString('en-IN')}`, 14, 44);
  doc.text(`Customer   : ${customer?.name || 'Customer'}`, 14, 49);
  doc.text(`Mode       : ${payment.paymentMode || 'Cash'}`, 14, 54);
  doc.text(`Amount     : Rs. ${Number(payment.credit || payment.amount || 0).toLocaleString('en-IN')}`, 14, 59);

  doc.save(`PaymentReceipt_${payment.refNo || '1001'}.pdf`);
}

/**
 * Single Unified Vector jsPDF Generator for Invoice History Report Statement.
 * Programmatically constructs a clean A4 vector document directly from DB/API data.
 */
export async function buildInvoiceHistoryPdfDoc(invoices = [], summary = {}, shopSettings = {}, appliedFilters = {}) {
  const { jsPDF, autoTable } = await getJsPdf();
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const todayFormatted = new Date().toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });

  // 1. SHOP & VEDIXA BRANDING HEADER
  drawPdfDocumentHeader(doc, shopSettings);

  // 2. REPORT TITLE & METADATA
  doc.setFontSize(13);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text('INVOICE HISTORY REPORT', 12, 40);

  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(71, 85, 105);
  doc.text(`Generated On: ${todayFormatted}`, 12, 46);

  let filterStr = 'Status: All Invoices';
  if (appliedFilters.dateFrom || appliedFilters.dateTo) {
    filterStr += ` | Date: ${appliedFilters.dateFrom || 'Start'} to ${appliedFilters.dateTo || 'Today'}`;
  }
  doc.text(filterStr, 12, 51);

  // 3. INVOICES TABLE (Printable width: 186mm = 10 + 32 + 36 + 50 + 24 + 34)
  const tableRows = (invoices || []).map((inv, idx) => {
    const invNo = inv.invoiceNumber || inv.refNo || `INV-${idx + 1001}`;
    const rawDate = inv.date || inv.createdAt || '';
    const dateStr = typeof rawDate === 'string' && rawDate.includes('T')
      ? new Date(rawDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
      : String(rawDate);

    const custName = inv.customerName || inv.customer?.name || 'Walk-in Customer';
    const custMobile = inv.customerMobile || inv.customer?.mobile || '';

    const payMode = inv.paymentMethod || inv.paymentMode || 'Cash';
    const statusStr = (inv.status || 'PAID').toUpperCase();

    const grandTotal = Number(inv.totalAmount || inv.grandTotal || 0);

    const itemsSummary = Array.isArray(inv.items) && inv.items.length > 0
      ? inv.items.map(it => `${it.productName || it.name || 'Agri Item'} (${it.quantity || 1} ${it.unit || 'Bag'})`).join(', ')
      : 'Agri Products';

    return [
      idx + 1,
      `${invNo}\n${dateStr}`,
      custMobile ? `${custName}\nPh: ${custMobile}` : custName,
      itemsSummary,
      `${payMode}\n[${statusStr}]`,
      `₹ ${Math.round(grandTotal).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`,
    ];
  });

  autoTable(doc, {
    startY: 56,
    margin: { left: 12, right: 12, top: 10, bottom: 20 },
    head: [['#', 'Invoice No & Date', 'Customer Details', 'Items Purchased', 'Mode & Status', 'Total Amount (₹)']],
    body: tableRows,
    theme: 'grid',
    headStyles: {
      fillColor: [4, 120, 87],
      textColor: 255,
      fontSize: 9,
      fontStyle: 'bold',
      cellPadding: 3.5,
      halign: 'left',
      valign: 'middle',
    },
    bodyStyles: {
      fontSize: 8.5,
      cellPadding: 3.5,
      textColor: [30, 41, 59],
      overflow: 'linebreak',
      valign: 'top',
    },
    columnStyles: {
      0: { cellWidth: 10, halign: 'center' },
      1: { cellWidth: 32, fontStyle: 'bold', halign: 'left' },
      2: { cellWidth: 36, halign: 'left' },
      3: { cellWidth: 50, halign: 'left' },
      4: { cellWidth: 24, halign: 'center' },
      5: { cellWidth: 34, halign: 'right', fontStyle: 'bold' },
    },
    tableLineWidth: 0.15,
    tableLineColor: [203, 213, 225],
  });

  // 4. SUMMARY TOTALS SECTION
  const finalY = (doc.lastAutoTable ? doc.lastAutoTable.finalY : 120) + 8;

  const totalBillsCount = summary.totalBills || invoices.length;
  const totAmount = Number(summary.totalAmount || 0);
  const totPaid = Number(summary.totalPaid || 0);
  const totDue = Number(summary.totalDue || 0);

  // Summary Card Box (X=114, width=84mm -> Ends at 198mm)
  doc.setFillColor(248, 250, 248);
  doc.roundedRect(114, finalY, 84, 40, 2, 2, 'F');
  doc.setDrawColor(203, 213, 225);
  doc.roundedRect(114, finalY, 84, 40, 2, 2, 'S');

  doc.setFontSize(9.5);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(4, 120, 87);
  doc.text('STATEMENT SUMMARY', 118, finalY + 7);

  doc.setFontSize(9);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(71, 85, 105);

  doc.text('Total Invoices:', 118, finalY + 14);
  doc.text(`${totalBillsCount}`, 194, finalY + 14, { align: 'right' });

  doc.text('Subtotal:', 118, finalY + 20);
  doc.text(`₹ ${Math.round(totAmount).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`, 194, finalY + 20, { align: 'right' });

  doc.text('Total Paid:', 118, finalY + 26);
  doc.setTextColor(4, 120, 87);
  doc.text(`₹ ${Math.round(totPaid).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`, 194, finalY + 26, { align: 'right' });

  doc.setFont('helvetica', 'bold');
  doc.setTextColor(220, 38, 38);
  doc.text('Total Due Amount:', 118, finalY + 33);
  doc.text(`₹ ${Math.round(totDue).toLocaleString('en-IN', { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`, 194, finalY + 33, { align: 'right' });

  // 5. FOOTER
  const footerY = Math.max(finalY + 48, 275);
  doc.setFontSize(10);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(4, 120, 87);
  doc.text('Thank You For Your Business!', 105, footerY, { align: 'center' });

  doc.setFontSize(8);
  doc.setFont('helvetica', 'normal');
  doc.setTextColor(148, 163, 184);
  doc.text(
    'Computer Generated Invoice History Statement • Generated by VEDIXA ERP',
    105,
    footerY + 5,
    { align: 'center' }
  );

  return doc;
}

/**
 * Opens the Invoice History PDF Statement in a new browser tab for preview.
 */
export async function previewInvoiceHistoryPdf(invoices, summary, shopSettings, appliedFilters) {
  try {
    const doc = await buildInvoiceHistoryPdfDoc(invoices, summary, shopSettings, appliedFilters);
    const blob = doc.output('blob');
    const blobUrl = URL.createObjectURL(blob);
    window.open(blobUrl, '_blank');
    return blob;
  } catch (err) {
    console.error('Failed to preview Invoice History PDF:', err);
    throw err;
  }
}

/**
 * Downloads the Invoice History PDF Statement directly.
 */
export async function generateInvoiceHistoryPdf(invoices, summary, shopSettings, appliedFilters) {
  const doc = await buildInvoiceHistoryPdfDoc(invoices, summary, shopSettings, appliedFilters);
  const todayStr = new Date().toISOString().split('T')[0];
  const filename = `Invoice_History_Report_${todayStr}.pdf`;
  doc.save(filename);
  return filename;
}

/**
 * Single Unified Vector jsPDF Generator for General Customers Directory.
 * Programmatically constructs an A4 portrait report matching the Customer Ledger PDF statement reference.
 */
export async function buildGeneralCustomersPdfDoc(customersList = [], shopSettings = {}, filterInfo = {}) {
  const { jsPDF, autoTable } = await getJsPdf();
  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'mm',
    format: 'a4',
  });

  const shopName = shopSettings.shopName || shopSettings.businessName || shopSettings.name || 'Agri Solutions Store';

  const todayFormatted = new Date().toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });

  // 1. SHOP & VEDIXA BRANDING HEADER
  drawPdfDocumentHeader(doc, shopSettings);

  // 2. DOCUMENT TITLE & CUSTOMER DIRECTORY METADATA (Left side, X=10mm)
  doc.setFontSize(11);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text('GENERAL CUSTOMERS DIRECTORY STATEMENT', 10, 33);

  doc.setFontSize(8);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(30, 41, 59);

  const activeFilterLabel = filterInfo.activeFilterLabel || filterInfo.activeFilter || 'All Customers';
  doc.text(`Report Filter : ${activeFilterLabel}`, 10, 39);

  doc.setFont('helvetica', 'normal');
  doc.setTextColor(71, 85, 105);
  if (filterInfo.searchQuery && filterInfo.searchQuery.trim()) {
    doc.text(`Active Search : "${filterInfo.searchQuery.trim()}"`, 10, 44);
    doc.text(`Generated Date: ${todayFormatted} | Records: ${customersList.length}`, 10, 49);
  } else {
    doc.text(`Generated Date: ${todayFormatted} | Total Records: ${customersList.length}`, 10, 44);
  }

  // 3. COMPUTATIONS FOR ACCOUNT SUMMARY & TABLE ROWS
  let totalCustomersCount = customersList.length;
  let totalBillsCount = 0;
  let totalPurchaseVal = 0;
  let totalPaidVal = 0;
  let totalOutstandingVal = 0;

  const tableRows = (customersList || []).map((cust, idx) => {
    const dueVal = Math.max(0, Number(cust.outstandingBalance || 0));
    const totalPurchases = Number(cust.totalPurchases || 0);
    const totalPaid = Number(cust.totalPaid || 0);
    const billsCount = Number(cust.totalBillsCount || 1);
    const statusStr = dueVal === 0 ? 'PAID' : 'DUE';

    totalBillsCount += billsCount;
    totalPurchaseVal += totalPurchases;
    totalPaidVal += totalPaid;
    totalOutstandingVal += dueVal;

    const lastDateFormatted = cust.updatedAt || cust.createdAt
      ? new Date(cust.updatedAt || cust.createdAt).toLocaleDateString('en-IN', {
          day: '2-digit',
          month: 'short',
          year: 'numeric',
        })
      : 'N/A';

    return [
      idx + 1,
      cust.name || 'Valued Customer',
      cust.mobile || 'N/A',
      billsCount,
      formatCurrency(totalPurchases),
      formatCurrency(totalPaid),
      formatCurrency(dueVal),
      lastDateFormatted,
      statusStr,
    ];
  });

  // 4. TOP-RIGHT ACCOUNT SUMMARY BOX (A4 Portrait Position: X=110mm, Y=29mm, Width=90mm, Height=27mm, Right edge=200mm)
  doc.setFillColor(248, 250, 248);
  doc.roundedRect(110, 29, 90, 27, 2, 2, 'F');
  doc.setDrawColor(203, 213, 225);
  doc.roundedRect(110, 29, 90, 27, 2, 2, 'S');

  doc.setFontSize(8.5);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(4, 120, 87);
  doc.text('ACCOUNT SUMMARY', 114, 33.5);

  doc.setFontSize(7.5);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(71, 85, 105);

  doc.text('Total Customers:', 114, 38);
  doc.text('Total Bills:', 114, 42);
  doc.text('Total Purchase:', 114, 46);
  doc.text('Total Payments:', 114, 50);
  doc.text('Outstanding Bal:', 114, 54);

  doc.setFont('helvetica', 'bold');
  doc.setTextColor(15, 23, 42);
  doc.text(`${totalCustomersCount}`, 196, 38, { align: 'right' });
  doc.text(`${totalBillsCount}`, 196, 42, { align: 'right' });
  doc.text(formatCurrency(totalPurchaseVal), 196, 46, { align: 'right' });

  doc.setTextColor(4, 120, 87);
  doc.text(formatCurrency(totalPaidVal), 196, 50, { align: 'right' });

  if (totalOutstandingVal > 0) {
    doc.setTextColor(220, 38, 38);
  } else {
    doc.setTextColor(4, 120, 87);
  }
  doc.text(formatCurrency(totalOutstandingVal), 196, 54, { align: 'right' });

  // 5. GENERAL CUSTOMERS DIRECTORY TABLE (9 Columns, startY = 58mm, Printable Width = 190mm)
  const footRow = [
    '',
    'GRAND TOTAL',
    '',
    totalBillsCount,
    formatCurrency(totalPurchaseVal),
    formatCurrency(totalPaidVal),
    formatCurrency(totalOutstandingVal),
    '',
    '',
  ];

  autoTable(doc, {
    startY: 58,
    margin: { left: 10, right: 10, top: 10, bottom: 16 },
    head: [[
      '#',
      'CUSTOMER NAME',
      'MOBILE',
      'BILLS',
      'PURCHASE VALUE',
      'TOTAL PAID',
      'OUTSTANDING',
      'LAST BILL DATE',
      'STATUS',
    ]],
    body: tableRows.length > 0
      ? tableRows
      : [['-', 'No customer records available for the selected filter.', '-', '-', '-', '-', '-', '-', '-']],
    foot: tableRows.length > 0 ? [footRow] : undefined,
    theme: 'striped',
    showHead: 'everyPage',
    showFoot: 'lastPage',
    tableLineWidth: 0,
    headStyles: {
      fillColor: [4, 120, 87],
      textColor: 255,
      fontSize: 7.5,
      fontStyle: 'bold',
      cellPadding: 2.5,
      halign: 'center',
      valign: 'middle',
    },
    footStyles: {
      fillColor: [241, 245, 249],
      textColor: [15, 23, 42],
      fontSize: 7.5,
      fontStyle: 'bold',
      cellPadding: 2.5,
      halign: 'center',
      valign: 'middle',
    },
    alternateRowStyles: {
      fillColor: [248, 250, 248],
    },
    bodyStyles: {
      fontSize: 7.5,
      cellPadding: 2.5,
      textColor: [30, 41, 59],
      halign: 'center',
      valign: 'middle',
      overflow: 'linebreak',
    },
    columnStyles: {
      0: { cellWidth: 10, halign: 'center' },
      1: { cellWidth: 42, halign: 'center', fontStyle: 'bold' },
      2: { cellWidth: 28, halign: 'center' },
      3: { cellWidth: 15, halign: 'center', fontStyle: 'bold' },
      4: { cellWidth: 28, halign: 'center', fontStyle: 'bold' },
      5: { cellWidth: 25, halign: 'center', fontStyle: 'bold' },
      6: { cellWidth: 21, halign: 'center', fontStyle: 'bold' },
      7: { cellWidth: 21, halign: 'center' },
      8: { cellWidth: 15, halign: 'center', fontStyle: 'bold' },
    },
    didDrawPage: (data) => {
      const pageCount = doc.internal.getNumberOfPages();
      doc.setFontSize(8);
      doc.setFont('helvetica', 'normal');
      doc.setTextColor(120, 120, 120);
      doc.text(
        `Computer Generated Statement • No Signature Required • Generated by ${shopName}`,
        10,
        287
      );
      doc.text(`Page ${data.pageNumber} of ${pageCount}`, 200, 287, { align: 'right' });
    },
  });

  return doc;
}

/**
 * Downloads the General Customers Directory PDF.
 */
export async function generateGeneralCustomersPdf(customersList, shopSettings, filterInfo) {
  const doc = await buildGeneralCustomersPdfDoc(customersList, shopSettings, filterInfo);
  const todayStr = new Date().toISOString().split('T')[0];
  const filename = `VEDIXA-General-Customers-${todayStr}.pdf`;
  doc.save(filename);
  return filename;
}

/**
 * Triggers native browser print dialog for the General Customers Directory PDF via hidden iframe.
 */
export async function printGeneralCustomersPdf(customersList, shopSettings, filterInfo) {
  const doc = await buildGeneralCustomersPdfDoc(customersList, shopSettings, filterInfo);
  return printPdfDoc(doc);
}


