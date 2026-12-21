import { useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { RotateCcw, Printer, X } from 'lucide-react';
import { invoiceService } from '../../services/invoiceService';
import { printCreditNote } from '../../utils/creditNotePrint';
import { formatAmount, roundPaise } from '../../utils/money';
import { toast } from '../../contexts/ToastContext';
import { creditNoteDeadline, isPastCreditNoteDeadline } from '../../utils/creditNoteDeadline';

const newKey = () => `RET-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

/** Sales returns of one invoice: the button to return goods, and the credit notes already issued. */
export default function SalesReturnSection({ invoice, invoiceId, shopSettings }) {
  const queryClient = useQueryClient();
  const id = invoice?._id || invoiceId;
  const [isOpen, setIsOpen] = useState(false);
  const [quantities, setQuantities] = useState({});
  const [reason, setReason] = useState('');
  const [refundAmount, setRefundAmount] = useState('');
  const [refundMode, setRefundMode] = useState('Cash');
  const [submitKey, setSubmitKey] = useState(newKey);
  const [errorMsg, setErrorMsg] = useState('');
  const deadlineSetting = shopSettings?.creditNoteDeadline ?? '11-30';
  const pastDeadline = isPastCreditNoteDeadline(invoice?.date, deadlineSetting);
  const deadlineLabel = pastDeadline ? creditNoteDeadline(invoice?.date, deadlineSetting).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '';

  const { data } = useQuery({
    queryKey: ['invoice-returns', id],
    queryFn: () => invoiceService.getInvoiceReturns(id),
    enabled: Boolean(id),
  });
  const creditNotes = data?.data?.creditNotes || [];

  const lines = (invoice?.items || []).map((it) => ({
    itemId: it._id,
    name: it.productName,
    unit: it.unitName || it.unit || '',
    left: roundPaise(Number(it.quantity) - Number(it.returnedQuantity || 0)),
    perUnit: Number(it.quantity) > 0 ? Number(it.lineTotal || it.totalAmount || 0) / Number(it.quantity) : 0,
  }));
  const estimate = roundPaise(lines.reduce((sum, l) => sum + (Number(quantities[l.itemId]) || 0) * l.perUnit, 0));
  const canReturn = invoice?.status !== 'Cancelled' && lines.some((l) => l.left > 0);

  const mutation = useMutation({
    mutationFn: (payload) => invoiceService.createReturn(id, payload),
    onSuccess: (res) => {
      const cn = res?.data?.creditNote;
      ['invoice-returns', 'sales-invoice-details', 'invoices', 'sales-invoices', 'customer-ledger-profile', 'customer-ledger-details', 'products', 'products-inventory', 'dashboard-summary', 'reports-bi']
        .forEach((key) => queryClient.invalidateQueries({ queryKey: [key] }));
      toast.success(`Credit note ${cn?.creditNoteNumber || ''} created`);
      setIsOpen(false);
      setQuantities({});
      setReason('');
      setRefundAmount('');
      setSubmitKey(newKey());
    },
    onError: (err) => setErrorMsg(err?.response?.data?.message || err?.message || 'Return could not be saved'),
  });

  const handleSubmit = () => {
    setErrorMsg('');
    const items = lines.filter((l) => Number(quantities[l.itemId]) > 0).map((l) => ({ itemId: l.itemId, quantity: Number(quantities[l.itemId]) }));
    if (items.length === 0) return setErrorMsg('Enter the quantity returned for at least one item.');
    const tooMany = lines.find((l) => Number(quantities[l.itemId]) > l.left);
    if (tooMany) return setErrorMsg(`Only ${tooMany.left} of "${tooMany.name}" can still be returned.`);
    if (!reason.trim()) return setErrorMsg('Please give a reason for the return.');
    return mutation.mutate({ items, reason: reason.trim(), refundAmount: Number(refundAmount) || 0, refundMode, idempotencyKey: submitKey });
  };

  if (!canReturn && creditNotes.length === 0) return null;

  return (
    <div className="bg-white p-3.5 sm:p-4 rounded-2xl border border-gray-200/80 shadow-2xs space-y-3 print:hidden">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-extrabold text-gray-900">Returns & credit notes</h3>
        {canReturn && (
          <button type="button" onClick={() => setIsOpen(true)} className="px-3 py-2 bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 rounded-xl font-bold text-xs flex items-center gap-1.5 cursor-pointer">
            <RotateCcw className="w-4 h-4" />
            <span>Return Items</span>
          </button>
        )}
      </div>

      {creditNotes.length > 0 ? (
        <ul className="divide-y divide-gray-100">
          {creditNotes.map((cn) => (
            <li key={cn._id} className="py-2 flex items-center justify-between gap-2">
              <div>
                <span className="font-bold text-gray-900">{cn.creditNoteNumber}</span>
                <span className="text-gray-500"> · {new Date(cn.date).toLocaleDateString('en-IN')} · {cn.reason}</span>
                <div className="text-[11px] text-gray-500">
                  {cn.items.map((it) => `${it.productName} × ${it.quantity}`).join(', ')}
                  {Number(cn.refundAmount) > 0 && ` · refunded ₹${formatAmount(cn.refundAmount)} (${cn.refundMode})`}
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <span className="font-mono font-extrabold text-gray-900">₹ {formatAmount(cn.totalAmount)}</span>
                <button type="button" onClick={() => printCreditNote(cn, shopSettings || {})} className="p-1.5 border border-gray-200 rounded-lg hover:bg-gray-50 cursor-pointer" title="Print credit note">
                  <Printer className="w-3.5 h-3.5 text-gray-600" />
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-gray-500">No goods returned on this bill.</p>
      )}

      {isOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-3">
          <div role="dialog" aria-label="Return items" className="bg-white rounded-2xl shadow-2xl w-full max-w-lg p-4 space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-extrabold text-gray-900">Return items · Bill {invoice.invoiceNumber}</h3>
              <button type="button" onClick={() => !mutation.isPending && setIsOpen(false)} className="p-1 rounded-lg hover:bg-gray-100 cursor-pointer"><X className="w-4 h-4" /></button>
            </div>
            <div className="space-y-2 max-h-72 overflow-y-auto">
              {lines.map((l) => (
                <div key={l.itemId} className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-bold text-gray-900 truncate">{l.name}</div>
                    <div className="text-[11px] text-gray-500">Can return: {l.left} {l.unit}</div>
                  </div>
                  <input
                    type="number" min="0" step="any" max={l.left} disabled={l.left <= 0}
                    aria-label={`Quantity returned of ${l.name}`}
                    value={quantities[l.itemId] ?? ''}
                    onChange={(e) => setQuantities((q) => ({ ...q, [l.itemId]: e.target.value }))}
                    className="w-24 h-8 px-2 border border-gray-300 rounded-lg text-right font-mono"
                  />
                </div>
              ))}
            </div>
            <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason for return (e.g. damaged bag)" className="w-full h-9 px-3 border border-gray-300 rounded-xl" />
            <div className="grid grid-cols-2 gap-2">
              <input type="number" min="0" step="0.01" value={refundAmount} onChange={(e) => setRefundAmount(e.target.value)} placeholder="Cash refund now (optional)" className="h-9 px-3 border border-gray-300 rounded-xl" />
              <select value={refundMode} onChange={(e) => setRefundMode(e.target.value)} className="h-9 px-2 border border-gray-300 rounded-xl">
                {['Cash', 'UPI', 'Card', 'Bank Transfer', 'Cheque'].map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
            </div>
            <p className="text-[11px] text-gray-500">
              About ₹ {formatAmount(estimate)}. The credit first reduces what is still due on this bill; money already paid beyond that is refunded or kept as the customer's advance.
            </p>
            {pastDeadline && (
              <p role="note" className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg p-2">
                This bill is from an earlier financial year and the credit note deadline ({deadlineLabel}) has passed.
                GST may not be adjustable on this credit note. Check with your CA before saving.
              </p>
            )}
            {errorMsg && <p role="alert" className="text-red-700 font-semibold">{errorMsg}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setIsOpen(false)} disabled={mutation.isPending} className="px-4 py-2 border border-gray-300 rounded-xl font-bold cursor-pointer">Cancel</button>
              <button type="button" onClick={handleSubmit} disabled={mutation.isPending} className="px-4 py-2 bg-amber-600 hover:bg-amber-700 text-white rounded-xl font-bold cursor-pointer disabled:opacity-50">
                {mutation.isPending ? 'Saving…' : 'Create Credit Note'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
