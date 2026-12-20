// GST report PDF (A4 landscape). Built from the same model as the printed report
// (gstReportDocument.js). Table headings repeat on every page; every page carries the shop,
// GSTIN, period, the "indicative - requires CA verification" note and its page number.

import { plainAmount, gstPdfFileName } from './gstReportDocument.js';

const BRAND = [4, 120, 87];
const INK = [30, 41, 59];
const MUTED = [100, 116, 139];
const MARGIN_X = 12;
const CONTENT_TOP = 32;
const CONTENT_BOTTOM = 16;

// Browsers get the ES build (default and named exports); Node (tests) gets the CommonJS build
const loadLibraries = async () => {
  const jspdf = await import('jspdf');
  const autoTableModule = await import('jspdf-autotable');
  const JsPDF = jspdf.jsPDF || jspdf.default?.jsPDF || jspdf.default;
  const autoTable = [autoTableModule.autoTable, autoTableModule.default?.autoTable, autoTableModule.default]
    .find((fn) => typeof fn === 'function');
  return { JsPDF, autoTable };
};

const cellText = (cell) => (cell && 'amount' in cell ? plainAmount(cell.amount) : String(cell?.text ?? ''));

/** Builds the PDF and returns the jsPDF document (not yet saved). */
export async function createGstReportPdf(model, libs) {
  const { JsPDF, autoTable } = libs || (await loadLibraries());
  const doc = new JsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const table = (opts) => autoTable(doc, {
    theme: 'grid',
    margin: { left: MARGIN_X, right: MARGIN_X, top: CONTENT_TOP, bottom: CONTENT_BOTTOM },
    showHead: 'everyPage',
    rowPageBreak: 'avoid',
    styles: { font: 'helvetica', fontSize: 8.5, cellPadding: 1.8, textColor: INK, lineColor: [215, 222, 230], lineWidth: 0.2, overflow: 'linebreak' },
    headStyles: { fillColor: [241, 245, 249], textColor: INK, fontStyle: 'bold' },
    ...opts,
  });
  const ensureSpace = (y, needed) => {
    if (y + needed > pageH - CONTENT_BOTTOM) {
      doc.addPage();
      return CONTENT_TOP;
    }
    return y;
  };

  let y = CONTENT_TOP + 2;

  // Summary
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.setTextColor(...INK);
  doc.text('Summary', MARGIN_X, y);
  if (model.empty) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.text('No sales invoices, credit notes, purchase bills or supplier returns in this period.', MARGIN_X, y + 6);
    y += 12;
  } else {
    table({
      startY: y + 2,
      head: [['Particulars', 'Amount (INR)', 'Details']],
      body: model.summary.map((s) => [s.label, plainAmount(s.amount), s.detail]),
      columnStyles: { 1: { halign: 'right', fontStyle: 'bold' } },
      tableWidth: 180,
    });
    y = doc.lastAutoTable.finalY + 8;
  }

  for (const section of model.sections) {
    y = ensureSpace(y, 22);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(10);
    doc.setTextColor(...INK);
    doc.text(section.title, MARGIN_X, y);
    const amountColumns = {};
    (section.rows[0] || []).forEach((cell, i) => {
      if (cell && 'amount' in cell) amountColumns[i] = { halign: 'right' };
    });
    if (section.rows.length === 0) {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8.5);
      doc.setTextColor(...MUTED);
      doc.text(section.emptyText || 'Nothing to show.', MARGIN_X, y + 5);
      y += 12;
      continue;
    }
    table({
      startY: y + 2,
      head: [section.head],
      body: section.rows.map((row) => row.map(cellText)),
      columnStyles: amountColumns,
      headStyles: { fillColor: [241, 245, 249], textColor: INK, fontStyle: 'bold', halign: 'left' },
      didParseCell: (data) => {
        if (data.section === 'head' && amountColumns[data.column.index]) data.cell.styles.halign = 'right';
        if (data.section === 'body' && section.strongRows?.includes(data.row.index)) {
          data.cell.styles.fontStyle = 'bold';
          data.cell.styles.fillColor = [236, 253, 245];
        }
      },
    });
    y = doc.lastAutoTable.finalY + 3;
    if (section.note) {
      doc.setFont('helvetica', 'normal');
      doc.setFontSize(7.5);
      doc.setTextColor(...MUTED);
      const lines = doc.splitTextToSize(section.note, pageW - 2 * MARGIN_X);
      y = ensureSpace(y, lines.length * 3.5 + 2);
      doc.text(lines, MARGIN_X, y + 2);
      y += lines.length * 3.5 + 2;
    }
    y += 5;
  }

  if (model.dataQualityNote) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(...MUTED);
    const lines = doc.splitTextToSize(`Note: ${model.dataQualityNote}`, pageW - 2 * MARGIN_X);
    y = ensureSpace(y, lines.length * 3.5 + 2);
    doc.text(lines, MARGIN_X, y + 2);
  }

  // Header and footer on every page
  const pages = doc.getNumberOfPages();
  for (let i = 1; i <= pages; i++) {
    doc.setPage(i);
    doc.setFillColor(...BRAND);
    doc.rect(0, 0, pageW, 2.5, 'F');
    doc.setTextColor(...INK);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(13);
    doc.text(model.shopName, MARGIN_X, 10);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.text(`GSTIN: ${model.gstin}`, MARGIN_X, 15);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(12);
    doc.text(model.title, pageW - MARGIN_X, 10, { align: 'right' });
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(9);
    doc.text(`Period: ${model.periodLabel}`, pageW - MARGIN_X, 15, { align: 'right' });
    doc.text(`Generated: ${model.generatedLabel}  |  All amounts in Indian Rupees (INR)`, pageW - MARGIN_X, 19.5, { align: 'right' });
    // Indicative / CA verification notice
    doc.setFillColor(255, 251, 235);
    doc.setDrawColor(253, 230, 138);
    doc.rect(MARGIN_X, 22, pageW - 2 * MARGIN_X, 6.5, 'FD');
    doc.setTextColor(146, 64, 14);
    doc.setFontSize(7.2);
    const notice = doc.splitTextToSize(model.disclaimer, pageW - 2 * MARGIN_X - 4);
    doc.text(notice, MARGIN_X + 2, 24.6);
    // Footer
    doc.setDrawColor(226, 232, 240);
    doc.line(MARGIN_X, pageH - 10, pageW - MARGIN_X, pageH - 10);
    doc.setTextColor(...MUTED);
    doc.setFontSize(7.5);
    doc.text(`${model.subtitle}. Not a GSTR-1 or GSTR-3B return.`, MARGIN_X, pageH - 6);
    doc.text(`Page ${i} of ${pages}`, pageW - MARGIN_X, pageH - 6, { align: 'right' });
  }
  return doc;
}

export async function downloadGstReportPdf(model) {
  const doc = await createGstReportPdf(model);
  doc.save(gstPdfFileName(model));
  return doc;
}
