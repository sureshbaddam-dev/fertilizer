import vedixaLogoImg from '../../assets/vedixa_logo.webp';

/**
 * Dedicated Print Component for Customer Master List.
 * Renders an A4 print-optimized document with repeated table headers across pages,
 * shop branding, dynamic summary indicators, and full table matrix.
 *
 * Hidden on screen (hidden), active during browser native printing (print:block).
 */
export default function PrintableCustomerList({
  customers = [],
  shopSettings = {},
  summary = {},
  searchQuery = '',
}) {
  const shopName = (
    shopSettings?.shopName ||
    shopSettings?.businessName ||
    shopSettings?.name ||
    'Agri Solutions Store'
  ).trim();

  const address = (shopSettings?.address || '').trim();
  const phone = (
    shopSettings?.mobile ||
    shopSettings?.phone ||
    shopSettings?.whatsappNumber ||
    ''
  ).trim();
  const gstin = (shopSettings?.gstNumber || shopSettings?.gstin || '').trim();
  const email = (shopSettings?.email || '').trim();
  const logoUrl = shopSettings?.logoUrl || shopSettings?.shopLogo || '';

  const now = new Date();
  const dateFormatted = now.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
  const timeFormatted = now.toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });

  const contactParts = [];
  if (phone) contactParts.push(`Phone: ${phone}`);
  if (gstin && gstin !== '-') contactParts.push(`GSTIN: ${gstin}`);
  if (email) contactParts.push(`Email: ${email}`);

  let grandPurchases = 0;
  let grandPaid = 0;
  let grandDue = 0;

  customers.forEach((c) => {
    grandPurchases += Number(c.totalPurchases || 0);
    grandPaid += Number(c.totalPaid || 0);
    grandDue += Number(c.outstandingBalance || 0);
  });

  const dueCount =
    summary.customersWithDue !== undefined
      ? summary.customersWithDue
      : customers.filter((c) => Number(c.outstandingBalance || 0) > 0).length;

  const formatCurr = (val) =>
    `₹ ${Math.round(Number(val || 0)).toLocaleString('en-IN', {
      minimumFractionDigits: 0,
      maximumFractionDigits: 0,
    })}`;

  return (
    <div className="printable-customer-list-document customer-list-print hidden print:block bg-white text-black p-0 m-0 font-sans">
      {/* 1. TOP HEADER: SHOP DETAILS & OFFICIAL VEDIXA BRANDING */}
      <div className="flex items-start justify-between border-b-2 border-[#047857] pb-2.5 mb-3">
        {/* Top-Left: Logged-in Shop Details */}
        <div className="flex items-center gap-3">
          {logoUrl && (
            <img
              src={logoUrl}
              alt="Shop Logo"
              className="h-11 w-auto object-contain"
            />
          )}
          <div>
            <h1 className="text-lg font-black text-[#047857] uppercase tracking-tight">
              {shopName}
            </h1>
            {address && (
              <p className="text-[9.5px] text-gray-700 font-medium leading-tight">
                {address}
              </p>
            )}
            {contactParts.length > 0 && (
              <p className="text-[9.5px] text-gray-700 font-medium leading-tight">
                {contactParts.join(' | ')}
              </p>
            )}
          </div>
        </div>

        {/* Top-Right: Official VEDIXA Branding */}
        <div className="flex flex-col items-center justify-center shrink-0 text-center">
          <img
            src={vedixaLogoImg}
            alt="VEDIXA"
            className="h-9 w-auto object-contain select-none"
          />
          <span className="text-[9px] font-black text-[#047857] tracking-wider uppercase mt-0.5">
            VEDIXA
          </span>
        </div>
      </div>

      {/* 2. REPORT TITLE & DYNAMIC SUMMARY METRIC BAR */}
      <div className="mb-3 space-y-1.5">
        <div className="flex items-baseline justify-between">
          <div>
            <h2 className="text-sm font-extrabold text-gray-900 uppercase tracking-wide">
              Customer Master List Report
            </h2>
            <p className="text-[9.5px] text-gray-500">
              Generated: {dateFormatted} at {timeFormatted}
              {searchQuery.trim() ? ` | Filter: "${searchQuery.trim()}"` : ''}
            </p>
          </div>
        </div>

        {/* Dynamic Summary Bar */}
        <div className="bg-gray-100 rounded border border-gray-200 px-3 py-1.5 flex items-center justify-between text-[10px] font-bold text-gray-800">
          <span>Total Customers: {customers.length}</span>
          <span>Customers with Due: {dueCount}</span>
          <span className="text-red-700">
            Total Outstanding Due: {formatCurr(grandDue || summary.totalOutstanding || 0)}
          </span>
        </div>
      </div>

      {/* 3. CUSTOMER DATA TABLE WITH MULTI-PAGE REPEATED HEADERS */}
      <table className="w-full border-collapse text-[9.5px]" style={{ width: '100%', borderCollapse: 'collapse' }}>
        <thead style={{ display: 'table-header-group' }}>
          <tr className="bg-[#047857] text-white">
            <th className="py-1.5 px-2 text-center w-8 border border-emerald-800">#</th>
            <th className="py-1.5 px-2.5 text-left border border-emerald-800">Customer Name</th>
            <th className="py-1.5 px-2 text-center border border-emerald-800 whitespace-nowrap">Mobile Number</th>
            <th className="py-1.5 px-2.5 text-left border border-emerald-800">Village / Area</th>
            <th className="py-1.5 px-2 text-right border border-emerald-800 whitespace-nowrap">Total Purchases</th>
            <th className="py-1.5 px-2 text-right border border-emerald-800 whitespace-nowrap">Total Paid</th>
            <th className="py-1.5 px-2 text-right border border-emerald-800 whitespace-nowrap">Due / Outstanding</th>
          </tr>
        </thead>
        <tbody style={{ display: 'table-row-group' }}>
          {customers.length === 0 ? (
            <tr>
              <td
                colSpan="7"
                className="py-8 text-center text-gray-500 italic border border-gray-200"
              >
                No customer records found matching your search criteria.
              </td>
            </tr>
          ) : (
            customers.map((c, i) => {
              const purchases = Number(c.totalPurchases || 0);
              const paid = Number(c.totalPaid || 0);
              const due = Number(c.outstandingBalance || 0);
              const rowBg = i % 2 === 1 ? 'bg-gray-50' : 'bg-white';
              const villageArea = c.village || c.address || '-';

              return (
                <tr
                  key={c._id || i}
                  className={`${rowBg} border-b border-gray-200`}
                  style={{ pageBreakInside: 'avoid', breakInside: 'avoid' }}
                >
                  <td className="py-1 px-2 text-center text-gray-600 border border-gray-200 font-mono">
                    {i + 1}
                  </td>
                  <td className="py-1 px-2.5 font-bold text-gray-900 border border-gray-200">
                    {c.name || 'Customer'}
                  </td>
                  <td className="py-1 px-2 text-center font-mono text-gray-700 border border-gray-200">
                    {c.mobile || '-'}
                  </td>
                  <td className="py-1 px-2.5 text-gray-700 border border-gray-200">
                    {villageArea}
                  </td>
                  <td className="py-1 px-2 text-right text-gray-900 border border-gray-200 font-medium">
                    {formatCurr(purchases)}
                  </td>
                  <td className="py-1 px-2 text-right text-gray-900 border border-gray-200 font-medium">
                    {formatCurr(paid)}
                  </td>
                  <td
                    className={`py-1 px-2 text-right border border-gray-200 font-bold ${
                      due > 0 ? 'text-red-700' : 'text-gray-900'
                    }`}
                  >
                    {formatCurr(due)}
                  </td>
                </tr>
              );
            })
          )}
        </tbody>
        {customers.length > 0 && (
          <tfoot style={{ display: 'table-footer-group' }}>
            <tr
              className="bg-emerald-50/90 font-bold text-[#047857] border-t-2 border-b border-[#047857]"
              style={{ pageBreakInside: 'avoid', breakInside: 'avoid' }}
            >
              <td
                colSpan="4"
                className="py-1.5 px-2.5 text-center border border-emerald-300 uppercase tracking-wide"
              >
                Grand Total ({customers.length} Customers)
              </td>
              <td className="py-1.5 px-2 text-right border border-emerald-300 font-extrabold">
                {formatCurr(grandPurchases)}
              </td>
              <td className="py-1.5 px-2 text-right border border-emerald-300 font-extrabold">
                {formatCurr(grandPaid)}
              </td>
              <td className="py-1.5 px-2 text-right border border-emerald-300 font-extrabold text-red-700">
                {formatCurr(grandDue)}
              </td>
            </tr>
          </tfoot>
        )}
      </table>

      {/* 4. FOOTER NOTE */}
      <div className="mt-4 pt-2 border-t border-gray-200 flex items-center justify-between text-[8px] text-gray-500">
        <span>VEDIXA ERP - Official Customer Master List Record</span>
        <span>Generated on {dateFormatted} | Confidential - Internal Business Use Only</span>
      </div>
    </div>
  );
}

