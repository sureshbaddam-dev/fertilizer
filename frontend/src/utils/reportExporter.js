import { VEDIXA_LOGO_BASE64 } from './vedixaLogoBase64';

/** GST heads to show: all three when the period mixes local and interstate documents. */
const gstHeadKeys = (gstSummary) => {
  if (gstSummary?.hasMixedHeads) return ['cgst', 'sgst', 'igst'];
  return gstSummary?.isIgst || gstSummary?.gstType === 'IGST' ? ['igst'] : ['cgst', 'sgst'];
};

/**
 * Export Executive Analytics Report to PDF
 */
export const exportReportToPDF = async (biData, dateRangeText = 'All Time', reportTitle = 'Executive Analytics Dashboard', shopSettings = {}) => {
  const { default: jsPDF } = await import('jspdf');
  const autoTableModule = await import('jspdf-autotable');
  const autoTable = autoTableModule.default || autoTableModule;
  const doc = new jsPDF('p', 'mm', 'a4');
  const callAutoTable = (opts) => (typeof doc.autoTable === 'function' ? doc.autoTable(opts) : autoTable(doc, opts));

  const sales = biData?.sales || {};
  const stock = biData?.stock || {};
  const shopName = (shopSettings?.shopName || shopSettings?.name || 'Agri Solutions Store').trim();

  // Header Design
  doc.setFillColor(4, 120, 87); // #047857 Emerald Primary
  doc.rect(0, 0, 210, 24, 'F');

  doc.setTextColor(255, 255, 255);
  doc.setFontSize(14);
  doc.setFont('helvetica', 'bold');
  doc.text(shopName.toUpperCase(), 14, 12);

  doc.setFontSize(8.5);
  doc.setFont('helvetica', 'normal');
  doc.text(`${reportTitle} | Period: ${dateRangeText}`, 14, 18);

  // VEDIXA Top-Right Branding System ([VEDIXA LOGO] + VEDIXA text underneath)
  try {
    doc.addImage(VEDIXA_LOGO_BASE64, 'PNG', 188, 3, 12, 12);
  } catch (err) {
    console.warn('Could not render logo in report:', err);
  }
  doc.setFontSize(7.5);
  doc.setFont('helvetica', 'bold');
  doc.setTextColor(255, 255, 255);
  doc.text('VEDIXA', 194, 19, { align: 'center' });

  // 1. Executive Key Performance Indicators
  doc.setTextColor(30, 41, 59);
  doc.setFontSize(12);
  doc.setFont('helvetica', 'bold');
  doc.text('1. Key Financial Summary', 14, 33);

  const overall = biData?.overallBusiness || biData?.overall || {};
  const salesData = biData?.sales || {};
  const purchaseData = biData?.purchases || {};

  const kpiData = [
    ['Total Sales Revenue', `Rs. ${(overall.totalSales || salesData.totalSales || 0).toLocaleString('en-IN')}`, `Growth: ${salesData.salesGrowth || 0}%`],
    ['Total Procurement', `Rs. ${(overall.totalPurchase || purchaseData.totalPurchase || 0).toLocaleString('en-IN')}`, `Growth: ${purchaseData.purchaseGrowth || 0}%`],
    ['Opening Stock Value', `Rs. ${(overall.openingStockValue || 0).toLocaleString('en-IN')}`, 'Initial Business Stock'],
    ['Realized Gross Profit', `Rs. ${(overall.grossProfit || 0).toLocaleString('en-IN')}`, `Margin: ${overall.profitPct || 0}%`],
    ['Current Inventory Value', `Rs. ${(overall.currentStockValue ?? overall.inventoryValue ?? 0).toLocaleString('en-IN')}`, 'Physical Assets'],
    ['Cash Collection', `Rs. ${(overall.cashCollection || 0).toLocaleString('en-IN')}`, 'Liquid Realization'],
    ['Customer Receivables / Dues', `Rs. ${(overall.customerOutstanding || overall.customerDues || salesData.outstandingCollection || 0).toLocaleString('en-IN')}`, 'Receivables'],
    ['Supplier Dues / Payables', `Rs. ${(overall.supplierOutstanding || overall.supplierDues || 0).toLocaleString('en-IN')}`, 'Payables'],
    ['Advance Collections', `Rs. ${(overall.advanceCollections || 0).toLocaleString('en-IN')}`, 'Customer Advances'],
  ];

  callAutoTable({
    startY: 37,
    head: [['Executive Metric', 'Total Amount', 'Performance & Status']],
    body: kpiData,
    theme: 'grid',
    headStyles: { fillColor: [4, 120, 87], textColor: [255, 255, 255], fontStyle: 'bold' },
    styles: { fontSize: 9, cellPadding: 3 },
  });

  // 2. Top Selling Products Table
  const topProducts = (sales.topSellingProducts || []).slice(0, 5).map((p, idx) => [
    idx + 1,
    p.name || p.productName || 'Item',
    p.company || p.category || 'General',
    `${p.quantitySold || 0} Units`,
    `Rs. ${(p.salesValue || 0).toLocaleString('en-IN')}`,
  ]);

  const lastY1 = doc.lastAutoTable?.finalY || 100;
  const currentY = lastY1 + 10;
  doc.setFontSize(12);
  doc.setFont('helvetica', 'bold');
  doc.text('2. Top Selling Products', 14, currentY);

  callAutoTable({
    startY: currentY + 4,
    head: [['#', 'Product Name', 'Brand / Category', 'Quantity Sold', 'Revenue (Rs.)']],
    body: topProducts.length > 0 ? topProducts : [['-', 'No products record found', '-', '-', '-']],
    theme: 'striped',
    headStyles: { fillColor: [51, 65, 85], textColor: [255, 255, 255] },
    styles: { fontSize: 8.5, cellPadding: 2.5 },
  });

  // 3. Inventory Overview
  const lastY2 = doc.lastAutoTable?.finalY || 160;
  const invY = lastY2 + 10;
  doc.setFontSize(12);
  doc.setFont('helvetica', 'bold');
  doc.text('3. Inventory Stock Valuation', 14, invY);

  const inventorySummary = [
    ['Total Physical Stock Quantity', `${(stock.currentStockQuantity || 0).toLocaleString('en-IN')} Units`],
    ['Total Current Stock Valuation', `Rs. ${(stock.currentStockValue || 0).toLocaleString('en-IN')}`],
    ['Low Stock Alert Count', `${stock.lowStockProducts || 0} Products`],
    ['Out of Stock Count', `${stock.outOfStockProducts || 0} Products`],
  ];

  callAutoTable({
    startY: invY + 4,
    head: [['Inventory Parameter', 'Status Value']],
    body: inventorySummary,
    theme: 'grid',
    headStyles: { fillColor: [4, 120, 87], textColor: [255, 255, 255] },
    styles: { fontSize: 9, cellPadding: 3 },
  });

  // 4. Statutory Tax & GST Assessment (Dynamic - Only when actual tax transactions exist)
  const gstSummary = biData?.gstSummary || biData?.overallBusiness?.gstSummary || biData?.sales?.gstSummary;
  if (gstSummary?.hasTaxData) {
    const lastY3 = doc.lastAutoTable?.finalY || 190;
    const taxY = lastY3 + 10;
    doc.setFontSize(12);
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(30, 41, 59);
    doc.text('4. Statutory Tax & GST Assessment', 14, taxY);

    // A period can hold both local (CGST+SGST) and interstate (IGST) documents: then show all three heads
    const headKeys = gstHeadKeys(gstSummary);
    const rs = (v) => `Rs. ${(v || 0).toLocaleString('en-IN')}`;
    const taxHead = [['Commercial Stream', 'Taxable Base (Rs.)', ...headKeys.map((k) => `${k.toUpperCase()} (Rs.)`), 'Total Tax (Rs.)', 'Gross Amount (Rs.)']];

    const taxBody = [];
    if (gstSummary.hasSalesTax) {
      const s = gstSummary.sales || {};
      taxBody.push(['Output Tax on Sales Invoices (net of credit notes)', rs(s.taxableAmount), ...headKeys.map((k) => rs(s[k])), rs(s.totalTax), rs(s.grossAmount)]);
    }
    if (gstSummary.hasPurchaseTax) {
      const p = gstSummary.purchases || {};
      taxBody.push(['Input Tax Credit (ITC) on Purchases (net of supplier returns)', rs(p.taxableAmount), ...headKeys.map((k) => rs(p[k])), rs(p.totalTax), rs(p.grossAmount)]);
    }
    const summaryLabel = gstSummary.hasSalesTax && gstSummary.hasPurchaseTax
      ? (gstSummary.netTaxLiability > 0 ? `Indicative Net Tax Payable: Rs. ${gstSummary.netTaxLiability.toLocaleString('en-IN')}` : `Indicative Input Credit Surplus: Rs. ${gstSummary.itcSurplus.toLocaleString('en-IN')}`)
      : gstSummary.hasSalesTax
      ? `Indicative Output Tax Payable: Rs. ${(gstSummary.sales?.totalTax || 0).toLocaleString('en-IN')}`
      : `ITC Available (indicative): Rs. ${(gstSummary.purchases?.totalTax || 0).toLocaleString('en-IN')}`;

    taxBody.push(['Net Statutory Tax Settlement (indicative, verify with CA)', '-', ...headKeys.map(() => '-'), summaryLabel, '-']);

    callAutoTable({
      startY: taxY + 4,
      head: taxHead,
      body: taxBody,
      theme: 'grid',
      headStyles: { fillColor: [4, 120, 87], textColor: [255, 255, 255] },
      styles: { fontSize: 8.5, cellPadding: 2.5 },
    });
  }

  // Footer on all pages
  const pageCount = doc.internal.getNumberOfPages();
  for (let i = 1; i <= pageCount; i++) {
    doc.setPage(i);
    doc.setFontSize(8);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(148, 163, 184);
    doc.text(`VEDIXA ERP • Executive Business Intelligence Report • Page ${i} of ${pageCount}`, 14, 288);
    doc.text(`Generated on: ${new Date().toLocaleString('en-IN')}`, 196, 288, { align: 'right' });
  }

  const filename = `Executive_Report_${dateRangeText.replace(/[^a-zA-Z0-9]/g, '_')}_${Date.now()}.pdf`;
  doc.save(filename);
};

