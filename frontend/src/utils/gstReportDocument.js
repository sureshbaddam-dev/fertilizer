// One printable model of the GST report, used by both Print and Download PDF so they always match.
// It only lays out the figures the GST report API already worked out (no GST is calculated here).

import { formatAmount } from './money.js';

export const GST_DISCLAIMER =
  'Indicative figures for review only. Worked out from saved invoices, credit notes, purchase bills and supplier returns. ' +
  'This is not a GSTR-1 or GSTR-3B return, and the net GST figure does not apply the GST set-off rules. ' +
  'It requires verification by your Chartered Accountant before filing.';

/** ₹1,234.50 / −₹20 for screen and print. */
export const rupees = (value) => {
  const n = Number(value || 0);
  return `${n < 0 ? '−' : ''}₹${formatAmount(Math.abs(n))}`;
};

/** 1,234.50 / -20 for the PDF (its standard fonts have no ₹ or − sign; the PDF states the currency once). */
export const plainAmount = (value) => {
  const n = Number(value || 0);
  return `${n < 0 ? '-' : ''}${formatAmount(Math.abs(n))}`;
};

export const dateLabel = (ymd) => {
  if (!ymd) return '';
  const [y, m, d] = String(ymd).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
};

export const rateLabel = (rate) => (rate === null || rate === undefined ? 'Rate not recorded' : `${rate}%`);

export const generatedLabel = (date) =>
  new Date(date).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit',
  });

const HEADS = ['taxableAmount', 'cgst', 'sgst', 'igst', 'totalTax'];
const TAX_HEADS = ['cgst', 'sgst', 'igst', 'totalTax'];

// Cells: { text } for text, { amount } for money (each renderer formats money its own way)
const txt = (text) => ({ text: text === null || text === undefined ? '' : String(text) });
const amt = (value) => ({ amount: Number(value || 0) });
const amounts = (values, keys = HEADS) => keys.map((k) => amt(values?.[k]));

export function hasGstData(report) {
  const out = report?.outputTax;
  const inp = report?.inputTax;
  return Boolean(
    out?.documents?.count || out?.returns?.count || inp?.documents?.count || inp?.returns?.count
      || report?.documents?.salesInvoices?.totalIssued
  );
}

/**
 * @param report    the GST report from the API (reportsService.getGstReport)
 * @param shop      { shopName, gstNumber } from the shop settings
 * @param generatedAt Date the document is produced
 */
