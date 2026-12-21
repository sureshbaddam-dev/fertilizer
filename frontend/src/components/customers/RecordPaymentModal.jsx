import { useState, useMemo } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Plus, X, AlertCircle, Check } from 'lucide-react';
import { customerService } from '../../services/customerService';
import { toast } from '../../contexts/ToastContext';

export default function RecordPaymentModal({
  isOpen,
  onClose,
  customer,
  initialPaymentType = 'OPENING_BALANCE_PAYMENT',
  rawInvoices = [],
}) {
  if (!isOpen) return null;

  return (
    <RecordPaymentModalContent
      key={`${customer?._id || customer?.id || 'cust'}-${initialPaymentType}`}
      onClose={onClose}
      customer={customer}
      initialPaymentType={initialPaymentType}
      rawInvoices={rawInvoices}
    />
  );
}

function RecordPaymentModalContent({
  onClose,
  customer,
  initialPaymentType = 'OPENING_BALANCE_PAYMENT',
  rawInvoices = [],
}) {
  const queryClient = useQueryClient();

  const unpaidInvoices = useMemo(() => {
    return (rawInvoices || []).filter((inv) => {
      if (inv.status === 'Cancelled' || inv.isDeleted) return false;
      const tot = Number(inv.totalAmount || 0);
      const paid = Number(inv.currentPaid !== undefined ? inv.currentPaid : inv.paidAmount || 0);
      const due = Number(inv.currentDue !== undefined ? inv.currentDue : Math.max(0, tot - paid));
      return due > 0;
    });
  }, [rawInvoices]);

  const [amount, setAmount] = useState('');
  const [paymentType, setPaymentType] = useState(initialPaymentType);
  const [selectedInvoiceId, setSelectedInvoiceId] = useState(() =>
    initialPaymentType === 'INVOICE_PAYMENT' && unpaidInvoices.length > 0
      ? unpaidInvoices[0]._id || unpaidInvoices[0].id || ''
      : ''
  );
  const [paymentMode, setPaymentMode] = useState('Cash');
  const [refNo, setRefNo] = useState('');
  const [notes, setNotes] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  const selectedInvoice = useMemo(() => {
    if (!selectedInvoiceId) return null;
    return (rawInvoices || []).find((inv) => (inv._id || inv.id)?.toString() === selectedInvoiceId.toString());
  }, [selectedInvoiceId, rawInvoices]);

  const paymentMutation = useMutation({
    mutationFn: (data) => customerService.recordPayment(customer?._id || customer?.id, data),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['customer-ledger-profile'] });
      queryClient.invalidateQueries({ queryKey: ['customer-ledger-details'] });
      queryClient.invalidateQueries({ queryKey: ['customers-list-page'] });
      queryClient.invalidateQueries({ queryKey: ['general-customers-list'] });
      queryClient.invalidateQueries({ queryKey: ['customers'] });
      queryClient.invalidateQueries({ queryKey: ['sales-invoices'] });
      queryClient.invalidateQueries({ queryKey: ['invoices'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard-stats'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard-overview'] });
      setAmount('');
      setNotes('');
      setRefNo('');
      setErrorMsg('');
      toast.success('Payment recorded successfully');
      onClose();
    },
    onError: (err) => {
      const msg = err?.response?.data?.message || err?.message || 'Failed to persist payment';
      toast.error(msg);
      setErrorMsg(msg);
    },
  });

  const handleSubmit = (e) => {
    e.preventDefault();
    const numAmount = parseFloat(amount);
    if (isNaN(numAmount) || numAmount <= 0) {
      setErrorMsg('Please enter a valid payment amount (> 0)');
      return;
    }

    if (paymentType === 'INVOICE_PAYMENT') {
      if (!selectedInvoice) {
        setErrorMsg('Please select the invoice for this payment');
        return;
      }
      const invDue = Number(
        selectedInvoice.currentDue !== undefined
          ? selectedInvoice.currentDue
          : selectedInvoice.totalAmount - (selectedInvoice.paidAmount || 0)
      );
      if (numAmount > invDue) {
        setErrorMsg(
          `Payment amount (₹${numAmount.toLocaleString('en-IN')}) cannot exceed the invoice remaining due of ₹${invDue.toLocaleString('en-IN')}. Please record extra payments in Opening Balance or Customer Ledger.`
        );
        return;
      }
    }

    setErrorMsg('');
    paymentMutation.mutate({
      amount: numAmount,
      paymentType,
      invoiceId: paymentType === 'INVOICE_PAYMENT' ? selectedInvoice?._id || selectedInvoice?.id : null,
      invoiceNumber: paymentType === 'INVOICE_PAYMENT' ? selectedInvoice?.invoiceNumber || '' : '',
      paymentMode,
      refNo: refNo.trim(),
      notes: notes.trim(),
    });
  };

  return (
    <div
      className="fixed inset-0 z-50 overflow-y-auto bg-black/40 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-150"
      onClick={onClose}
    >
      <div
        className="relative bg-white rounded-2xl max-w-sm w-full shadow-2xl border border-gray-100 p-4 space-y-3 z-50 text-xs font-sans"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-gray-100 pb-2">
          <div className="flex items-center gap-1.5 font-bold text-gray-900">
            <Plus className="w-4 h-4 text-[#047857]" />
            <span>Record Payment</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 rounded-lg text-gray-400 hover:text-gray-600 hover:bg-gray-100 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {errorMsg && (
          <div className="p-2 bg-red-50 border border-red-200 text-red-700 rounded-xl flex items-center gap-1.5 text-[11px]">
            <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-3">
          <div className="bg-emerald-50/60 p-2.5 rounded-xl border border-emerald-100 text-xs space-y-0.5">
            <span className="font-bold text-gray-900 block">{customer?.name}</span>
            <span className="text-[11px] text-gray-500 font-mono">{customer?.mobile}</span>
          </div>

          {/* Payment Type Selection */}
          <div className="space-y-1">
            <label className="text-[11px] font-semibold text-gray-700 block">Payment Purpose / Type *</label>
            <select
              value={paymentType}
              onChange={(e) => {
                setPaymentType(e.target.value);
                setErrorMsg('');
                if (e.target.value === 'INVOICE_PAYMENT' && unpaidInvoices.length > 0 && !selectedInvoiceId) {
                  setSelectedInvoiceId(unpaidInvoices[0]._id || unpaidInvoices[0].id || '');
                }
              }}
              className="w-full h-8 px-2.5 bg-gray-50 border border-gray-200 rounded-xl text-xs font-bold text-gray-900 focus:outline-none focus:border-[#047857]"
            >
              <option value="GENERAL_PAYMENT">General Customer Payment</option>
              <option value="INVOICE_PAYMENT">Bill / Invoice Payment</option>
              <option value="ADVANCE">Advance / Credit Deposit</option>
            </select>
          </div>

          {/* Invoice Selection Dropdown */}
          {paymentType === 'INVOICE_PAYMENT' && (
            <div className="space-y-1">
              <label className="text-[11px] font-semibold text-gray-700 block">Select Invoice *</label>
              {unpaidInvoices.length > 0 ? (
                <select
                  value={selectedInvoiceId}
                  onChange={(e) => setSelectedInvoiceId(e.target.value)}
                  className="w-full h-8 px-2.5 bg-gray-50 border border-gray-200 rounded-xl text-xs font-semibold text-gray-900 focus:outline-none focus:border-[#047857]"
                >
                  {unpaidInvoices.map((inv) => {
                    const invId = inv._id || inv.id;
                    const due = Number(
                      inv.currentDue !== undefined ? inv.currentDue : inv.totalAmount - (inv.paidAmount || 0)
                    );
                    return (
                      <option key={invId} value={invId}>
                        {inv.invoiceNumber} — Due: ₹{due.toLocaleString('en-IN')} (Total: ₹
                        {Number(inv.totalAmount || 0).toLocaleString('en-IN')})
                      </option>
                    );
                  })}
                </select>
              ) : (
                <div className="p-2 bg-amber-50 border border-amber-200 text-amber-800 rounded-xl text-[11px]">
                  All invoices are fully paid! You can record payments against Opening Balance or Advance.
                </div>
              )}
            </div>
          )}

          <div className="space-y-1">
            <label className="text-[11px] font-semibold text-gray-700 block">Payment Amount (₹) *</label>
            <input
              type="number"
              required
              onFocus={(e) => e.target.select()}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="e.g. 2500"
              className="w-full h-9 px-3 bg-gray-50 border border-gray-200 rounded-xl text-xs font-mono font-bold text-gray-900 focus:outline-none focus:border-[#047857]"
            />
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-semibold text-gray-700 block">Payment Mode</label>
            <select
              value={paymentMode}
              onChange={(e) => setPaymentMode(e.target.value)}
              className="w-full h-8 px-2.5 bg-gray-50 border border-gray-200 rounded-xl text-xs font-semibold text-gray-900 focus:outline-none focus:border-[#047857]"
            >
              <option value="Cash">Cash</option>
              <option value="UPI">UPI / PhonePe / GPay</option>
              <option value="Card">Card</option>
              <option value="Bank Transfer">Bank Transfer</option>
              <option value="Cheque">Cheque</option>
            </select>
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-semibold text-gray-700 block">Reference No / Txn ID</label>
            <input
              type="text"
              value={refNo}
              onChange={(e) => setRefNo(e.target.value)}
              placeholder="e.g. PS2691"
              className="w-full h-8 px-3 bg-gray-50 border border-gray-200 rounded-xl text-xs font-mono text-gray-900 focus:outline-none focus:border-[#047857]"
            />
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-semibold text-gray-700 block">Remarks / Notes</label>
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g. Due clearance payment"
              className="w-full h-8 px-3 bg-gray-50 border border-gray-200 rounded-xl text-xs text-gray-900 focus:outline-none focus:border-[#047857]"
            />
          </div>

          <div className="pt-2 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-1.5 bg-white border border-gray-300 hover:bg-gray-100 text-gray-700 rounded-xl text-xs font-semibold cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={paymentMutation.isPending}
              className="px-4 py-1.5 bg-[#047857] hover:bg-[#036448] text-white rounded-xl text-xs font-bold shadow-2xs cursor-pointer flex items-center gap-1 disabled:opacity-50"
            >
              <Check className="w-3.5 h-3.5 stroke-[3]" />
              <span>{paymentMutation.isPending ? 'Saving...' : 'Save Payment'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