/**
 * Export Executive Analytics Report to Excel (XLSX)
 */
export const exportReportToExcel = async (biData, dateRangeText = 'All Time', reportTitle = 'Executive Analytics Dashboard') => {
  const XLSX = await import('xlsx');
  const wb = XLSX.utils.book_new();

  const overall = biData?.overall || biData?.overallBusiness || biData?.summary || biData?.kpi || {};
  const sales = biData?.sales || {};
  const purchases = biData?.purchases || {};
  const stock = biData?.stock || {};
  const transactions = biData?.latestTransactions || {};

  // 1. KPI Summary Sheet
  const salesGrowth = Number(sales.salesGrowth ?? sales.monthlyGrowthPct ?? 0);
  const purchaseGrowth = Number(purchases.purchaseGrowth ?? purchases.purchaseGrowthPct ?? 0);
  const salesGrowthLabel = `${salesGrowth >= 0 ? '+' : ''}${salesGrowth}%`;
  const purchaseGrowthLabel = `${purchaseGrowth >= 0 ? '+' : ''}${purchaseGrowth}%`;

  const kpiRows = [
    ['VEDIXA ERP - EXECUTIVE ANALYTICS SUMMARY'],
    [`Period: ${dateRangeText}`, `Exported: ${new Date().toLocaleString('en-IN')}`],
    [],
    ['KPI Metric', 'Amount (INR)', 'Growth % / Status'],
    ['Total Sales Revenue', overall.totalSales || sales.totalSalesVal || 0, salesGrowthLabel],
    ['Total Procurement', overall.totalPurchase || purchases.totalPurchaseVal || 0, purchaseGrowthLabel],
    ['Opening Stock Value', overall.openingStockValue || 0, 'Initial Stock Valuation'],
    ['Gross Profit', overall.grossProfit || sales.profit || 0, `${overall.profitPct || 0}% Margin`],
    ['Current Inventory Value', overall.currentStockValue || stock.currentStockValue || 0, `${stock.currentStockQuantity || 0} Units`],
    ['Cash Collection', overall.cashCollection || 0, 'Total Realized Collections'],
    ['Net Customer Receivables', overall.customerOutstanding || sales.customerDue || sales.outstandingAmount || 0, 'Customer Dues'],
    ['Net Supplier Payables', overall.supplierOutstanding || purchases.supplierPayable || purchases.outstandingPayable || 0, 'Supplier Dues'],
    ['Advance Collections', overall.advanceCollections || 0, 'Customer Advances'],
  ];
  const kpiSheet = XLSX.utils.aoa_to_sheet(kpiRows);
  XLSX.utils.book_append_sheet(wb, kpiSheet, 'Financial Summary');

  // 2. Top Products Sheet
  const topProductsData = (sales.topSellingProducts || []).map((p, idx) => ({
    '#': idx + 1,
    'Product Name': p.name || 'Item',
    'Category / Brand': p.company || p.category || 'General',
    'Qty Sold': p.quantitySold || 0,
    'Sales Revenue (INR)': p.salesValue || 0,
    'Profit Contribution (INR)': p.profit || 0,
  }));
  const topProductsSheet = XLSX.utils.json_to_sheet(topProductsData);
  XLSX.utils.book_append_sheet(wb, topProductsSheet, 'Top Selling Products');

  // 3. Transactions Sheet
  const salesTxns = (transactions.sales || []).map((tx) => ({
    'Doc No': tx.docNo,
    Date: tx.date,
    Party: tx.party,
    Type: 'Sales Invoice',
    'Amount (INR)': tx.amount,
    Status: tx.status,
    'Payment Mode': tx.paymentMode,
  }));
  const txnsSheet = XLSX.utils.json_to_sheet(salesTxns);
  XLSX.utils.book_append_sheet(wb, txnsSheet, 'Latest Transactions');

  // 4. Statutory GST Sheet (Dynamic - Only when actual tax transactions exist)
  const gstSummary = biData?.gstSummary || biData?.overallBusiness?.gstSummary || biData?.sales?.gstSummary;
  if (gstSummary?.hasTaxData) {
    const headKeys = gstHeadKeys(gstSummary);
    const model = headKeys.length === 3 ? 'Mixed (CGST + SGST and IGST)' : headKeys[0] === 'igst' ? 'Inter-State (IGST)' : 'Intra-State (CGST + SGST)';
    const taxRows = [
      ['VEDIXA ERP - STATUTORY GST ASSESSMENT (indicative, not a GST return - verify with your CA)'],
      [`Period: ${dateRangeText}`, `Model: ${model}`],
      [],
      ['Commercial Stream', 'Taxable Base (INR)', ...headKeys.map((k) => `${k.toUpperCase()} (INR)`), 'Total Tax (INR)', 'Gross Invoiced (INR)'],
    ];

    if (gstSummary.hasSalesTax) {
      const s = gstSummary.sales || {};
      taxRows.push(['Output Tax on Sales Invoices (net of credit notes)', s.taxableAmount || 0, ...headKeys.map((k) => s[k] || 0), s.totalTax || 0, s.grossAmount || 0]);
    }
    if (gstSummary.hasPurchaseTax) {
      const p = gstSummary.purchases || {};
      taxRows.push(['Input Tax Credit (ITC) on Purchases (net of supplier returns)', p.taxableAmount || 0, ...headKeys.map((k) => p[k] || 0), p.totalTax || 0, p.grossAmount || 0]);
    }
    const summaryLabel = gstSummary.hasSalesTax && gstSummary.hasPurchaseTax
      ? (gstSummary.netTaxLiability > 0 ? `Indicative Net Tax Payable: INR ${gstSummary.netTaxLiability}` : `Indicative Input Credit Surplus: INR ${gstSummary.itcSurplus}`)
      : gstSummary.hasSalesTax
      ? `Indicative Output Tax Payable: INR ${gstSummary.sales?.totalTax || 0}`
      : `ITC Available (indicative): INR ${gstSummary.purchases?.totalTax || 0}`;

    taxRows.push([]);
    taxRows.push(['Statutory Settlement Status', summaryLabel]);

    const taxSheet = XLSX.utils.aoa_to_sheet(taxRows);
    XLSX.utils.book_append_sheet(wb, taxSheet, 'GST Assessment');
  }

  const filename = `${reportTitle.toLowerCase().replace(/\s+/g, '_')}_${new Date().toISOString().slice(0, 10)}.xlsx`;
  XLSX.writeFile(wb, filename);
};

/**
 * Trigger Window Print for Report
 */
export const printExecutiveReport = () => {
  window.print();
};
