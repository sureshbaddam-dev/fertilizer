import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CreditCard, X, AlertCircle, Check } from 'lucide-react';
import { customerService } from '../../services/customerService';
import { toast } from '../../contexts/ToastContext';

export default function RecordAdvanceModal({ isOpen, onClose, customer }) {
  const queryClient = useQueryClient();
  const [amount, setAmount] = useState('');
  const [paymentMode, setPaymentMode] = useState('Cash');
  const [notes, setNotes] = useState('');
  const [errorMsg, setErrorMsg] = useState('');

  const advanceMutation = useMutation({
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
      setErrorMsg('');
      toast.success('Advance payment recorded successfully');
      onClose();
    },
    onError: (err) => {
      const msg = err?.response?.data?.message || err?.message || 'Failed to record advance';
      toast.error(msg);
      setErrorMsg(msg);
    },
  });

  if (!isOpen) return null;

  const handleSubmit = (e) => {
    e.preventDefault();
    const numAmount = parseFloat(amount);
    if (isNaN(numAmount) || numAmount <= 0) {
      setErrorMsg('Please enter a valid advance amount (> 0)');
      return;
    }

    setErrorMsg('');
    advanceMutation.mutate({
      amount: numAmount,
      paymentMode,
      refNo: `ADV-${Date.now().toString().slice(-6)}`,
      notes: notes.trim() ? `Advance: ${notes.trim()}` : 'Advance Deposit',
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
            <CreditCard className="w-4 h-4 text-[#047857]" />
            <span>Record Advance / Credit Deposit</span>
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

          <div className="space-y-1">
            <label className="text-[11px] font-semibold text-gray-700 block">Advance Deposit Amount (₹) *</label>
            <input
              type="number"
              required
              onFocus={(e) => e.target.select()}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="e.g. 1500"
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
              <option value="UPI">UPI</option>
              <option value="Bank Transfer">Bank Transfer</option>
            </select>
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
              disabled={advanceMutation.isPending}
              className="px-4 py-1.5 bg-[#047857] hover:bg-[#036448] text-white rounded-xl text-xs font-bold shadow-2xs cursor-pointer flex items-center gap-1 disabled:opacity-50"
            >
              <Check className="w-3.5 h-3.5 stroke-[3]" />
              <span>{advanceMutation.isPending ? 'Saving...' : 'Save Advance'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

