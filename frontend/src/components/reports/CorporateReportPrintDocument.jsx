import { useState } from 'react';
import vedixaLogoImg from '../../assets/vedixa_logo.webp';
import { buildFullShopAddress } from '../../utils/invoicePrintHelper';

/**
 * Premium Corporate Business Report Print Document for VEDIXA ERP.
 * Strictly designed for A4 Portrait paper output.
 * Hidden on screen (hidden), active during browser native printing (print:block).
 *
 * Visual Identity:
 * - Primary Color: Dark Navy (#142D4E)
 * - Secondary Color: Emerald Green (#07845B)
 * - Background: Pure White (#FFFFFF)
 * - Light Background: #F4F7F9
 * - Main Text: #202B38
 * - Secondary Text: #667085
 * - Border: #DCE3E8
 */
export default function CorporateReportPrintDocument({
  activeTab = 'SALES',
  biData = {},
  filters = {},
  shopSettings = {},
  user = {},
}) {
  const sales = biData?.sales || {};
  const purchases = biData?.purchases || {};
  const overall = biData?.overallBusiness || biData?.overall || {};

  // Shop Master Details
  const shopName = (
    shopSettings?.shopName ||
    shopSettings?.businessName ||
    shopSettings?.name ||
    user?.shopName ||
    'VEDIXA AGRI SOLUTIONS'
  ).trim();

  const fullShopAddress = buildFullShopAddress(shopSettings);
  const displayAddress = fullShopAddress !== '-' ? fullShopAddress : (shopSettings?.address || '');

  const shopPhone = (
    shopSettings?.mobile ||
    shopSettings?.phone ||
    shopSettings?.whatsappNumber ||
    user?.mobile ||
    ''
  ).trim();

  const shopEmail = (shopSettings?.email || user?.email || '').trim();
  const shopGstin = (shopSettings?.gstNumber || shopSettings?.gstin || shopSettings?.gstNo || '').trim();
  const logoUrl = shopSettings?.logoUrl || shopSettings?.shopLogo || '';

  // Current Date & Time for Generation Timestamp
  const [generatedAt] = useState(() => new Date());
  const dateFormatted = generatedAt.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
  const timeFormatted = generatedAt.toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });

  // Unique Audit Reference
  const reportDocRef = `REP-${generatedAt.getFullYear()}-${String(generatedAt.getMonth() + 1).padStart(2, '0')}-${String(generatedAt.getDate()).padStart(2, '0')}-${Math.floor(generatedAt.getTime() / 1000).toString().slice(-4)}`;

  // Formatted Currency Helper
  const formatInr = (val) =>
    `₹ ${Math.round(Number(val || 0)).toLocaleString('en-IN', {
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    })}`;

  // Period Label Text
  const getPeriodLabel = () => {
    if (filters.dateRange === 'TODAY') return 'Today';
    if (filters.dateRange === 'THIS_WEEK') return 'Current Week';
    if (filters.dateRange === 'THIS_MONTH') return 'Current Month';
    if (filters.dateRange === 'LAST_MONTH') return 'Last Month';
    if (filters.dateRange === 'THIS_FINANCIAL_YEAR') {
      const fyStart = generatedAt.getMonth() >= 3 ? generatedAt.getFullYear() : generatedAt.getFullYear() - 1;
      return `Financial Year ${fyStart}-${String((fyStart + 1) % 100).padStart(2, '0')} (to date)`;
    }
    if (filters.dateRange === 'THIS_YEAR') return `Calendar Year ${generatedAt.getFullYear()} (to date)`;
    if (filters.dateRange === 'CUSTOM' && (filters.startDate || filters.endDate)) {
      return `${filters.startDate || 'Start'} to ${filters.endDate || 'End'}`;
    }
    return 'Total Business (All Time)';
  };

  const periodText = getPeriodLabel();

  // Active Filter Summary Details
  const activeFilters = [];
  if (filters.paymentMode && filters.paymentMode !== 'ALL') {
    activeFilters.push(`Payment Mode: ${filters.paymentMode}`);
  }
  if (filters.category && filters.category !== 'ALL') {
    activeFilters.push(`Category Filter Applied`);
  }
  if (filters.customer && filters.customer !== 'ALL') {
    activeFilters.push(`Customer Filter Applied`);
  }
  if (filters.supplier && filters.supplier !== 'ALL') {
    activeFilters.push(`Supplier Filter Applied`);
  }

  // Titles based on active tab
  const tabTitles = {
    SALES: {
      categoryBadge: 'EXECUTIVE SALES & REVENUE AUDIT',
      mainTitle: 'SALES PERFORMANCE & COMMERCIAL AUDIT REPORT',
      subtitle: 'Comprehensive analysis of turnover, collections, client dues, and inventory movement',
    },
    PURCHASES: {
      categoryBadge: 'PROCUREMENT & EXPENSE AUDIT',
      mainTitle: 'PROCUREMENT & VENDOR LIABILITIES AUDIT REPORT',
      subtitle: 'In-depth audit of vendor disbursements, goods received, and pending payables',
    },
    OVERALL_BUSINESS: {
      categoryBadge: 'EXECUTIVE BUSINESS STATEMENT',
      mainTitle: 'EXECUTIVE BUSINESS HEALTH & FINANCIAL AUDIT STATEMENT',
      subtitle: 'Consolidated balance metrics: Profitability, Stock valuation, Receivables, and Working Capital',
    },
  };

  const currentMeta = tabTitles[activeTab] || tabTitles.OVERALL_BUSINESS;

  // Actual Dynamic GST / Tax Summary directly from authoritative transaction data
  const gstSummary = biData?.gstSummary || biData?.overallBusiness?.gstSummary || biData?.sales?.gstSummary || {};
  const hasTaxData = Boolean(gstSummary?.hasTaxData);
  const hasSalesTax = Boolean(gstSummary?.hasSalesTax && Number(gstSummary?.sales?.totalTax || 0) > 0);
  const hasPurchaseTax = Boolean(gstSummary?.hasPurchaseTax && Number(gstSummary?.purchases?.totalTax || 0) > 0);
  const isIgst = Boolean(gstSummary?.isIgst || gstSummary?.gstType === 'IGST');
  // A period can hold both local (CGST+SGST) and interstate (IGST) documents: then show all three heads
  const gstHeadKeys = gstSummary?.hasMixedHeads ? ['cgst', 'sgst', 'igst'] : isIgst ? ['igst'] : ['cgst', 'sgst'];

  const salesTax = gstSummary?.sales || {};
  const purchaseTax = gstSummary?.purchases || {};
  const netTaxLiability = Number(gstSummary?.netTaxLiability || 0);
  const itcSurplus = Number(gstSummary?.itcSurplus || 0);

  return (
    <div
      className="corporate-report-print hidden print:block bg-white text-[#202B38] font-sans antialiased"
      style={{
        width: '186mm',
        maxWidth: '186mm',
        margin: '0 auto',
        padding: '0',
        fontSize: '8.5pt',
        lineHeight: 1.35,
        color: '#202B38',
      }}
    >
      {/* ========================================================================= */}
      {/* 1. CORPORATE HEADER BLOCK */}
      {/* ========================================================================= */}
      <div className="pb-3 border-b-2 border-[#07845B]">
        <div className="flex items-start justify-between gap-4">
          {/* Left Column: Logged-in Shop Master Identity */}
          <div className="flex items-start gap-3 flex-1 min-w-0">
            {logoUrl ? (
              <img
                src={logoUrl}
                alt="Shop Logo"
                className="h-12 w-auto max-w-[60px] object-contain rounded-xs border border-[#DCE3E8] p-0.5"
              />
            ) : (
              <div
                className="w-11 h-11 rounded-xs flex items-center justify-center font-black text-white text-base shrink-0"
                style={{ backgroundColor: '#142D4E' }}
              >
                {shopName.charAt(0) || 'V'}
              </div>
            )}

            <div className="min-w-0 flex-1">
              <h1
                className="text-base font-black uppercase tracking-tight truncate leading-tight"
                style={{ color: '#142D4E' }}
              >
                {shopName}
              </h1>
              {displayAddress && (
                <p className="text-[8pt] text-[#667085] leading-tight mt-0.5 truncate max-w-[340px]">
                  {displayAddress}
                </p>
              )}
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[7.5pt] text-[#667085] font-medium mt-1">
                {shopPhone && <span>Phone: <strong className="text-[#202B38] font-semibold">{shopPhone}</strong></span>}
                {shopGstin && shopGstin !== '-' && (
                  <span>GSTIN: <strong className="text-[#202B38] font-semibold">{shopGstin}</strong></span>
                )}
                {shopEmail && <span>Email: <strong className="text-[#202B38] font-semibold">{shopEmail}</strong></span>}
              </div>
            </div>
          </div>

          {/* Right Column: VEDIXA ERP Branding & Official Meta Box */}
          <div className="text-right shrink-0">
            <div className="flex items-center justify-end gap-1.5 mb-1">
              <img
                src={vedixaLogoImg}
                alt="VEDIXA"
                className="h-5 w-auto object-contain"
              />
              <span
                className="font-black text-xs tracking-wider uppercase"
                style={{ color: '#142D4E' }}
              >
                VEDIXA ERP
              </span>
            </div>

            <div
              className="px-2 py-1 rounded border text-[7.5pt] text-right inline-block"
              style={{ backgroundColor: '#F4F7F9', borderColor: '#DCE3E8' }}
            >
              <div className="font-extrabold uppercase" style={{ color: '#07845B' }}>
                {currentMeta.categoryBadge}
              </div>
              <div className="text-[#667085] mt-0.5">
                Ref: <span className="font-mono font-bold text-[#202B38]">{reportDocRef}</span>
              </div>
              <div className="text-[#667085]">
                Date: <strong className="text-[#202B38] font-semibold">{dateFormatted}</strong> • {timeFormatted}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* ========================================================================= */}
      {/* 2. REPORT TITLE & AUDIT FILTER BANNER */}
      {/* ========================================================================= */}
      <div
        className="my-3 px-3 py-2 rounded border flex items-center justify-between gap-3 print-avoid-break"
        style={{ backgroundColor: '#F4F7F9', borderColor: '#DCE3E8' }}
      >
        <div>
          <h2
            className="text-xs font-black uppercase tracking-wide leading-tight"
            style={{ color: '#142D4E' }}
          >
            {currentMeta.mainTitle}
          </h2>
          <p className="text-[7.5pt] text-[#667085] leading-tight mt-0.5">
            {currentMeta.subtitle}
          </p>
        </div>

        <div className="text-right shrink-0">
          <div className="inline-flex items-center gap-1.5">
            <span className="text-[7pt] font-extrabold uppercase text-[#667085]">Audit Scope:</span>
            <span
              className="px-2 py-0.5 rounded text-[7.5pt] font-black uppercase"
              style={{ backgroundColor: '#142D4E', color: '#FFFFFF' }}
            >
              {periodText}
            </span>
          </div>
          {activeFilters.length > 0 && (
            <p className="text-[7pt] text-[#07845B] font-bold mt-0.5">
              {activeFilters.join(' | ')}
            </p>
          )}
        </div>
      </div>

      {/* ========================================================================= */}
      {/* TAB SPECIFIC SECTIONS: SALES */}
      {/* ========================================================================= */}
      {activeTab === 'SALES' && (
        <div className="space-y-4">
          {/* SECTION 01: EXECUTIVE SALES PERFORMANCE MATRIX */}
          <div className="print-avoid-break">
            <div className="flex items-center gap-2 mb-1.5">
              <span
                className="px-1.5 py-0.5 rounded text-[7pt] font-black uppercase text-white"
                style={{ backgroundColor: '#142D4E' }}
              >
                01
              </span>
              <h3 className="text-[9pt] font-extrabold uppercase tracking-wide" style={{ color: '#142D4E' }}>
                Executive Sales KPI Matrix
              </h3>
            </div>

            {/* 4 Primary KPI Cards */}
            <div className="grid grid-cols-4 gap-2 mb-2">
              <div
                className="p-2 rounded border"
                style={{ backgroundColor: '#F4F7F9', borderColor: '#DCE3E8', borderTop: '3px solid #07845B' }}
              >
                <span className="text-[7pt] font-extrabold uppercase block text-[#667085]">Total Sales Revenue</span>
                <span className="text-[11pt] font-black font-mono block mt-0.5" style={{ color: '#07845B' }}>
                  {formatInr(sales.totalSales)}
                </span>
                <span className="text-[6.5pt] text-[#667085] font-medium block">Gross billing turnover</span>
              </div>

              <div
                className="p-2 rounded border"
                style={{ backgroundColor: '#F4F7F9', borderColor: '#DCE3E8', borderTop: '3px solid #142D4E' }}
              >
                <span className="text-[7pt] font-extrabold uppercase block text-[#667085]">Realized Collections</span>
                <span className="text-[11pt] font-black font-mono block mt-0.5" style={{ color: '#142D4E' }}>
                  {formatInr(sales.totalCollection)}
                </span>
                <span className="text-[6.5pt] text-[#667085] font-medium block">
                  {sales.totalSales > 0 ? `${((sales.totalCollection / sales.totalSales) * 100).toFixed(1)}% Realization` : 'Cash & Bank'}
                </span>
              </div>

              <div
                className="p-2 rounded border"
                style={{ backgroundColor: '#F4F7F9', borderColor: '#DCE3E8', borderTop: '3px solid #C026D3' }}
              >
                <span className="text-[7pt] font-extrabold uppercase block text-[#667085]">Customer Receivables</span>
                <span className="text-[11pt] font-black font-mono block mt-0.5 text-amber-800">
                  {formatInr(sales.outstandingCollection)}
                </span>
                <span className="text-[6.5pt] text-[#667085] font-medium block">
                  {sales.totalSales > 0 ? `${((sales.outstandingCollection / sales.totalSales) * 100).toFixed(1)}% Credit Risk` : 'Pending dues'}
                </span>
              </div>

              <div
                className="p-2 rounded border"
                style={{ backgroundColor: '#F4F7F9', borderColor: '#DCE3E8', borderTop: '3px solid #0284C7' }}
              >
                <span className="text-[7pt] font-extrabold uppercase block text-[#667085]">Sales Growth Rate</span>
                <span className="text-[11pt] font-black font-mono block mt-0.5 text-blue-800">
                  +{sales.salesGrowth || 0}%
                </span>
                <span className="text-[6.5pt] text-[#667085] font-medium block">Month-on-Month momentum</span>
              </div>
            </div>

            {/* Secondary KPI Strip (5 columns) */}
            <div
              className="p-2 rounded border grid grid-cols-5 gap-2 text-center"
              style={{ backgroundColor: '#FFFFFF', borderColor: '#DCE3E8' }}
            >
              <div>
                <span className="text-[6.5pt] font-extrabold uppercase text-[#667085] block">Today's Sales</span>
                <span className="text-[8.5pt] font-black font-mono text-[#202B38] block mt-0.5">
                  {formatInr(sales.todaySales)}
                </span>
              </div>
              <div className="border-l border-[#DCE3E8]">
                <span className="text-[6.5pt] font-extrabold uppercase text-[#667085] block">Weekly Sales</span>
                <span className="text-[8.5pt] font-black font-mono text-[#202B38] block mt-0.5">
                  {formatInr(sales.weeklySales)}
                </span>
              </div>
              <div className="border-l border-[#DCE3E8]">
                <span className="text-[6.5pt] font-extrabold uppercase text-[#667085] block">Monthly Sales</span>
                <span className="text-[8.5pt] font-black font-mono text-[#202B38] block mt-0.5">
                  {formatInr(sales.monthlySales)}
                </span>
              </div>
              <div className="border-l border-[#DCE3E8]">
                <span className="text-[6.5pt] font-extrabold uppercase text-[#667085] block">Yearly Sales</span>
                <span className="text-[8.5pt] font-black font-mono text-[#202B38] block mt-0.5">
                  {formatInr(sales.yearlySales)}
                </span>
              </div>
              <div className="border-l border-[#DCE3E8]">
                <span className="text-[6.5pt] font-extrabold uppercase text-[#667085] block">Avg Bill Ticket</span>
                <span className="text-[8.5pt] font-black font-mono text-[#07845B] block mt-0.5">
                  {formatInr(sales.avgBillValue)}
                </span>
              </div>
            </div>
          </div>

          {/* SECTION 02: TOP PERFORMING CUSTOMERS */}
          <div className="print-avoid-break">
            <div className="flex items-center justify-between mb-1.5">
              <div className="flex items-center gap-2">
                <span
                  className="px-1.5 py-0.5 rounded text-[7pt] font-black uppercase text-white"
                  style={{ backgroundColor: '#142D4E' }}
                >
                  02
                </span>
                <h3 className="text-[9pt] font-extrabold uppercase tracking-wide" style={{ color: '#142D4E' }}>
                  Top Customer Accounts by Turnover
                </h3>
              </div>
              <span className="text-[7pt] text-[#667085] font-semibold">Ranked by gross sales volume</span>
            </div>

            <table className="w-full border-collapse border border-[#DCE3E8]">
              <thead>
                <tr style={{ backgroundColor: '#142D4E', color: '#FFFFFF' }}>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt] w-8">#</th>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt]">Customer Name</th>
                  <th className="py-1 px-2 text-center font-bold text-[7.5pt] w-28">Invoices</th>
                  <th className="py-1 px-2 text-right font-bold text-[7.5pt] w-36">Sales Turnover</th>
                  <th className="py-1 px-2 text-right font-bold text-[7.5pt] w-24">% Revenue</th>
                </tr>
              </thead>
              <tbody>
                {(sales.tables?.topCustomers || []).length > 0 ? (
                  sales.tables.topCustomers.slice(0, 8).map((c, idx) => {
                    const sharePct = sales.totalSales > 0 ? (((c.revenue || 0) / sales.totalSales) * 100).toFixed(1) : '0.0';
                    return (
                      <tr
                        key={idx}
                        className={idx % 2 === 1 ? 'bg-[#F8FAFC]' : 'bg-white'}
                        style={{ borderBottom: '1px solid #DCE3E8' }}
                      >
                        <td className="py-1 px-2 font-mono font-bold text-[#667085]">{idx + 1}</td>
                        <td className="py-1 px-2 font-bold text-[#202B38]">{c.name}</td>
                        <td className="py-1 px-2 text-center font-mono text-[#667085]">{c.count || '-'}</td>
                        <td className="py-1 px-2 text-right font-mono font-bold" style={{ color: '#07845B' }}>
                          {formatInr(c.revenue)}
                        </td>
                        <td className="py-1 px-2 text-right font-mono text-[#667085]">{sharePct}%</td>
                      </tr>
                    );
                  })
                ) : (
                  <tr>
                    <td colSpan={5} className="py-3 text-center text-[#667085] italic text-[8pt]">
                      No customer turnover records available for the selected period
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {/* SECTION 03: TOP SELLING PRODUCTS & VELOCITY */}
          <div className="print-avoid-break">
            <div className="flex items-center justify-between mb-1.5">
              <div className="flex items-center gap-2">
                <span
                  className="px-1.5 py-0.5 rounded text-[7pt] font-black uppercase text-white"
                  style={{ backgroundColor: '#142D4E' }}
                >
                  03
                </span>
                <h3 className="text-[9pt] font-extrabold uppercase tracking-wide" style={{ color: '#142D4E' }}>
                  Top Selling Products & Product Velocity
                </h3>
              </div>
              <span className="text-[7pt] text-[#667085] font-semibold">Ranked by revenue contribution</span>
            </div>

            <table className="w-full border-collapse border border-[#DCE3E8]">
              <thead>
                <tr style={{ backgroundColor: '#142D4E', color: '#FFFFFF' }}>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt] w-8">#</th>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt]">Product Description</th>
                  <th className="py-1 px-2 text-center font-bold text-[7.5pt] w-28">Units Sold</th>
                  <th className="py-1 px-2 text-right font-bold text-[7.5pt] w-36">Sales Revenue</th>
                  <th className="py-1 px-2 text-right font-bold text-[7.5pt] w-32">Gross Margin</th>
                </tr>
              </thead>
              <tbody>
                {(sales.tables?.topSellingProducts || []).length > 0 ? (
                  sales.tables.topSellingProducts.slice(0, 8).map((p, idx) => (
                    <tr
                      key={idx}
                      className={idx % 2 === 1 ? 'bg-[#F8FAFC]' : 'bg-white'}
                      style={{ borderBottom: '1px solid #DCE3E8' }}
                    >
                      <td className="py-1 px-2 font-mono font-bold text-[#667085]">{idx + 1}</td>
                      <td className="py-1 px-2 font-bold text-[#202B38]">{p.name}</td>
                      <td className="py-1 px-2 text-center font-mono font-semibold text-[#667085]">
                        {(p.quantitySold || 0).toLocaleString('en-IN')}
                      </td>
                      <td className="py-1 px-2 text-right font-mono font-bold" style={{ color: '#07845B' }}>
                        {formatInr(p.salesValue)}
                      </td>
                      <td className="py-1 px-2 text-right font-mono font-bold text-emerald-700">
                        {p.profit !== undefined ? formatInr(p.profit) : '-'}
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={5} className="py-3 text-center text-[#667085] italic text-[8pt]">
                      No product sales records available for the selected period
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {/* SECTION 04: OUTSTANDING CUSTOMER DUES (RECEIVABLES AUDIT) */}
          <div className="print-avoid-break">
            <div className="flex items-center justify-between mb-1.5">
              <div className="flex items-center gap-2">
                <span
                  className="px-1.5 py-0.5 rounded text-[7pt] font-black uppercase text-white"
                  style={{ backgroundColor: '#142D4E' }}
                >
                  04
                </span>
                <h3 className="text-[9pt] font-extrabold uppercase tracking-wide" style={{ color: '#142D4E' }}>
                  Critical Customer Receivables Exposure
                </h3>
              </div>
              <span className="text-[7pt] text-amber-800 font-bold">Unpaid invoices & pending ledger balances</span>
            </div>

            <table className="w-full border-collapse border border-[#DCE3E8]">
              <thead>
                <tr style={{ backgroundColor: '#142D4E', color: '#FFFFFF' }}>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt] w-8">#</th>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt]">Customer Name</th>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt] w-32">Contact Phone</th>
                  <th className="py-1 px-2 text-center font-bold text-[7.5pt] w-28">Account Type</th>
                  <th className="py-1 px-2 text-right font-bold text-[7.5pt] w-36">Outstanding Due</th>
                </tr>
              </thead>
              <tbody>
                {(sales.tables?.outstandingCustomers || []).length > 0 ? (
                  sales.tables.outstandingCustomers.slice(0, 8).map((c, idx) => (
                    <tr
                      key={idx}
                      className={idx % 2 === 1 ? 'bg-[#F8FAFC]' : 'bg-white'}
                      style={{ borderBottom: '1px solid #DCE3E8' }}
                    >
                      <td className="py-1 px-2 font-mono font-bold text-[#667085]">{idx + 1}</td>
                      <td className="py-1 px-2 font-bold text-[#202B38]">{c.name}</td>
                      <td className="py-1 px-2 font-mono text-[#667085]">{c.mobile || '-'}</td>
                      <td className="py-1 px-2 text-center text-[7pt] font-extrabold uppercase text-[#667085]">
                        {c.customerType || 'REGULAR'}
                      </td>
                      <td className="py-1 px-2 text-right font-mono font-black text-amber-800">
                        {formatInr(c.dues)}
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={5} className="py-3 text-center text-[#667085] italic text-[8pt]">
                      No active customer due balances recorded
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {/* SECTION 05: RECENT SALES INVOICES AUDIT TRAIL */}
          <div className="print-avoid-break">
            <div className="flex items-center justify-between mb-1.5">
              <div className="flex items-center gap-2">
                <span
                  className="px-1.5 py-0.5 rounded text-[7pt] font-black uppercase text-white"
                  style={{ backgroundColor: '#142D4E' }}
                >
                  05
                </span>
                <h3 className="text-[9pt] font-extrabold uppercase tracking-wide" style={{ color: '#142D4E' }}>
                  Recent Sales Invoices Audit Trail
                </h3>
              </div>
              <span className="text-[7pt] text-[#667085] font-semibold">Latest digitized tax invoices</span>
            </div>

            <table className="w-full border-collapse border border-[#DCE3E8]">
              <thead>
                <tr style={{ backgroundColor: '#142D4E', color: '#FFFFFF' }}>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt] w-28">Invoice Doc No</th>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt]">Customer Party</th>
                  <th className="py-1 px-2 text-center font-bold text-[7.5pt] w-28">Payment Mode</th>
                  <th className="py-1 px-2 text-right font-bold text-[7.5pt] w-36">Invoice Amount</th>
                  <th className="py-1 px-2 text-center font-bold text-[7.5pt] w-24">Status</th>
                </tr>
              </thead>
              <tbody>
                {(sales.tables?.recentSales || []).length > 0 ? (
                  sales.tables.recentSales.slice(0, 6).map((s, idx) => (
                    <tr
                      key={idx}
                      className={idx % 2 === 1 ? 'bg-[#F8FAFC]' : 'bg-white'}
                      style={{ borderBottom: '1px solid #DCE3E8' }}
                    >
                      <td className="py-1 px-2 font-mono font-bold text-[#142D4E]">{s.docNo}</td>
                      <td className="py-1 px-2 font-bold text-[#202B38]">{s.party || s.customerName || 'General Customer'}</td>
                      <td className="py-1 px-2 text-center text-[7pt] font-bold uppercase text-[#667085]">{s.paymentMode || 'Cash'}</td>
                      <td className="py-1 px-2 text-right font-mono font-bold" style={{ color: '#07845B' }}>
                        {formatInr(s.amount)}
                      </td>
                      <td className="py-1 px-2 text-center text-[7pt] font-black uppercase text-emerald-800">
                        {s.status || 'Paid'}
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={5} className="py-3 text-center text-[#667085] italic text-[8pt]">
                      No recent invoice vouchers found
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB SPECIFIC SECTIONS: PURCHASES */}
      {/* ========================================================================= */}
      {activeTab === 'PURCHASES' && (
        <div className="space-y-4">
          {/* SECTION 01: EXECUTIVE PROCUREMENT MATRIX */}
          <div className="print-avoid-break">
            <div className="flex items-center gap-2 mb-1.5">
              <span
                className="px-1.5 py-0.5 rounded text-[7pt] font-black uppercase text-white"
                style={{ backgroundColor: '#142D4E' }}
              >
                01
              </span>
              <h3 className="text-[9pt] font-extrabold uppercase tracking-wide" style={{ color: '#142D4E' }}>
                Executive Procurement & Expenditure Matrix
              </h3>
            </div>

            {/* 4 Primary KPI Cards */}
            <div className="grid grid-cols-4 gap-2 mb-2">
              <div
                className="p-2 rounded border"
                style={{ backgroundColor: '#F4F7F9', borderColor: '#DCE3E8', borderTop: '3px solid #2563EB' }}
              >
                <span className="text-[7pt] font-extrabold uppercase block text-[#667085]">Total Procurement</span>
                <span className="text-[11pt] font-black font-mono block mt-0.5 text-blue-900">
                  {formatInr(purchases.totalPurchase)}
                </span>
                <span className="text-[6.5pt] text-[#667085] font-medium block">Total goods invoiced</span>
              </div>

              <div
                className="p-2 rounded border"
                style={{ backgroundColor: '#F4F7F9', borderColor: '#DCE3E8', borderTop: '3px solid #07845B' }}
              >
                <span className="text-[7pt] font-extrabold uppercase block text-[#667085]">Disbursements Settled</span>
                <span className="text-[11pt] font-black font-mono block mt-0.5" style={{ color: '#07845B' }}>
                  {formatInr(purchases.amountPaid)}
                </span>
                <span className="text-[6.5pt] text-[#667085] font-medium block">
                  {purchases.totalPurchase > 0 ? `${((purchases.amountPaid / purchases.totalPurchase) * 100).toFixed(1)}% Settled` : 'Payments Made'}
                </span>
              </div>

              <div
                className="p-2 rounded border"
                style={{ backgroundColor: '#F4F7F9', borderColor: '#DCE3E8', borderTop: '3px solid #E11D48' }}
              >
                <span className="text-[7pt] font-extrabold uppercase block text-[#667085]">Outstanding Payables</span>
                <span className="text-[11pt] font-black font-mono block mt-0.5 text-rose-800">
                  {formatInr(purchases.outstandingPayables)}
                </span>
                <span className="text-[6.5pt] text-[#667085] font-medium block">
                  {purchases.totalPurchase > 0 ? `${((purchases.outstandingPayables / purchases.totalPurchase) * 100).toFixed(1)}% Unsettled` : 'Vendor Liabilities'}
                </span>
              </div>

              <div
                className="p-2 rounded border"
                style={{ backgroundColor: '#F4F7F9', borderColor: '#DCE3E8', borderTop: '3px solid #142D4E' }}
              >
                <span className="text-[7pt] font-extrabold uppercase block text-[#667085]">Purchase Growth Rate</span>
                <span className="text-[11pt] font-black font-mono block mt-0.5" style={{ color: '#142D4E' }}>
                  +{purchases.purchaseGrowth || 0}%
                </span>
                <span className="text-[6.5pt] text-[#667085] font-medium block">Procurement variation</span>
              </div>
            </div>

            {/* Secondary KPI Strip (4 columns) */}
            <div
              className="p-2 rounded border grid grid-cols-4 gap-2 text-center"
              style={{ backgroundColor: '#FFFFFF', borderColor: '#DCE3E8' }}
            >
              <div>
                <span className="text-[6.5pt] font-extrabold uppercase text-[#667085] block">Today's Purchases</span>
                <span className="text-[8.5pt] font-black font-mono text-[#202B38] block mt-0.5">
                  {formatInr(purchases.todayPurchase)}
                </span>
              </div>
              <div className="border-l border-[#DCE3E8]">
                <span className="text-[6.5pt] font-extrabold uppercase text-[#667085] block">Weekly Purchases</span>
                <span className="text-[8.5pt] font-black font-mono text-[#202B38] block mt-0.5">
                  {formatInr(purchases.weeklyPurchase)}
                </span>
              </div>
              <div className="border-l border-[#DCE3E8]">
                <span className="text-[6.5pt] font-extrabold uppercase text-[#667085] block">Monthly Purchases</span>
                <span className="text-[8.5pt] font-black font-mono text-[#202B38] block mt-0.5">
                  {formatInr(purchases.monthlyPurchase)}
                </span>
              </div>
              <div className="border-l border-[#DCE3E8]">
                <span className="text-[6.5pt] font-extrabold uppercase text-[#667085] block">Yearly Purchases</span>
                <span className="text-[8.5pt] font-black font-mono text-[#202B38] block mt-0.5">
                  {formatInr(purchases.yearlyPurchase)}
                </span>
              </div>
            </div>
          </div>

          {/* SECTION 02: TOP SUPPLIERS & VENDORS */}
          <div className="print-avoid-break">
            <div className="flex items-center justify-between mb-1.5">
              <div className="flex items-center gap-2">
                <span
                  className="px-1.5 py-0.5 rounded text-[7pt] font-black uppercase text-white"
                  style={{ backgroundColor: '#142D4E' }}
                >
                  02
                </span>
                <h3 className="text-[9pt] font-extrabold uppercase tracking-wide" style={{ color: '#142D4E' }}>
                  Top Suppliers & Vendor Volume Distribution
                </h3>
              </div>
              <span className="text-[7pt] text-[#667085] font-semibold">Ranked by total purchases invoiced</span>
            </div>

            <table className="w-full border-collapse border border-[#DCE3E8]">
              <thead>
                <tr style={{ backgroundColor: '#142D4E', color: '#FFFFFF' }}>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt] w-8">#</th>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt]">Supplier / Company Name</th>
                  <th className="py-1 px-2 text-right font-bold text-[7.5pt] w-36">Total Purchased</th>
                  <th className="py-1 px-2 text-right font-bold text-[7.5pt] w-36">Current Balance Due</th>
                  <th className="py-1 px-2 text-center font-bold text-[7.5pt] w-28">Status</th>
                </tr>
              </thead>
              <tbody>
                {(purchases.tables?.topSuppliers || []).length > 0 ? (
                  purchases.tables.topSuppliers.slice(0, 8).map((s, idx) => (
                    <tr
                      key={idx}
                      className={idx % 2 === 1 ? 'bg-[#F8FAFC]' : 'bg-white'}
                      style={{ borderBottom: '1px solid #DCE3E8' }}
                    >
                      <td className="py-1 px-2 font-mono font-bold text-[#667085]">{idx + 1}</td>
                      <td className="py-1 px-2 font-bold text-[#202B38]">{s.supplierName}</td>
                      <td className="py-1 px-2 text-right font-mono font-bold text-blue-900">
                        {formatInr(s.totalPurchased)}
                      </td>
                      <td className="py-1 px-2 text-right font-mono font-bold text-rose-800">
                        {formatInr(s.balance)}
                      </td>
                      <td className="py-1 px-2 text-center text-[7pt] font-extrabold uppercase">
                        {Number(s.balance || 0) > 0 ? (
                          <span className="text-amber-800">Pending</span>
                        ) : (
                          <span className="text-emerald-800">Settled</span>
                        )}
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={5} className="py-3 text-center text-[#667085] italic text-[8pt]">
                      No supplier records recorded for the selected period
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {/* SECTION 03: MOST PURCHASED INVENTORY ITEMS */}
          <div className="print-avoid-break">
            <div className="flex items-center justify-between mb-1.5">
              <div className="flex items-center gap-2">
                <span
                  className="px-1.5 py-0.5 rounded text-[7pt] font-black uppercase text-white"
                  style={{ backgroundColor: '#142D4E' }}
                >
                  03
                </span>
                <h3 className="text-[9pt] font-extrabold uppercase tracking-wide" style={{ color: '#142D4E' }}>
                  Most Purchased Inventory Restock Items
                </h3>
              </div>
              <span className="text-[7pt] text-[#667085] font-semibold">Ranked by inward valuation</span>
            </div>

            <table className="w-full border-collapse border border-[#DCE3E8]">
              <thead>
                <tr style={{ backgroundColor: '#142D4E', color: '#FFFFFF' }}>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt] w-8">#</th>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt]">Product Description</th>
                  <th className="py-1 px-2 text-center font-bold text-[7.5pt] w-32">Units Inwarded</th>
                  <th className="py-1 px-2 text-right font-bold text-[7.5pt] w-36">Total Procurement Valuation</th>
                </tr>
              </thead>
              <tbody>
                {(purchases.tables?.mostPurchasedProducts || []).length > 0 ? (
                  purchases.tables.mostPurchasedProducts.slice(0, 8).map((p, idx) => (
                    <tr
                      key={idx}
                      className={idx % 2 === 1 ? 'bg-[#F8FAFC]' : 'bg-white'}
                      style={{ borderBottom: '1px solid #DCE3E8' }}
                    >
                      <td className="py-1 px-2 font-mono font-bold text-[#667085]">{idx + 1}</td>
                      <td className="py-1 px-2 font-bold text-[#202B38]">{p.name}</td>
                      <td className="py-1 px-2 text-center font-mono font-semibold text-[#667085]">
                        {(p.quantity || 0).toLocaleString('en-IN')}
                      </td>
                      <td className="py-1 px-2 text-right font-mono font-bold text-blue-900">
                        {formatInr(p.value)}
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={4} className="py-3 text-center text-[#667085] italic text-[8pt]">
                      No inward item purchases recorded
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {/* SECTION 04: OUTSTANDING SUPPLIER LIABILITIES */}
          <div className="print-avoid-break">
            <div className="flex items-center justify-between mb-1.5">
              <div className="flex items-center gap-2">
                <span
                  className="px-1.5 py-0.5 rounded text-[7pt] font-black uppercase text-white"
                  style={{ backgroundColor: '#142D4E' }}
                >
                  04
                </span>
                <h3 className="text-[9pt] font-extrabold uppercase tracking-wide" style={{ color: '#142D4E' }}>
                  Outstanding Vendor Payables & Liabilities
                </h3>
              </div>
              <span className="text-[7pt] text-rose-800 font-bold">Unsettled vendor vouchers</span>
            </div>

            <table className="w-full border-collapse border border-[#DCE3E8]">
              <thead>
                <tr style={{ backgroundColor: '#142D4E', color: '#FFFFFF' }}>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt] w-8">#</th>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt]">Supplier / Firm</th>
                  <th className="py-1 px-2 text-right font-bold text-[7.5pt] w-36">Total Purchased</th>
                  <th className="py-1 px-2 text-right font-bold text-[7.5pt] w-36">Balance Payable</th>
                </tr>
              </thead>
              <tbody>
                {(purchases.tables?.outstandingSuppliers || []).length > 0 ? (
                  purchases.tables.outstandingSuppliers.slice(0, 8).map((s, idx) => (
                    <tr
                      key={idx}
                      className={idx % 2 === 1 ? 'bg-[#F8FAFC]' : 'bg-white'}
                      style={{ borderBottom: '1px solid #DCE3E8' }}
                    >
                      <td className="py-1 px-2 font-mono font-bold text-[#667085]">{idx + 1}</td>
                      <td className="py-1 px-2 font-bold text-[#202B38]">{s.supplierName}</td>
                      <td className="py-1 px-2 text-right font-mono font-bold text-slate-700">
                        {formatInr(s.totalPurchased)}
                      </td>
                      <td className="py-1 px-2 text-right font-mono font-black text-rose-800">
                        {formatInr(s.balance)}
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={4} className="py-3 text-center text-[#667085] italic text-[8pt]">
                      No outstanding supplier payables recorded
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {/* SECTION 05: RECENT PURCHASE BILLS AUDIT TRAIL */}
          <div className="print-avoid-break">
            <div className="flex items-center justify-between mb-1.5">
              <div className="flex items-center gap-2">
                <span
                  className="px-1.5 py-0.5 rounded text-[7pt] font-black uppercase text-white"
                  style={{ backgroundColor: '#142D4E' }}
                >
                  05
                </span>
                <h3 className="text-[9pt] font-extrabold uppercase tracking-wide" style={{ color: '#142D4E' }}>
                  Recent Inward Purchase Bills Audit Trail
                </h3>
              </div>
              <span className="text-[7pt] text-[#667085] font-semibold">Latest procurement bills</span>
            </div>

            <table className="w-full border-collapse border border-[#DCE3E8]">
              <thead>
                <tr style={{ backgroundColor: '#142D4E', color: '#FFFFFF' }}>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt] w-32">Purchase Bill No</th>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt]">Supplier Party</th>
                  <th className="py-1 px-2 text-right font-bold text-[7.5pt] w-36">Bill Amount</th>
                  <th className="py-1 px-2 text-center font-bold text-[7.5pt] w-28">Status</th>
                </tr>
              </thead>
              <tbody>
                {(purchases.tables?.recentPurchases || []).length > 0 ? (
                  purchases.tables.recentPurchases.slice(0, 6).map((p, idx) => (
                    <tr
                      key={idx}
                      className={idx % 2 === 1 ? 'bg-[#F8FAFC]' : 'bg-white'}
                      style={{ borderBottom: '1px solid #DCE3E8' }}
                    >
                      <td className="py-1 px-2 font-mono font-bold text-[#142D4E]">{p.docNo}</td>
                      <td className="py-1 px-2 font-bold text-[#202B38]">{p.party || p.supplierName || 'General Supplier'}</td>
                      <td className="py-1 px-2 text-right font-mono font-bold text-blue-900">
                        {formatInr(p.amount)}
                      </td>
                      <td className="py-1 px-2 text-center text-[7pt] font-black uppercase text-blue-800">
                        {p.status || 'Verified'}
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={4} className="py-3 text-center text-[#667085] italic text-[8pt]">
                      No recent inward purchase vouchers found
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* TAB SPECIFIC SECTIONS: OVERALL_BUSINESS */}
      {/* ========================================================================= */}
      {activeTab === 'OVERALL_BUSINESS' && (
        <div className="space-y-4">
          {/* SECTION 01: EXECUTIVE FINANCIAL SUMMARY & P&L */}
          <div className="print-avoid-break">
            <div className="flex items-center gap-2 mb-1.5">
              <span
                className="px-1.5 py-0.5 rounded text-[7pt] font-black uppercase text-white"
                style={{ backgroundColor: '#142D4E' }}
              >
                01
              </span>
              <h3 className="text-[9pt] font-extrabold uppercase tracking-wide" style={{ color: '#142D4E' }}>
                Executive Balance & Commercial Health Matrix
              </h3>
            </div>

            {/* 5 Primary Executive KPI Cards */}
            <div className="grid grid-cols-5 gap-2 mb-2">
              <div
                className="p-2 rounded border"
                style={{ backgroundColor: '#F4F7F9', borderColor: '#DCE3E8', borderTop: '3px solid #07845B' }}
              >
                <span className="text-[6.5pt] font-extrabold uppercase block text-[#667085]">Gross Sales Turnover</span>
                <span className="text-[10pt] font-black font-mono block mt-0.5" style={{ color: '#07845B' }}>
                  {formatInr(overall.totalSales)}
                </span>
                <span className="text-[6pt] text-[#667085] font-medium block">Total invoiced sales</span>
              </div>

              <div
                className="p-2 rounded border"
                style={{ backgroundColor: '#F4F7F9', borderColor: '#DCE3E8', borderTop: '3px solid #2563EB' }}
              >
                <span className="text-[6.5pt] font-extrabold uppercase block text-[#667085]">Total Procurement</span>
                <span className="text-[10pt] font-black font-mono block mt-0.5 text-blue-900">
                  {formatInr(overall.totalPurchase)}
                </span>
                <span className="text-[6pt] text-[#667085] font-medium block">Total goods purchases</span>
              </div>

              <div
                className="p-2 rounded border"
                style={{ backgroundColor: '#F4F7F9', borderColor: '#DCE3E8', borderTop: '3px solid #07845B' }}
              >
                <span className="text-[6.5pt] font-extrabold uppercase block text-[#667085]">Realized Gross Profit</span>
                <span className="text-[10pt] font-black font-mono block mt-0.5 text-emerald-800">
                  {formatInr(overall.grossProfit)}
                </span>
                <span className="text-[6pt] text-[#667085] font-medium block">Margin: {overall.profitPct || 0}%</span>
              </div>

              <div
                className="p-2 rounded border"
                style={{ backgroundColor: '#F4F7F9', borderColor: '#DCE3E8', borderTop: '3px solid #D97706' }}
              >
                <span className="text-[6.5pt] font-extrabold uppercase block text-[#667085]">Physical Stock Assets</span>
                <span className="text-[10pt] font-black font-mono block mt-0.5 text-amber-900">
                  {formatInr(overall.currentStockValue ?? overall.inventoryValue)}
                </span>
                <span className="text-[6pt] text-[#667085] font-medium block">Current on-hand value</span>
              </div>

              <div
                className="p-2 rounded border"
                style={{ backgroundColor: '#F4F7F9', borderColor: '#DCE3E8', borderTop: '3px solid #142D4E' }}
              >
                <span className="text-[6.5pt] font-extrabold uppercase block text-[#667085]">Realized Cash Flow</span>
                <span className="text-[10pt] font-black font-mono block mt-0.5" style={{ color: '#142D4E' }}>
                  {formatInr(overall.cashCollection)}
                </span>
                <span className="text-[6pt] text-[#667085] font-medium block">Liquid realization</span>
              </div>
            </div>

            {/* Secondary Row (4 metrics) */}
            <div
              className="p-2 rounded border grid grid-cols-4 gap-2 text-center"
              style={{ backgroundColor: '#FFFFFF', borderColor: '#DCE3E8' }}
            >
              <div>
                <span className="text-[6.5pt] font-extrabold uppercase text-[#667085] block">Opening Stock Valuation</span>
                <span className="text-[8.5pt] font-black font-mono text-indigo-900 block mt-0.5">
                  {formatInr(overall.openingStockValue)}
                </span>
              </div>
              <div className="border-l border-[#DCE3E8]">
                <span className="text-[6.5pt] font-extrabold uppercase text-[#667085] block">Customer Receivables</span>
                <span className="text-[8.5pt] font-black font-mono text-purple-900 block mt-0.5">
                  {formatInr(overall.customerOutstanding || overall.customerDues)}
                </span>
              </div>
              <div className="border-l border-[#DCE3E8]">
                <span className="text-[6.5pt] font-extrabold uppercase text-[#667085] block">Supplier Payables</span>
                <span className="text-[8.5pt] font-black font-mono text-rose-800 block mt-0.5">
                  {formatInr(overall.supplierOutstanding || overall.supplierDues)}
                </span>
              </div>
              <div className="border-l border-[#DCE3E8]">
                <span className="text-[6.5pt] font-extrabold uppercase text-[#667085] block">Customer Advances</span>
                <span className="text-[8.5pt] font-black font-mono text-[#07845B] block mt-0.5">
                  {formatInr(overall.advanceCollections)}
                </span>
              </div>
            </div>
          </div>

          {/* SECTION 02: BUSINESS HEALTH & STRATEGIC OBSERVATIONS */}
          <div className="print-avoid-break">
            <div className="flex items-center justify-between mb-1.5">
              <div className="flex items-center gap-2">
                <span
                  className="px-1.5 py-0.5 rounded text-[7pt] font-black uppercase text-white"
                  style={{ backgroundColor: '#142D4E' }}
                >
                  02
                </span>
                <h3 className="text-[9pt] font-extrabold uppercase tracking-wide" style={{ color: '#142D4E' }}>
                  Business Health Index & Working Capital Position
                </h3>
              </div>
              <span className="text-[7pt] font-bold text-[#667085]">
                Score:{' '}
                <strong className="text-[#142D4E]">
                  {overall.businessHealth?.score ?? 85}/100 ({overall.businessHealth?.status || 'Good'})
                </strong>
              </span>
            </div>

            <div className="grid grid-cols-2 gap-2">
              {(overall.insights || []).slice(0, 4).map((ins, idx) => (
                <div
                  key={idx}
                  className="p-2 rounded border"
                  style={{
                    backgroundColor: ins.type === 'WARNING' ? '#FEF2F2' : '#F0FDF4',
                    borderColor: ins.type === 'WARNING' ? '#FECDD3' : '#BBF7D0',
                  }}
                >
                  <span
                    className="text-[6.5pt] font-black uppercase tracking-wider block"
                    style={{ color: ins.type === 'WARNING' ? '#BE123C' : '#15803D' }}
                  >
                    • {ins.title}
                  </span>
                  <p className="text-[7pt] text-[#202B38] font-medium leading-tight mt-0.5">
                    {ins.description}
                  </p>
                </div>
              ))}
            </div>
          </div>

          {/* SECTION 03: TOP PROFITABLE PRODUCTS */}
          <div className="print-avoid-break">
            <div className="flex items-center justify-between mb-1.5">
              <div className="flex items-center gap-2">
                <span
                  className="px-1.5 py-0.5 rounded text-[7pt] font-black uppercase text-white"
                  style={{ backgroundColor: '#142D4E' }}
                >
                  03
                </span>
                <h3 className="text-[9pt] font-extrabold uppercase tracking-wide" style={{ color: '#142D4E' }}>
                  Top Profitable Products & Margin Contribution
                </h3>
              </div>
              <span className="text-[7pt] text-[#667085] font-semibold">Ranked by net gross margin</span>
            </div>

            <table className="w-full border-collapse border border-[#DCE3E8]">
              <thead>
                <tr style={{ backgroundColor: '#142D4E', color: '#FFFFFF' }}>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt] w-8">#</th>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt]">Product Description</th>
                  <th className="py-1 px-2 text-right font-bold text-[7.5pt] w-36">Sales Turnover</th>
                  <th className="py-1 px-2 text-right font-bold text-[7.5pt] w-36">Realized Gross Profit</th>
                </tr>
              </thead>
              <tbody>
                {(overall.tables?.topProfitableProducts || []).length > 0 ? (
                  overall.tables.topProfitableProducts.slice(0, 8).map((p, idx) => (
                    <tr
                      key={idx}
                      className={idx % 2 === 1 ? 'bg-[#F8FAFC]' : 'bg-white'}
                      style={{ borderBottom: '1px solid #DCE3E8' }}
                    >
                      <td className="py-1 px-2 font-mono font-bold text-[#667085]">{idx + 1}</td>
                      <td className="py-1 px-2 font-bold text-[#202B38]">{p.name}</td>
                      <td className="py-1 px-2 text-right font-mono font-bold text-[#202B38]">
                        {formatInr(p.salesValue)}
                      </td>
                      <td className="py-1 px-2 text-right font-mono font-black" style={{ color: '#07845B' }}>
                        {formatInr(p.profit)}
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={4} className="py-3 text-center text-[#667085] italic text-[8pt]">
                      No profitability records available for the selected period
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {/* SECTION 04: OUTSTANDING CUSTOMER RECEIVABLES BREAKDOWN */}
          <div className="print-avoid-break">
            <div className="flex items-center justify-between mb-1.5">
              <div className="flex items-center gap-2">
                <span
                  className="px-1.5 py-0.5 rounded text-[7pt] font-black uppercase text-white"
                  style={{ backgroundColor: '#142D4E' }}
                >
                  04
                </span>
                <h3 className="text-[9pt] font-extrabold uppercase tracking-wide" style={{ color: '#142D4E' }}>
                  Critical Customer Receivables Ledger
                </h3>
              </div>
              <span className="text-[7pt] text-purple-900 font-bold">
                Total Outstanding: {formatInr(overall.totalCustomerDues || overall.customerOutstanding)}
              </span>
            </div>

            <table className="w-full border-collapse border border-[#DCE3E8]">
              <thead>
                <tr style={{ backgroundColor: '#142D4E', color: '#FFFFFF' }}>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt] w-8">#</th>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt]">Customer Account</th>
                  <th className="py-1 px-2 text-left font-bold text-[7.5pt] w-36">Mobile Phone</th>
                  <th className="py-1 px-2 text-center font-bold text-[7.5pt] w-28">Type</th>
                  <th className="py-1 px-2 text-right font-bold text-[7.5pt] w-36">Outstanding Due</th>
                </tr>
              </thead>
              <tbody>
                {(overall.customerReceivablesList || []).length > 0 ? (
                  overall.customerReceivablesList.slice(0, 8).map((c, idx) => (
                    <tr
                      key={idx}
                      className={idx % 2 === 1 ? 'bg-[#F8FAFC]' : 'bg-white'}
                      style={{ borderBottom: '1px solid #DCE3E8' }}
                    >
                      <td className="py-1 px-2 font-mono font-bold text-[#667085]">{idx + 1}</td>
                      <td className="py-1 px-2 font-bold text-[#202B38]">{c.name}</td>
                      <td className="py-1 px-2 font-mono text-[#667085]">{c.mobile || '-'}</td>
                      <td className="py-1 px-2 text-center text-[7pt] font-extrabold uppercase text-[#667085]">
                        {c.customerType || 'Customer'}
                      </td>
                      <td className="py-1 px-2 text-right font-mono font-black text-purple-950">
                        {formatInr(c.dues || c.totalDue)}
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={5} className="py-3 text-center text-[#667085] italic text-[8pt]">
                      No customers with due balances found
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* 4. COMPREHENSIVE TAX & GST SUMMARY MATRIX (DYNAMIC - REAL TRANSACTIONS ONLY) */}
      {/* ========================================================================= */}
      {hasTaxData && (
        <div className="mt-4 print-avoid-break">
          <div className="flex items-center justify-between mb-1.5">
            <div className="flex items-center gap-2">
              <span
                className="px-1.5 py-0.5 rounded text-[7pt] font-black uppercase text-white"
                style={{ backgroundColor: '#07845B' }}
              >
                TAX
              </span>
              <h3 className="text-[9pt] font-extrabold uppercase tracking-wide" style={{ color: '#142D4E' }}>
                Statutory Tax & GST Assessment Matrix
              </h3>
            </div>
            <span className="text-[7pt] text-[#667085] font-semibold">
              Based on actual recorded transaction vouchers ({gstHeadKeys.length === 3 ? 'Mixed CGST + SGST and IGST' : isIgst ? 'Inter-State IGST' : 'Intra-State CGST + SGST'}; indicative, verify with your CA)
            </span>
          </div>

          <table className="w-full border-collapse border border-[#DCE3E8]">
            <thead>
              <tr style={{ backgroundColor: '#F4F7F9', color: '#142D4E', borderBottom: '2px solid #DCE3E8' }}>
                <th className="py-1 px-2 text-left font-black text-[7.5pt]">Commercial Stream</th>
                <th className="py-1 px-2 text-right font-black text-[7.5pt] w-32">Taxable Base (₹)</th>
                {gstHeadKeys.map((k) => (
                  <th key={k} className="py-1 px-2 text-right font-black text-[7.5pt] w-24">{k.toUpperCase()} (₹)</th>
                ))}
                <th className="py-1 px-2 text-right font-black text-[7.5pt] w-32">Total Tax (₹)</th>
                <th className="py-1 px-2 text-right font-black text-[7.5pt] w-36">Gross Invoiced (₹)</th>
              </tr>
            </thead>
            <tbody>
              {/* Sales Output Tax Row */}
              {hasSalesTax && (
                <tr className="bg-white" style={{ borderBottom: '1px solid #DCE3E8' }}>
                  <td className="py-1 px-2 font-bold text-[#202B38]">Output Tax on Sales Invoices (net of credit notes)</td>
                  <td className="py-1 px-2 text-right font-mono font-medium">{formatInr(salesTax.taxableAmount)}</td>
                  {gstHeadKeys.map((k) => (
                    <td key={k} className="py-1 px-2 text-right font-mono text-[#667085]">{formatInr(salesTax[k])}</td>
                  ))}
                  <td className="py-1 px-2 text-right font-mono font-bold text-[#07845B]">{formatInr(salesTax.totalTax)}</td>
                  <td className="py-1 px-2 text-right font-mono font-black" style={{ color: '#142D4E' }}>
                    {formatInr(salesTax.grossAmount)}
                  </td>
                </tr>
              )}

              {/* Purchase ITC Row */}
              {hasPurchaseTax && (
                <tr className="bg-[#F8FAFC]" style={{ borderBottom: '1px solid #DCE3E8' }}>
                  <td className="py-1 px-2 font-bold text-[#202B38]">Input Tax Credit (ITC) on Purchase Bills (net of supplier returns)</td>
                  <td className="py-1 px-2 text-right font-mono font-medium">{formatInr(purchaseTax.taxableAmount)}</td>
                  {gstHeadKeys.map((k) => (
                    <td key={k} className="py-1 px-2 text-right font-mono text-[#667085]">{formatInr(purchaseTax[k])}</td>
                  ))}
                  <td className="py-1 px-2 text-right font-mono font-bold text-blue-800">{formatInr(purchaseTax.totalTax)}</td>
                  <td className="py-1 px-2 text-right font-mono font-black text-blue-950">
                    {formatInr(purchaseTax.grossAmount)}
                  </td>
                </tr>
              )}

              {/* Summary / Settlement Row */}
              <tr className="bg-emerald-50/40" style={{ borderBottom: '2px solid #07845B' }}>
                <td className="py-1.5 px-2 font-black text-[#142D4E] uppercase">
                  {hasSalesTax && hasPurchaseTax
                    ? 'Indicative Net Tax Liability / (Credit Balance)'
                    : hasSalesTax
                    ? 'Net Output Tax Liability Payable'
                    : 'Total Input Tax Credit (ITC) Available'}
                </td>
                <td className="py-1.5 px-2 text-right font-mono font-bold text-[#667085]">-</td>
                {gstHeadKeys.map((k) => (
                  <td key={k} className="py-1.5 px-2 text-right font-mono font-bold text-[#667085]">-</td>
                ))}
                <td className="py-1.5 px-2 text-right font-mono font-black text-emerald-900" colSpan={2}>
                  {hasSalesTax && hasPurchaseTax ? (
                    netTaxLiability > 0 ? (
                      <span>Net Tax Payable: {formatInr(netTaxLiability)}</span>
                    ) : itcSurplus > 0 ? (
                      <span className="text-blue-900">Input Credit Surplus: {formatInr(itcSurplus)}</span>
                    ) : (
                      <span>Net Tax Balanced (₹ 0)</span>
                    )
                  ) : hasSalesTax ? (
                    <span>Net Tax Payable: {formatInr(salesTax.totalTax)}</span>
                  ) : (
                    <span className="text-blue-900">ITC Available: {formatInr(purchaseTax.totalTax)}</span>
                  )}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      )}

      {/* ========================================================================= */}
      {/* 5. VERIFICATION & SIGNATORY SECTION */}
      {/* ========================================================================= */}
      <div className="mt-5 pt-3 border-t-2 border-[#DCE3E8] print-avoid-break">
        <p className="text-[7pt] text-[#667085] italic leading-tight mb-4">
          Statutory Notice: This is an official, computer-generated business intelligence audit statement produced by
          VEDIXA ERP. All revenue, procurement figures, client ledger balances, and physical stock valuations are computed
          directly from digitized vouchers in the system. Verify all physical balances against store stock registers.
        </p>

        <div className="grid grid-cols-3 gap-6 pt-3 text-center">
          <div>
            <div className="border-b border-[#202B38] pb-8 mb-1"></div>
            <span className="text-[7.5pt] font-extrabold uppercase text-[#142D4E] block">Prepared By</span>
            <span className="text-[6.5pt] text-[#667085] block">Accountant / Operator</span>
          </div>

          <div>
            <div className="border-b border-[#202B38] pb-8 mb-1"></div>
            <span className="text-[7.5pt] font-extrabold uppercase text-[#142D4E] block">Verified By</span>
            <span className="text-[6.5pt] text-[#667085] block">Store / Operations Manager</span>
          </div>

          <div>
            <div className="border-b border-[#202B38] pb-8 mb-1"></div>
            <span className="text-[7.5pt] font-extrabold uppercase text-[#142D4E] block">Authorized Signatory</span>
            <span className="text-[6.5pt] text-[#667085] block">Proprietor / Partner (With Stamp)</span>
          </div>
        </div>
      </div>

      {/* ========================================================================= */}
      {/* 6. CORPORATE FOOTER */}
      {/* ========================================================================= */}
      <div className="mt-4 pt-2 border-t border-[#DCE3E8] flex items-center justify-between text-[7pt] text-[#667085]">
        <span>
          VEDIXA ERP • Enterprise Agri-Business Intelligence System • Confidential Business Document
        </span>
        <span>
          Printed: {dateFormatted} {timeFormatted}
        </span>
      </div>
    </div>
  );
}

