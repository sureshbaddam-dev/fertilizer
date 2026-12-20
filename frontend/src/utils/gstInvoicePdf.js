// GST tax invoice as an A4 PDF, drawn from the same model as the printed invoice
// (gstInvoiceDocument.js), so every figure matches. Long bills continue on further pages with the
// column headings repeated; every page carries the invoice number and "Page x of y".

import { invoiceAmount as amt } from './gstInvoiceDocument.js';

const INK = [15, 23, 42];
const MUTED = [71, 85, 105];
const BRAND = [6, 95, 70];
const LINE = [148, 163, 184];
const M = 10; // page margin, mm
const BOTTOM = 14;

const loadLibraries = async () => {
  const jspdf = await import('jspdf');
  const autoTableModule = await import('jspdf-autotable');
  const JsPDF = jspdf.jsPDF || jspdf.default?.jsPDF || jspdf.default;
  const autoTable = [autoTableModule.autoTable, autoTableModule.default?.autoTable, autoTableModule.default]
    .find((fn) => typeof fn === 'function');
  return { JsPDF, autoTable };
};

const pct = (rate) => `${Number.isInteger(rate) ? rate : Number(rate.toFixed(3))}%`;

/** Builds the PDF and returns the jsPDF document (not yet saved). */
export async function createGstInvoicePdf(model, libs) {
  const { JsPDF, autoTable } = libs || (await loadLibraries());
  const doc = new JsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const width = pageW - 2 * M;
  const igst = model.interState;
  const t = model.totals;
  const table = (opts) => autoTable(doc, {
    theme: 'grid',
    margin: { left: M, right: M, top: M, bottom: BOTTOM },
    rowPageBreak: 'avoid',
    styles: { font: 'helvetica', fontSize: 8, cellPadding: 1.4, textColor: INK, lineColor: LINE, lineWidth: 0.2, overflow: 'linebreak', valign: 'top' },
    headStyles: { fillColor: [236, 253, 245], textColor: INK, fontStyle: 'bold', halign: 'center', valign: 'middle' },
    footStyles: { fillColor: [248, 250, 252], textColor: INK, fontStyle: 'bold' },
    ...opts,
  });
  const lastY = () => doc.lastAutoTable.finalY;

  // 1. Supplier and title
  let y = M + 5;
  doc.setTextColor(...BRAND);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(13);
  doc.text(model.seller.name, M + 2, y);
  doc.setTextColor(...INK);
  doc.setFontSize(15);
  doc.text(model.title.toUpperCase(), pageW - M - 2, y, { align: 'right' });
  if (model.cancelled) {
    doc.setTextColor(185, 28, 28);
    doc.setFontSize(9);
    doc.text('CANCELLED', pageW - M - 2, y + 5, { align: 'right' });
  }
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(...INK);
  const sellerLines = [
    ...(model.seller.address ? doc.splitTextToSize(model.seller.address, width * 0.62) : []),
    [model.seller.phone && `Phone: ${model.seller.phone}`, model.seller.email && `Email: ${model.seller.email}`].filter(Boolean).join('  |  '),
    model.seller.gstin && `GSTIN: ${model.seller.gstin}`,
    model.seller.state && `State: ${model.seller.state}${model.seller.stateCode ? `, Code: ${model.seller.stateCode}` : ''}`,
  ].filter(Boolean);
  y += 4.5;
  for (const line of sellerLines) {
    doc.text(line, M + 2, y);
    y += 3.8;
  }
  const headTop = M;
  doc.setDrawColor(...LINE);
  doc.setLineWidth(0.2);
  doc.rect(M, headTop, width, y - headTop);

  // 2. Invoice details, place of supply and the customer
  table({
    startY: y,
    body: [
      ['Invoice No.', model.invoiceNumber, 'Place of Supply', model.placeOfSupply || '-'],
      ['Invoice Date', model.invoiceDate, 'Supply Type', igst ? 'Inter-state (IGST)' : 'Intra-state (CGST + SGST)'],
      ...(model.paymentMode ? [['Payment Mode', model.paymentMode, '', '']] : []),
    ],
    columnStyles: { 0: { textColor: MUTED, cellWidth: 28 }, 1: { fontStyle: 'bold', cellWidth: width / 2 - 28 }, 2: { textColor: MUTED, cellWidth: 28 } },
    styles: { font: 'helvetica', fontSize: 8.5, cellPadding: 1.4, textColor: INK, lineColor: LINE, lineWidth: 0 },
    tableLineWidth: 0.2,
    tableLineColor: LINE,
  });
  const buyer = model.buyer;
  table({
    startY: lastY(),
    body: [[[
      'BILL TO',
      buyer.name,
      buyer.address,
      buyer.mobile && `Phone: ${buyer.mobile}`,
      buyer.gstin && `GSTIN: ${buyer.gstin}`,
      buyer.state && `State: ${buyer.state}${buyer.stateCode ? `, Code: ${buyer.stateCode}` : ''}`,
    ].filter(Boolean).join('\n')]],
    styles: { font: 'helvetica', fontSize: 8.5, cellPadding: 2, textColor: INK, lineColor: LINE, lineWidth: 0.2 },
    didParseCell: (data) => { data.cell.styles.fontStyle = 'normal'; },
  });

  // 3. Items
  const taxHead = igst
    ? [{ content: 'IGST', colSpan: 2 }]
    : [{ content: 'CGST', colSpan: 2 }, { content: 'SGST', colSpan: 2 }];
  const taxSub = igst ? ['%', 'Amt'] : ['%', 'Amt', '%', 'Amt'];
  const head = [
    [
      { content: '#', rowSpan: 2 }, { content: 'Item', rowSpan: 2 }, { content: 'HSN/SAC', rowSpan: 2 },
      { content: 'Qty', rowSpan: 2 }, { content: model.pricesIncludeGst ? 'Rate (incl. GST)' : 'Rate', rowSpan: 2 },
      { content: 'Discount', rowSpan: 2 }, { content: 'Taxable Value', rowSpan: 2 },
      ...taxHead,
      { content: 'Amount', rowSpan: 2 },
    ],
    taxSub,
  ];
  const body = model.lines.map((l) => [
    String(l.sno), l.name, l.hsn, `${l.qty}${l.unit ? ` ${l.unit}` : ''}`, amt(l.rate), amt(l.discount), amt(l.taxable),
    ...(igst ? [pct(l.gstRate), amt(l.igst)] : [pct(l.gstRate / 2), amt(l.cgst), pct(l.gstRate / 2), amt(l.sgst)]),
    amt(l.total),
  ]);
  const foot = [[
    { content: 'Total', colSpan: 5, styles: { halign: 'right' } }, amt(t.discount), amt(t.taxable),
    ...(igst ? ['', amt(t.igst)] : ['', amt(t.cgst), '', amt(t.sgst)]),
    amt(t.taxable + t.tax),
  ]];
  const right = { halign: 'right' };
  const numberColumns = igst ? [3, 4, 5, 6, 7, 8, 9] : [3, 4, 5, 6, 7, 8, 9, 10, 11];
  table({
    startY: lastY(),
    head,
    body,
    foot,
    showHead: 'everyPage',
    showFoot: 'lastPage',
    columnStyles: {
      0: { halign: 'center', cellWidth: 7 },
      1: { cellWidth: igst ? 52 : 38 },
      2: { halign: 'center', cellWidth: 16 },
      ...Object.fromEntries(numberColumns.map((c) => [c, right])),
    },
    didParseCell: (data) => {
      if (data.section === 'foot' && data.column.index > 4) data.cell.styles.halign = 'right';
    },
  });

  // 4. Totals (right), then amount in words and tax summary (left), side by side
  const totalsW = 72;
  const leftW = width - totalsW;
  let startY = lastY();
  if (startY + 52 > pageH - BOTTOM) {
    doc.addPage();
    startY = M;
  }
  const startPage = doc.getNumberOfPages();
  const totalsBody = [
    ['Total Taxable Value', amt(t.taxable)],
    ...(igst ? [['IGST', amt(t.igst)]] : [['CGST', amt(t.cgst)], ['SGST', amt(t.sgst)]]),
    ...(t.roundOff ? [['Round Off', `${t.roundOff > 0 ? '+' : '-'}${amt(Math.abs(t.roundOff))}`]] : []),
    ['Grand Total', `Rs. ${amt(t.grandTotal)}`],
    ['Amount Received', amt(t.received)],
    ...(t.advance ? [['Advance Adjusted', amt(t.advance)]] : []),
    ['Balance Due', amt(t.balance)],
  ];
  table({
    startY,
    margin: { left: M + leftW, right: M, top: M, bottom: BOTTOM },
    body: totalsBody,
    pageBreak: 'avoid',
    styles: { font: 'helvetica', fontSize: 8.5, cellPadding: 1.4, textColor: INK, lineColor: LINE, lineWidth: 0 },
    tableLineWidth: 0.2,
    tableLineColor: LINE,
    columnStyles: { 1: right },
    didParseCell: (data) => {
      const label = data.row.raw[0];
      if (label === 'Grand Total') { data.cell.styles.fontStyle = 'bold'; data.cell.styles.fontSize = 10; }
      if (label === 'Balance Due') data.cell.styles.fontStyle = 'bold';
    },
  });
  const totalsEnd = lastY();
  doc.setPage(startPage);

  const leftMargin = { left: M, right: M + totalsW, top: M, bottom: BOTTOM };
  const words = doc.splitTextToSize(model.amountInWords, leftW - 4);
  table({
    startY,
    margin: leftMargin,
    body: [[`Amount in words\n${words.join('\n')}`]],
    styles: { font: 'helvetica', fontSize: 8.5, cellPadding: 2, textColor: INK, lineColor: LINE, lineWidth: 0.2 },
  });
  if (model.taxSummary.length) {
    const summaryTaxable = model.taxSummary.reduce((sum, g) => sum + Math.round(g.taxable * 100), 0) / 100;
    table({
      startY: lastY(),
      margin: leftMargin,
      head: [
        [{ content: 'HSN/SAC', rowSpan: 2 }, { content: 'Taxable Value', rowSpan: 2 },
          ...(igst ? [{ content: 'IGST', colSpan: 2 }] : [{ content: 'CGST', colSpan: 2 }, { content: 'SGST', colSpan: 2 }]),
          { content: 'Total Tax', rowSpan: 2 }],
        igst ? ['Rate', 'Amount'] : ['Rate', 'Amount', 'Rate', 'Amount'],
      ],
      body: [
        ...model.taxSummary.map((g) => [g.hsn, amt(g.taxable),
          ...(igst ? [pct(g.gstRate), amt(g.igst)] : [pct(g.gstRate / 2), amt(g.cgst), pct(g.gstRate / 2), amt(g.sgst)]),
          amt(g.tax)]),
        [{ content: 'Total', styles: { fontStyle: 'bold' } }, amt(summaryTaxable),
          ...(igst ? ['', amt(t.igst)] : ['', amt(t.cgst), '', amt(t.sgst)]), amt(t.tax)],
      ],
      styles: { font: 'helvetica', fontSize: 7.5, cellPadding: 1.1, textColor: INK, lineColor: LINE, lineWidth: 0.2 },
      columnStyles: Object.fromEntries((igst ? [1, 2, 3, 4] : [1, 2, 3, 4, 5, 6]).map((c) => [c, right])),
    });
  }
  const notes = [
    model.pricesIncludeGst && 'Rates include GST; the taxable value is the rate less discount and GST.',
    model.notes && `Notes: ${model.notes}`,
  ].filter(Boolean);
  if (notes.length) {
    table({
      startY: lastY(),
      margin: leftMargin,
      body: [[notes.join('\n')]],
      styles: { font: 'helvetica', fontSize: 7.5, cellPadding: 1.6, textColor: MUTED, lineColor: LINE, lineWidth: 0.2 },
    });
  }
  // The left side may have run onto a further page; the totals never do
  y = doc.getNumberOfPages() === startPage ? Math.max(lastY(), totalsEnd) : lastY();
  doc.setPage(doc.getNumberOfPages());

  // 5. Signatures
  if (y + 24 > pageH - BOTTOM) {
    doc.addPage();
    y = M;
  }
  doc.setDrawColor(...LINE);
  doc.rect(M, y, width, 22);
  doc.line(M + leftW, y, M + leftW, y + 22);
  doc.setFontSize(8);
  doc.setTextColor(...MUTED);
  doc.text("Customer's signature", M + 2, y + 4);
  doc.setTextColor(...INK);
  doc.setFont('helvetica', 'normal');
  doc.text(`For ${model.seller.name}`, pageW - M - 2, y + 4, { align: 'right' });
  doc.text('Authorised Signatory', pageW - M - 2, y + 19, { align: 'right' });
  doc.setFontSize(7.5);
  doc.setTextColor(...MUTED);
  doc.text('This is a computer-generated invoice. Powered by VEDIXA ERP.', pageW / 2, y + 26, { align: 'center' });

  // 6. Invoice number and page numbers on every page
  const pages = doc.getNumberOfPages();
  for (let i = 1; i <= pages; i += 1) {
    doc.setPage(i);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(...MUTED);
    doc.text(`Tax Invoice ${model.invoiceNumber}`, M, pageH - 6);
    doc.text(`Page ${i} of ${pages}`, pageW - M, pageH - 6, { align: 'right' });
  }
  return doc;
}

/** File name for the downloaded PDF: Tax_Invoice_<number>.pdf */
export const gstInvoicePdfFileName = (model) => `Tax_Invoice_${String(model.invoiceNumber).replace(/[^A-Za-z0-9-]/g, '_')}.pdf`;