export function buildGstReportDocument(report, shop = {}, generatedAt = new Date()) {
  if (!report?.period) throw new Error('GST report data is not loaded');
  const out = report.outputTax;
  const inp = report.inputTax;
  const net = report.netSummary;
  const docs = report.documents;
  const quality = report.dataQuality || {};

  const sections = [];
  const empty = !hasGstData(report);

  if (!empty) {
    sections.push({
      id: 'sales',
      title: '1. Sales - Output GST',
      head: ['Particulars', 'Docs', 'Taxable Value', 'CGST', 'SGST', 'IGST', 'Total GST'],
      rows: [
        [txt('Sales invoices (excluding cancelled)'), txt(out.documents.count), ...amounts(out.documents)],
        [txt('Less: credit notes (sales returns)'), txt(out.returns.count), ...amounts(out.returns)],
        [txt('Net output GST'), txt(''), ...amounts(out.net)],
      ],
      strongRows: [2],
    });
    sections.push({
      id: 'purchases',
      title: '2. Purchases - Input GST / Input Tax Credit',
      head: ['Particulars', 'Docs', 'Taxable Value', 'CGST', 'SGST', 'IGST', 'Total GST'],
      rows: [
        [txt('Purchase bills'), txt(inp.documents.count), ...amounts(inp.documents)],
        [txt('Less: supplier returns'), txt(inp.returns.count), ...amounts(inp.returns)],
        [txt('Net input GST'), txt(''), ...amounts(inp.net)],
      ],
      strongRows: [2],
    });
    sections.push({
      id: 'net',
      title: '3. Net GST Summary (indicative)',
      head: ['Particulars', 'CGST', 'SGST', 'IGST', 'Total GST'],
      rows: [
        [txt('Net output GST'), ...amounts(out.net, TAX_HEADS)],
        [txt('Less: net input GST'), ...amounts(inp.net, TAX_HEADS)],
        [txt('Difference (output - input)'), ...amounts(net.byHead, TAX_HEADS)],
      ],
      strongRows: [2],
      note:
        'A negative figure means more input GST than output GST for that head. The actual GST payable depends on the set-off order ' +
        '(IGST, CGST, SGST) and on any balance carried forward - confirm with your CA.',
    });
    const rateSection = (id, title, rows, returnsLabel) => ({
      id,
      title,
      head: ['GST Rate', 'Taxable Value (net)', 'CGST (net)', 'SGST (net)', 'IGST (net)', 'Total GST (net)', returnsLabel],
      rows: (rows || []).map((row) => [txt(rateLabel(row.rate)), ...amounts(row.net), amt(row.returns?.totalTax)]),
      emptyText: 'No documents in this period.',
    });
    sections.push(rateSection('rateSales', '4. Rate-wise Sales GST (net of credit notes)', report.rateWise?.sales, 'Credit-note GST deducted'));
    sections.push(rateSection('ratePurchases', '5. Rate-wise Purchase GST (net of supplier returns)', report.rateWise?.purchases, 'Supplier-return GST deducted'));
    sections.push({
      id: 'documents',
      title: '6. GST Document Summary (sales and purchase documents)',
      head: ['Document', 'Serial From', 'Serial To', 'Total', 'Cancelled', 'Net / With GST'],
      rows: [
        [txt('Sales invoices'), txt(docs.salesInvoices.fromNumber || '-'), txt(docs.salesInvoices.toNumber || '-'), txt(docs.salesInvoices.totalIssued), txt(docs.salesInvoices.cancelledCount), txt(`${docs.salesInvoices.netIssued} net`)],
        [txt('Credit notes (sales returns)'), txt(docs.creditNotes.fromNumber || '-'), txt(docs.creditNotes.toNumber || '-'), txt(docs.creditNotes.count), txt('-'), txt('-')],
        [txt('Purchase bills'), txt("Supplier's own numbering"), txt(''), txt(docs.purchaseBills.count), txt('-'), txt(`${docs.purchaseBills.withGstCount} with GST`)],
        [txt('Supplier returns (debit notes)'), txt(docs.supplierReturns.fromNumber || '-'), txt(docs.supplierReturns.toNumber || '-'), txt(docs.supplierReturns.count), txt('-'), txt(`${docs.supplierReturns.withGstCount} with GST`)],
      ],
    });
    const cancelled = docs.salesInvoices.cancelledInvoices || [];
    if (cancelled.length > 0) {
      sections.push({
        id: 'cancelled',
        title: `Cancelled sales invoices (${docs.salesInvoices.cancelledCount})`,
        head: ['Invoice No.', 'Invoice Amount', 'Reason'],
        rows: cancelled.map((inv) => [txt(inv.invoiceNumber), amt(inv.totalAmount), txt(inv.cancellationReason || '')]),
        note: docs.salesInvoices.cancelledCount > cancelled.length ? `Showing the first ${cancelled.length}.` : null,
      });
    }
  }

  const fallbackTotal = Object.values(quality).reduce((s, n) => s + Number(n || 0), 0);
  const indicativePayable = Number(net?.indicativePayable || 0);
  const indicativeCredit = Number(net?.indicativeCredit || 0);

  return {
    title: 'GST Summary Report',
    subtitle: 'Indicative - requires CA verification',
    shopName: String(shop.shopName || '').trim() || 'Shop name not set',
    gstin: String(shop.gstNumber || '').trim().toUpperCase() || 'GSTIN not set',
    period: { startDate: report.period.startDate, endDate: report.period.endDate },
    periodLabel: `${dateLabel(report.period.startDate)} - ${dateLabel(report.period.endDate)}`,
    generatedLabel: generatedLabel(generatedAt),
    disclaimer: GST_DISCLAIMER,
    empty,
    summary: empty ? [] : [
      { label: 'Output GST (net)', amount: out.net.totalTax, detail: `Sales invoices: ${out.documents.count}` },
      { label: 'Input GST / ITC (net)', amount: inp.net.totalTax, detail: `Purchase bills: ${inp.documents.count}` },
      { label: 'Credit Notes (GST reversed)', amount: out.returns.totalTax, detail: `${out.returns.count} credit note(s)` },
      { label: 'Supplier Returns (input GST reversed)', amount: inp.returns.totalTax, detail: `${inp.returns.count} return(s)` },
      {
        label: indicativePayable > 0 ? 'Net GST payable (indicative)' : 'Net input credit (indicative)',
        amount: indicativePayable > 0 ? indicativePayable : indicativeCredit,
        detail: 'Set-off rules not applied',
      },
    ],
    sections,
    dataQualityNote: fallbackTotal > 0
      ? 'Some GST amounts had no CGST/SGST/IGST split saved (older records, GST typed as an amount, or supplier returns). They were split by each ' +
        `document's own GST type - sales invoices: ${quality.salesInvoicesSplitByOwnType || 0}, credit notes: ${quality.creditNotesSplitByOwnType || 0}, ` +
        `purchases: ${quality.purchasesSplitByOwnType || 0}, supplier returns (by their purchase): ${quality.supplierReturnsSplitByPurchaseType || 0}.`
      : null,
  };
}

/** File name for the downloaded PDF, e.g. GST_Report_2026-11-01_to_2026-11-30.pdf */
export const gstPdfFileName = (doc) => `GST_Report_${doc.period.startDate}_to_${doc.period.endDate}.pdf`;
