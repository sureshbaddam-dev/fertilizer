import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Receipt, ArrowDownCircle, ArrowUpCircle, RotateCcw, Undo2, Scale, AlertTriangle, FileText, RefreshCw, Info, Printer, Download } from 'lucide-react';
import { reportsService } from '../../services/reportsService';
import { getSafeErrorMessage } from '../../utils/apiError';
import { useSettings } from '../../contexts/SettingsContext';
import { toast } from '../../contexts/ToastContext';
import { useT } from '../../i18n';
import { buildGstReportDocument, dateLabel, hasGstData, rateLabel, rupees } from '../../utils/gstReportDocument';
import GstReportPrintDocument from './GstReportPrintDocument';

const PERIODS = [
  { value: 'LAST_MONTH', label: 'Last Month' },
  { value: 'THIS_MONTH', label: 'This Month' },
  { value: 'THIS_FINANCIAL_YEAR', label: 'This Financial Year (Apr–Mar)' },
  { value: 'CUSTOM', label: 'Custom Date Range' },
];

const isValidDay = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v || '');

const HEAD_COLUMNS = [
  { key: 'taxableAmount', label: 'Taxable Value' },
  { key: 'cgst', label: 'CGST' },
  { key: 'sgst', label: 'SGST' },
  { key: 'igst', label: 'IGST' },
  { key: 'totalTax', label: 'Total GST' },
];

