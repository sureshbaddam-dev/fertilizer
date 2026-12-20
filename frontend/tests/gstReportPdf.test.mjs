import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildGstReportDocument } from '../src/utils/gstReportDocument.js';
import { createGstReportPdf } from '../src/utils/gstReportPdf.js';

const heads = (taxable, rate, igst = false) => {
  const tax = Math.round(taxable * rate) / 100;
  return igst
    ? { taxableAmount: taxable, cgst: 0, sgst: 0, igst: tax, totalTax: tax }
    : { taxableAmount: taxable, cgst: tax / 2, sgst: tax / 2, igst: 0, totalTax: tax };
};

/** A busy month: many rates and the maximum 100 cancelled invoices listed, so the PDF runs over several pages. */
const busyReport = () => {
  const rates = [0, 0.1, 0.25, 1, 1.5, 3, 5, 6, 7.5, 12, 14, 18, 28, null];
  const rateRows = rates.map((rate, i) => ({ rate, rateRecorded: rate !== null, net: heads(10000 + i * 1000, rate ?? 0), returns: { totalTax: i } }));
  return {
    period: { key: 'CUSTOM', startDate: '2026-11-01', endDate: '2026-11-30' },
    outputTax: { documents: { count: 400, ...heads(500000, 18) }, returns: { count: 12, ...heads(20000, 18) }, net: heads(480000, 18) },
    inputTax: { documents: { count: 80, ...heads(300000, 12, true) }, returns: { count: 4, ...heads(5000, 12, true) }, net: heads(295000, 12, true) },
    netSummary: { byHead: { cgst: 43200, sgst: 43200, igst: -35400, totalTax: 51000 }, indicativePayable: 51000, indicativeCredit: 0, isIndicative: true },
    rateWise: { sales: rateRows, purchases: rateRows },
    documents: {
      salesInvoices: {
        fromNumber: 'INV-2026-0001', toNumber: 'INV-2026-0500', totalIssued: 500, cancelledCount: 120, netIssued: 380,
        cancelledInvoices: Array.from({ length: 100 }, (_, i) => ({ invoiceNumber: `INV-2026-${String(i + 1).padStart(4, '0')}`, totalAmount: 1000 + i, cancellationReason: i % 3 ? 'Customer changed order' : '' })),
      },
      creditNotes: { count: 12, fromNumber: 'CN-0001', toNumber: 'CN-0012' },
      purchaseBills: { count: 80, withGstCount: 78 },
      supplierReturns: { count: 4, withGstCount: 4, fromNumber: 'SR-0001', toNumber: 'SR-0004' },
    },
    dataQuality: { salesInvoicesSplitByOwnType: 3, creditNotesSplitByOwnType: 0, purchasesSplitByOwnType: 0, supplierReturnsSplitByPurchaseType: 4 },
  };
};

const pageTexts = (pdf) => Array.from({ length: pdf.getNumberOfPages() }, (_, i) =>
  [...pdf.internal.pages[i + 1].join('\n').matchAll(/\((.*?)\) Tj/g)].map((m) => m[1].replace(/\\([()\\])/g, '$1')).join(' | '));

test('a long report runs over several pages; each page repeats the header, notice and its table headings', async () => {
  const model = buildGstReportDocument(busyReport(), { shopName: 'Venkatesh Agro', gstNumber: '36AAAAA0000A1Z5' }, new Date('2026-12-01T04:30:00Z'));
  const pdf = await createGstReportPdf(model);
  const pages = pageTexts(pdf);
  assert.ok(pages.length >= 3, `expected several pages, got ${pages.length}`);

  pages.forEach((text, i) => {
    assert.ok(text.includes('Venkatesh Agro'), `page ${i + 1}: shop`);
    assert.ok(text.includes('GSTIN: 36AAAAA0000A1Z5'), `page ${i + 1}: GSTIN`);
    assert.ok(text.includes('Period: 1 Nov 2026 - 30 Nov 2026'), `page ${i + 1}: period`);
    assert.ok(text.includes(`Page ${i + 1} of ${pages.length}`), `page ${i + 1}: number`);
    assert.ok(text.includes('Not a GSTR-1 or GSTR-3B return'), `page ${i + 1}: notice`);
  });

  // The 100 cancelled invoices continue across pages, each page with the column headings again
  const pagesWithCancelled = pages.filter((t) => /INV-2026-0(0[2-9]\d|100)/.test(t));
  assert.ok(pagesWithCancelled.length >= 2, 'the cancelled list spans pages');
  for (const t of pagesWithCancelled) assert.ok(t.includes('Invoice No.') && t.includes('Invoice Amount'), 'headings repeated');
  // Every listed invoice is printed exactly once (nothing clipped or lost at a page break)
  const all = pages.join('\n');
  const cells = all.split(/ \| |\n/);
  for (let i = 2; i <= 100; i++) {
    const n = `INV-2026-${String(i).padStart(4, '0')}`;
    assert.equal(cells.filter((c) => c === n).length, 1, `${n} printed once`);
  }
  // Rate rows, including the "Rate not recorded" row
  for (const label of ['0.25%', '28%', 'Rate not recorded']) assert.ok(all.includes(label), label);
  assert.ok(all.includes('Note: Some GST amounts had no CGST/SGST/IGST split saved'), 'data quality note');
  assert.ok(all.includes('Net GST payable (indicative)'));
});

test('long names wrap inside their column instead of running off the page', async () => {
  const report = busyReport();
  report.documents.salesInvoices.cancelledInvoices = [{ invoiceNumber: 'INV-1', totalAmount: 10, cancellationReason: 'A very long cancellation reason '.repeat(12).trim() }];
  const model = buildGstReportDocument(report, { shopName: 'Shop', gstNumber: '' }, new Date());
  assert.equal(model.gstin, 'GSTIN not set');
  const pdf = await createGstReportPdf(model);
  const pageWidth = pdf.internal.pageSize.getWidth();
  const table = pdf.lastAutoTable;
  const right = table.settings.margin.left + table.columns.reduce((s, c) => s + c.width, 0);
  assert.ok(right <= pageWidth - table.settings.margin.right + 0.01, 'table fits between the margins');
});

test('the model refuses to print a report that has not loaded', () => {
  assert.throws(() => buildGstReportDocument(undefined), /not loaded/);
  assert.throws(() => buildGstReportDocument({}), /not loaded/);
});