function HeadsTable({ caption, rows }) {
  return (
    <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs overflow-hidden">
      <h3 className="px-4 py-3 text-xs font-extrabold text-slate-800 uppercase tracking-wider border-b border-slate-100">{caption}</h3>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs border-collapse">
          <thead className="bg-slate-50 text-slate-500 font-bold">
            <tr>
              <th className="px-4 py-2">Particulars</th>
              <th className="px-4 py-2 text-right">Docs</th>
              {HEAD_COLUMNS.map((c) => <th key={c.key} className="px-4 py-2 text-right">{c.label}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.label} className={`border-t border-slate-100 ${row.strong ? 'font-extrabold bg-emerald-50/40' : 'font-semibold'}`}>
                <td className="px-4 py-2 text-slate-700">{row.label}</td>
                <td className="px-4 py-2 text-right text-slate-500">{row.count ?? ''}</td>
                {HEAD_COLUMNS.map((c) => (
                  <td key={c.key} className="px-4 py-2 text-right font-mono whitespace-nowrap">{rupees(row.values?.[c.key])}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function RateTable({ caption, rows, returnsLabel }) {
  return (
    <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs overflow-hidden">
      <h3 className="px-4 py-3 text-xs font-extrabold text-slate-800 uppercase tracking-wider border-b border-slate-100">{caption}</h3>
      {rows.length === 0 ? (
        <p className="px-4 py-6 text-xs text-slate-500 text-center">No documents in this period.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead className="bg-slate-50 text-slate-500 font-bold">
              <tr>
                <th className="px-4 py-2">GST Rate</th>
                {HEAD_COLUMNS.map((c) => <th key={c.key} className="px-4 py-2 text-right">{c.label} (net)</th>)}
                <th className="px-4 py-2 text-right">{returnsLabel}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={String(row.rate)} className="border-t border-slate-100 font-semibold">
                  <td className={`px-4 py-2 ${row.rateRecorded ? 'text-slate-700' : 'text-amber-700'}`}>{rateLabel(row.rate)}</td>
                  {HEAD_COLUMNS.map((c) => <td key={c.key} className="px-4 py-2 text-right font-mono whitespace-nowrap">{rupees(row.net?.[c.key])}</td>)}
                  <td className="px-4 py-2 text-right font-mono whitespace-nowrap text-slate-500">{rupees(row.returns?.totalTax)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function SummaryCard({ icon: Icon, title, amount, tone, children }) {
  return (
    <div className="bg-white p-4 rounded-2xl border border-slate-200/90 shadow-xs space-y-2">
      <div className="flex items-center gap-2 text-[11px] font-extrabold text-slate-500 uppercase tracking-wider">
        <Icon className={`w-4 h-4 ${tone}`} />
        <span>{title}</span>
      </div>
      <p className={`text-lg font-extrabold font-mono ${tone}`}>{amount}</p>
      <div className="text-[11px] text-slate-500 font-semibold space-y-0.5">{children}</div>
    </div>
  );
}

const HeadsLine = ({ v }) => (
  <p>CGST {rupees(v?.cgst)} · SGST {rupees(v?.sgst)} · IGST {rupees(v?.igst)}</p>
);

export default function GstReportsPanel() {
  const t = useT();
  const { settings } = useSettings();
  const [period, setPeriod] = useState('LAST_MONTH');
  const [printModel, setPrintModel] = useState(null);
  const [isPreparingPdf, setIsPreparingPdf] = useState(false);
  const [custom, setCustom] = useState({ startDate: '', endDate: '' });
  const [applied, setApplied] = useState({ period: 'LAST_MONTH' });

  const customReady = isValidDay(custom.startDate) && isValidDay(custom.endDate) && custom.startDate <= custom.endDate;

  const choosePeriod = (value) => {
    setPeriod(value);
    if (value !== 'CUSTOM') setApplied({ period: value });
  };

  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: ['reports-gst', applied],
    queryFn: () => reportsService.getGstReport(applied),
    staleTime: 60 * 1000,
  });
  const report = data?.data || data;

  const out = report?.outputTax;
  const inp = report?.inputTax;
  const net = report?.netSummary;
  const docs = report?.documents;
  const quality = report?.dataQuality || {};
  const fallbackTotal = Object.values(quality).reduce((s, n) => s + Number(n || 0), 0);
  const isEmpty = report && !hasGstData(report);
  const canExport = Boolean(report?.period) && !isError && !isFetching;

  const buildModel = () => buildGstReportDocument(report, { shopName: settings?.shopName, gstNumber: settings?.gstNumber }, new Date());

  const handlePrint = () => {
    if (!canExport) return;
    setPrintModel(buildModel());
  };

  // Print once the print document for this report is on the page; tidy up when printing ends
  useEffect(() => {
    if (!printModel) return undefined;
    const body = document.body;
    const finish = () => {
      body.classList.remove('printing-gst-report');
      setPrintModel(null);
    };
    window.addEventListener('afterprint', finish, { once: true });
    body.classList.add('printing-gst-report');
    const id = window.setTimeout(() => window.print(), 50);
    return () => {
      window.clearTimeout(id);
      window.removeEventListener('afterprint', finish);
      body.classList.remove('printing-gst-report');
    };
  }, [printModel]);

  const handleDownloadPdf = async () => {
    if (!canExport || isPreparingPdf) return;
    setIsPreparingPdf(true);
    try {
      const { downloadGstReportPdf } = await import('../../utils/gstReportPdf');
      await downloadGstReportPdf(buildModel());
    } catch (err) {
      toast.error('The GST PDF could not be created', { description: getSafeErrorMessage(err, '') });
    } finally {
      setIsPreparingPdf(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Period filter */}
      <div className="bg-white p-4 sm:p-5 rounded-2xl border border-slate-200/90 shadow-xs space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-end gap-3">
          <div className="space-y-1">
            <label htmlFor="gst-period" className="block text-[10px] font-bold text-slate-500">{t('gst.period')}</label>
            <select
              id="gst-period"
              value={period}
              onChange={(e) => choosePeriod(e.target.value)}
              className="w-full lg:w-64 bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs font-semibold focus:outline-none focus:border-[#047857]"
            >
              {PERIODS.map((p) => <option key={p.value} value={p.value}>{p.label}</option>)}
            </select>
          </div>
          {period === 'CUSTOM' && (
            <>
              <div className="space-y-1">
                <label htmlFor="gst-from" className="block text-[10px] font-bold text-slate-500">From Date</label>
                <input id="gst-from" type="date" value={custom.startDate} onChange={(e) => setCustom((c) => ({ ...c, startDate: e.target.value }))}
                  className="bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs font-semibold focus:outline-none focus:border-[#047857]" />
              </div>
              <div className="space-y-1">
                <label htmlFor="gst-to" className="block text-[10px] font-bold text-slate-500">To Date</label>
                <input id="gst-to" type="date" value={custom.endDate} onChange={(e) => setCustom((c) => ({ ...c, endDate: e.target.value }))}
                  className="bg-white border border-slate-200 rounded-lg px-2.5 py-1.5 text-xs font-semibold focus:outline-none focus:border-[#047857]" />
              </div>
              <button
                type="button"
                disabled={!customReady}
                onClick={() => setApplied({ period: 'CUSTOM', ...custom })}
                className="px-4 py-1.5 rounded-lg bg-[#047857] text-white text-xs font-bold disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
              >
                {t('gst.showReport')}
              </button>
            </>
          )}
          {report?.period && (
            <p className="lg:ml-auto text-xs font-bold text-slate-600">
              Period: {dateLabel(report.period.startDate)} – {dateLabel(report.period.endDate)}
              {isFetching && !isLoading && <span className="ml-2 text-slate-400 font-semibold">updating…</span>}
            </p>
          )}
          <div className={`flex items-center gap-2 ${report?.period ? '' : 'lg:ml-auto'}`}>
            <button
              type="button"
              onClick={handlePrint}
              disabled={!canExport}
              className="px-3 py-1.5 bg-white hover:bg-slate-50 text-slate-700 border border-slate-200 rounded-xl font-bold text-xs cursor-pointer transition-colors flex items-center gap-1.5 shadow-2xs disabled:opacity-40 disabled:cursor-not-allowed"
              data-testid="gst-print"
            >
              <Printer className="w-3.5 h-3.5 text-slate-600" />
              <span>{t('gst.print')}</span>
            </button>
            <button
              type="button"
              onClick={handleDownloadPdf}
              disabled={!canExport || isPreparingPdf}
              className="px-3 py-1.5 bg-[#047857] hover:bg-[#036448] text-white rounded-xl font-bold text-xs cursor-pointer transition-colors flex items-center gap-1.5 shadow-2xs disabled:opacity-40 disabled:cursor-not-allowed"
              data-testid="gst-download-pdf"
            >
              <Download className="w-3.5 h-3.5" />
              <span>{isPreparingPdf ? t('gst.preparingPdf') : t('gst.downloadPdf')}</span>
            </button>
          </div>
        </div>
        {period === 'CUSTOM' && !customReady && (custom.startDate || custom.endDate) && (
          <p className="text-[11px] text-amber-700 font-semibold">Choose a start date on or before the end date.</p>
        )}
      </div>

      {/* Disclaimer */}
      <div className="flex gap-2 p-3 rounded-xl border border-amber-200 bg-amber-50 text-amber-800 text-xs font-semibold">
        <Info className="w-4 h-4 shrink-0 mt-0.5" />
        <p>
          These GST figures are worked out from your saved invoices, credit notes, purchase bills and supplier returns, for review.
          They are <strong>not a GSTR-1 or GSTR-3B return</strong>, and the net GST figure is <strong>indicative</strong>: it does not apply the
          GST set-off rules. Please have them verified by your CA before filing.
        </p>
      </div>

      {isLoading && (
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-3" aria-busy="true" aria-label="Loading GST report">
          {[0, 1, 2, 3, 4].map((i) => <div key={i} className="h-28 rounded-2xl bg-slate-100 animate-pulse" />)}
        </div>
      )}

      {isError && (
        <div role="alert" className="flex items-center justify-between gap-3 p-3 rounded-xl border border-red-200 bg-red-50 text-red-700 text-xs font-semibold">
          <span>The GST report could not be loaded: {getSafeErrorMessage(error, 'please try again.')}</span>
          <button type="button" onClick={() => refetch()} className="px-3 py-1 rounded-lg bg-white border border-red-200 font-bold cursor-pointer flex items-center gap-1">
            <RefreshCw className="w-3 h-3" /> Retry
          </button>
        </div>
      )}

      {report && !isError && isEmpty && (
        <div className="bg-white p-8 rounded-2xl border border-slate-200/90 text-center space-y-2">
          <Receipt className="w-8 h-8 mx-auto text-slate-300" />
          <p className="text-sm font-bold text-slate-700">No GST documents in this period</p>
          <p className="text-xs text-slate-500">There are no sales invoices, credit notes, purchase bills or supplier returns between these dates.</p>
        </div>
      )}

      {report && !isError && !isEmpty && (
        <>
          {/* Summary cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-3">
            <SummaryCard icon={ArrowUpCircle} title="Output GST (net)" amount={rupees(out.net.totalTax)} tone="text-emerald-700">
              <HeadsLine v={out.net} />
              <p>Sales invoices: {out.documents.count}</p>
            </SummaryCard>
            <SummaryCard icon={ArrowDownCircle} title="Input GST / ITC (net)" amount={rupees(inp.net.totalTax)} tone="text-blue-700">
              <HeadsLine v={inp.net} />
              <p>Purchase bills: {inp.documents.count}</p>
            </SummaryCard>
            <SummaryCard icon={RotateCcw} title="Credit Notes" amount={rupees(out.returns.totalTax)} tone="text-rose-700">
              <p>{out.returns.count} credit note(s), GST reversed</p>
              <p>Taxable value {rupees(out.returns.taxableAmount)}</p>
            </SummaryCard>
            <SummaryCard icon={Undo2} title="Supplier Returns" amount={rupees(inp.returns.totalTax)} tone="text-orange-700">
              <p>{inp.returns.count} return(s), input GST reversed</p>
              <p>Taxable value {rupees(inp.returns.taxableAmount)}</p>
            </SummaryCard>
            <SummaryCard
              icon={Scale}
              title="Net GST (indicative)"
              amount={net.indicativePayable > 0 ? rupees(net.indicativePayable) : rupees(net.indicativeCredit)}
              tone={net.indicativePayable > 0 ? 'text-purple-700' : 'text-slate-700'}
            >
              <p>{net.indicativePayable > 0 ? 'Output GST is higher than input GST' : net.indicativeCredit > 0 ? 'Input GST is higher than output GST' : 'Output and input GST are equal'}</p>
              <p className="text-amber-700">Indicative only — set-off rules not applied</p>
            </SummaryCard>
          </div>

          <HeadsTable
            caption="1. Sales — Output GST"
            rows={[
              { label: 'Sales invoices (excluding cancelled)', count: out.documents.count, values: out.documents },
              { label: 'Less: credit notes (sales returns)', count: out.returns.count, values: out.returns },
              { label: 'Net output GST', values: out.net, strong: true },
            ]}
          />
          <HeadsTable
            caption="2. Purchases — Input GST / Input Tax Credit"
            rows={[
              { label: 'Purchase bills', count: inp.documents.count, values: inp.documents },
              { label: 'Less: supplier returns', count: inp.returns.count, values: inp.returns },
              { label: 'Net input GST', values: inp.net, strong: true },
            ]}
          />

          {/* Net GST summary by head */}
          <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs overflow-hidden">
            <h3 className="px-4 py-3 text-xs font-extrabold text-slate-800 uppercase tracking-wider border-b border-slate-100">3. Net GST Summary (indicative)</h3>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead className="bg-slate-50 text-slate-500 font-bold">
                  <tr>
                    <th className="px-4 py-2">Particulars</th>
                    {HEAD_COLUMNS.slice(1).map((c) => <th key={c.key} className="px-4 py-2 text-right">{c.label}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {[
                    { label: 'Net output GST', v: out.net },
                    { label: 'Less: net input GST', v: inp.net },
                    { label: 'Difference (output − input)', v: net.byHead, strong: true },
                  ].map((row) => (
                    <tr key={row.label} className={`border-t border-slate-100 ${row.strong ? 'font-extrabold bg-purple-50/40' : 'font-semibold'}`}>
                      <td className="px-4 py-2 text-slate-700">{row.label}</td>
                      {HEAD_COLUMNS.slice(1).map((c) => <td key={c.key} className="px-4 py-2 text-right font-mono whitespace-nowrap">{rupees(row.v?.[c.key])}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="px-4 py-2 text-[11px] text-slate-500 font-semibold border-t border-slate-100">
              A negative figure means more input GST than output GST for that head. The actual GST payable depends on the set-off order
              (IGST, CGST, SGST) and on any balance carried forward — confirm with your CA.
            </p>
          </div>

          <RateTable caption="4. Rate-wise Sales GST (net of credit notes)" rows={report.rateWise.sales} returnsLabel="Credit-note GST deducted" />
          <RateTable caption="5. Rate-wise Purchase GST (net of supplier returns)" rows={report.rateWise.purchases} returnsLabel="Supplier-return GST deducted" />

          {/* Document summaries */}
          <div className="bg-white rounded-2xl border border-slate-200/90 shadow-xs overflow-hidden">
            <h3 className="px-4 py-3 text-xs font-extrabold text-slate-800 uppercase tracking-wider border-b border-slate-100 flex items-center gap-1.5">
              <FileText className="w-4 h-4 text-slate-500" /> 6. GST Document Summary
            </h3>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead className="bg-slate-50 text-slate-500 font-bold">
                  <tr>
                    <th className="px-4 py-2">Document</th>
                    <th className="px-4 py-2">Serial From</th>
                    <th className="px-4 py-2">Serial To</th>
                    <th className="px-4 py-2 text-right">Total</th>
                    <th className="px-4 py-2 text-right">Cancelled</th>
                    <th className="px-4 py-2 text-right">Net / With GST</th>
                  </tr>
                </thead>
                <tbody className="font-semibold">
                  <tr className="border-t border-slate-100">
                    <td className="px-4 py-2">Sales invoices</td>
                    <td className="px-4 py-2 font-mono">{docs.salesInvoices.fromNumber || '—'}</td>
                    <td className="px-4 py-2 font-mono">{docs.salesInvoices.toNumber || '—'}</td>
                    <td className="px-4 py-2 text-right">{docs.salesInvoices.totalIssued}</td>
                    <td className="px-4 py-2 text-right">{docs.salesInvoices.cancelledCount}</td>
                    <td className="px-4 py-2 text-right">{docs.salesInvoices.netIssued} net</td>
                  </tr>
                  <tr className="border-t border-slate-100">
                    <td className="px-4 py-2">Credit notes (sales returns)</td>
                    <td className="px-4 py-2 font-mono">{docs.creditNotes.fromNumber || '—'}</td>
                    <td className="px-4 py-2 font-mono">{docs.creditNotes.toNumber || '—'}</td>
                    <td className="px-4 py-2 text-right">{docs.creditNotes.count}</td>
                    <td className="px-4 py-2 text-right">—</td>
                    <td className="px-4 py-2 text-right">—</td>
                  </tr>
                  <tr className="border-t border-slate-100">
                    <td className="px-4 py-2">Purchase bills</td>
                    <td className="px-4 py-2 text-slate-400" colSpan={2}>Supplier's own numbering</td>
                    <td className="px-4 py-2 text-right">{docs.purchaseBills.count}</td>
                    <td className="px-4 py-2 text-right">—</td>
                    <td className="px-4 py-2 text-right">{docs.purchaseBills.withGstCount} with GST</td>
                  </tr>
                  <tr className="border-t border-slate-100">
                    <td className="px-4 py-2">Supplier returns (debit notes)</td>
                    <td className="px-4 py-2 font-mono">{docs.supplierReturns.fromNumber || '—'}</td>
                    <td className="px-4 py-2 font-mono">{docs.supplierReturns.toNumber || '—'}</td>
                    <td className="px-4 py-2 text-right">{docs.supplierReturns.count}</td>
                    <td className="px-4 py-2 text-right">—</td>
                    <td className="px-4 py-2 text-right">{docs.supplierReturns.withGstCount} with GST</td>
                  </tr>
                </tbody>
              </table>
            </div>
            {docs.salesInvoices.cancelledInvoices?.length > 0 && (
              <details className="border-t border-slate-100 px-4 py-2 text-xs">
                <summary className="cursor-pointer font-bold text-slate-700">Cancelled invoices ({docs.salesInvoices.cancelledCount})</summary>
                <ul className="mt-2 space-y-1 text-slate-600">
                  {docs.salesInvoices.cancelledInvoices.map((inv) => (
                    <li key={inv.invoiceNumber} className="font-mono">
                      {inv.invoiceNumber} · {rupees(inv.totalAmount)}{inv.cancellationReason ? ` · ${inv.cancellationReason}` : ''}
                    </li>
                  ))}
                </ul>
                {docs.salesInvoices.cancelledCount > docs.salesInvoices.cancelledInvoices.length && (
                  <p className="mt-1 text-slate-400">Showing the first {docs.salesInvoices.cancelledInvoices.length}.</p>
                )}
              </details>
            )}
          </div>

          {fallbackTotal > 0 && (
            <div className="flex gap-2 p-3 rounded-xl border border-slate-200 bg-slate-50 text-slate-600 text-[11px] font-semibold">
              <AlertTriangle className="w-4 h-4 shrink-0 text-amber-600" />
              <p>
                Some GST amounts had no CGST/SGST/IGST split saved (older records, GST typed as an amount, or supplier returns). They were split
                by each document&apos;s own GST type — sales invoices: {quality.salesInvoicesSplitByOwnType || 0}, credit notes: {quality.creditNotesSplitByOwnType || 0},
                purchases: {quality.purchasesSplitByOwnType || 0}, supplier returns (by their purchase): {quality.supplierReturnsSplitByPurchaseType || 0}.
              </p>
            </div>
          )}
        </>
      )}
      <GstReportPrintDocument model={printModel} />
    </div>
  );
}
