import { useState, useMemo } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  ChevronLeft,
  Save,
  AlertCircle,
  CheckCircle2,
  User,
  CreditCard,
  FileText,
} from 'lucide-react';
import { invoiceService } from '../../services/invoiceService';
import { calculateInvoiceTotals, getItemUnitPrice, savedInvoiceGstOptions } from '../../utils/pricing';
import { formatInvoiceCustomerAddress } from '../../utils/statementCalculator';
import { toast } from '../../contexts/ToastContext';

const buildInitialItems = (invoice) => {
  const rawItems = Array.isArray(invoice?.items) ? invoice.items : [];
  return rawItems.map((it, idx) => {
    const price = getItemUnitPrice(it);
    const qty = Number(it.quantity || it.qty || 1);
    const total = Number(it.totalAmount !== undefined && it.totalAmount !== null ? it.totalAmount : qty * price);
    return {
      id: it._id || `item-${idx}`,
      productId: it.productId || it.product || it.id,
      productName: it.productName || it.name || 'Agri Product',
      quantity: qty,
      qty,
      unit: it.unit || it.unitName || 'Bag',
      unitPrice: price,
      price,
      discount: it.discVal !== undefined ? it.discVal : it.discount !== undefined ? it.discount : it.discountPct || 0,
      discountType: it.discType || it.discountType || 'Percentage',
      discountPct: Number(it.discountPct || 0),
      discountAmount: Number(it.discountAmount || 0),
      gstRate: Number(it.gstRate ?? 0),
      gstAmount: Number(it.gstAmount || 0),
      taxableAmount: Number(it.taxableAmount || 0),
      totalAmount: total,
      lineTotal: total,
    };
  });
};

export default function EditInvoicePage() {
  const { invoiceId } = useParams();
  const navigate = useNavigate();

  // Fetch Existing Invoice Data
  const { data: invoiceApiData, isLoading, isError } = useQuery({
    queryKey: ['sales-invoice-details', invoiceId],
    queryFn: () => invoiceService.getInvoiceById(invoiceId),
    enabled: Boolean(invoiceId),
    staleTime: 30 * 1000,
    refetchOnWindowFocus: false,
  });

  const invoice = useMemo(() => {
    return invoiceApiData?.data?.data || invoiceApiData?.data || invoiceApiData || null;
  }, [invoiceApiData]);

  if (isLoading) {
    return (
      <div className="p-12 text-center text-xs font-mono text-gray-500">
        Loading Invoice #{invoiceId} details...
      </div>
    );
  }

  if (isError || !invoice) {
    return (
      <div className="p-8 max-w-md mx-auto text-center space-y-3 bg-white border border-gray-200 rounded-2xl my-8">
        <AlertCircle className="w-10 h-10 text-red-500 mx-auto" />
        <h2 className="text-sm font-bold text-gray-900">Invoice Not Found</h2>
        <p className="text-xs text-gray-500">Could not retrieve invoice #{invoiceId}</p>
        <button
          onClick={() => navigate('/invoices')}
          className="px-4 py-2 bg-emerald-700 text-white rounded-xl text-xs font-bold"
        >
          Back to Invoices
        </button>
      </div>
    );
  }

  if (invoice?.status === 'Cancelled') {
    return (
      <div className="p-8 max-w-md mx-auto text-center space-y-3 bg-white border border-red-200 rounded-2xl my-8 font-sans">
        <div className="w-12 h-12 rounded-full bg-red-50 text-red-600 flex items-center justify-center mx-auto">
          <AlertCircle className="w-6 h-6" />
        </div>
        <h2 className="text-base font-extrabold text-gray-900">Invoice Cancelled</h2>
        <p className="text-xs text-gray-600">
          This invoice (#{invoice.invoiceNumber || invoiceId}) has been cancelled and cannot be edited.
        </p>
        {invoice.cancellationReason && (
          <p className="text-xs text-red-800 bg-red-50 p-2.5 rounded-xl border border-red-200 text-left">
            <strong>Reason:</strong> {invoice.cancellationReason}
          </p>
        )}
        <div className="pt-2">
          <button
            type="button"
            onClick={() => navigate(`/invoices/${invoiceId}`)}
            className="px-4 py-2 bg-gray-900 text-white font-bold rounded-xl text-xs hover:bg-gray-800 transition-colors cursor-pointer"
          >
            View Invoice Details
          </button>
        </div>
      </div>
    );
  }

  return (
    <EditInvoiceFormContent
      key={invoice._id || invoice.id || invoiceId}
      invoice={invoice}
      invoiceId={invoiceId}
    />
  );
}

function EditInvoiceFormContent({ invoice, invoiceId }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [customerName, setCustomerName] = useState(() => invoice.customerName || invoice.customer?.name || '');
  const [customerMobile, setCustomerMobile] = useState(() => invoice.customerMobile || invoice.customer?.mobile || '');
  const [customerAddress, setCustomerAddress] = useState(() => formatInvoiceCustomerAddress(invoice, ''));
  const [items] = useState(() => buildInitialItems(invoice));
  const [paymentMode] = useState(() => invoice.paymentMode || 'Cash');
  const [paidAmount] = useState(() => String(invoice.paidAmount !== undefined ? invoice.paidAmount : invoice.totalAmount || 0));
  const [notes, setNotes] = useState(() => invoice.notes || '');
  const [discountAmount] = useState(() => String(invoice.discountAmount || 0));
  // discountAmount already contains the product discounts, which the calculator applies per item
  const [billDiscountAmount] = useState(() => String(invoice.billDiscountAmount || 0));
  const [errorMsg, setErrorMsg] = useState('');
  const [successMsg, setSuccessMsg] = useState('');

  // Calculations
  const invoiceCalculation = useMemo(() => {
    return calculateInvoiceTotals({
      items,
      manualDiscountValue: billDiscountAmount,
      manualDiscountType: 'amount',
      shopDiscountData: null,
      // The GST mode saved on this invoice, never the shop's current settings
      ...savedInvoiceGstOptions(invoice),
    });
  }, [items, billDiscountAmount, invoice]);

  const subtotal = invoiceCalculation.grossSubtotal;
  const productDiscountTotal = invoiceCalculation.productDiscountTotal;
  const taxAmount = invoiceCalculation.gstTotal;
  const grandTotal = invoiceCalculation.grandTotal;
  const paidVal = Math.max(0, Number(paidAmount) || 0);
  const dueVal = Math.max(0, grandTotal - paidVal);

  // Update Invoice Mutation
  const updateMutation = useMutation({
    mutationFn: (payload) => invoiceService.updateInvoice(invoiceId, payload),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['sales-invoice-details', invoiceId] });
      queryClient.invalidateQueries({ queryKey: ['sales-invoices'] });
      queryClient.invalidateQueries({ queryKey: ['customer-ledger-profile'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard-stats'] });

      toast.success('Bill updated successfully!');
      setSuccessMsg('Bill updated successfully!');
      setTimeout(() => {
        // Return to the SAME Invoice Details page
        navigate(`/invoices/${invoiceId}`, { replace: true });
      }, 500);
    },
    onError: (err) => {
      const msg = err?.response?.data?.message || err?.message || 'Failed to update invoice';
      toast.error(msg);
      setErrorMsg(msg);
    },
  });

  const handleSave = (e) => {
    e.preventDefault();
    setErrorMsg('');

    // Strictly whitelist only metadata fields supported by backend updateInvoice.
    // Financial fields (items, subtotal, discountAmount, taxAmount, totalAmount, paidAmount)
    // are immutable on issued tax invoices under GST regulations.
    const payload = {
      customerName: customerName.trim() || 'Valued Customer',
      customerMobile: customerMobile.trim(),
      customerAddress: customerAddress.trim(),
      notes: notes.trim(),
    };

    updateMutation.mutate(payload);
  };

  const handleCancel = () => {
    // Return to the SAME Invoice Details page
    navigate(`/invoices/${invoiceId}`);
  };

  return (
    <div className="max-w-4xl mx-auto space-y-5 pb-16 font-sans text-xs">
      {/* Top Header */}
      <div className="flex items-center justify-between bg-white p-4 rounded-2xl border border-gray-200 shadow-2xs">
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={handleCancel}
            className="p-2 rounded-xl bg-gray-100 hover:bg-gray-200 text-gray-700 cursor-pointer transition-all"
            title="Return to Invoice Details"
          >
            <ChevronLeft className="w-5 h-5" />
          </button>
          <div>
            <h1 className="text-base font-extrabold text-gray-900">
              Edit Tax Invoice #{invoice.invoiceNumber || invoiceId}
            </h1>
            <p className="text-[11px] text-gray-500 font-mono">
              Billed Date: {new Date(invoice.date || invoice.createdAt).toLocaleDateString('en-IN')}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleCancel}
            className="px-4 py-2 border border-gray-300 hover:bg-gray-100 text-gray-700 font-bold rounded-xl cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleSave}
            disabled={updateMutation.isPending}
            className="px-5 py-2 bg-[#047857] hover:bg-[#036448] text-white font-extrabold rounded-xl shadow-2xs flex items-center gap-2 cursor-pointer transition-all"
          >
            <Save className="w-4 h-4" />
            <span>{updateMutation.isPending ? 'Saving...' : 'Save Details'}</span>
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="p-3 bg-red-50 border border-red-200 text-red-700 rounded-xl flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{errorMsg}</span>
        </div>
      )}

      {successMsg && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          <span>{successMsg}</span>
        </div>
      )}

      {/* Customer Info Form */}
      <div className="bg-white p-4 rounded-2xl border border-gray-200 shadow-2xs space-y-3">
        <h2 className="font-extrabold text-gray-900 uppercase tracking-wider text-[11px] flex items-center gap-1.5">
          <User className="w-4 h-4 text-[#047857]" />
          <span>Customer Information & Notes</span>
        </h2>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label className="block text-[11px] font-bold text-gray-700 mb-1">Customer Name</label>
            <input
              type="text"
              value={customerName}
              onChange={(e) => setCustomerName(e.target.value)}
              className="w-full px-3 py-2 border border-gray-300 rounded-xl font-bold text-gray-900 focus:ring-2 focus:ring-emerald-500 focus:outline-hidden"
              placeholder="Customer Name"
            />
          </div>

          <div>
            <label className="block text-[11px] font-bold text-gray-700 mb-1">Phone Number</label>
            <input
              type="text"
              value={customerMobile}
              onChange={(e) => setCustomerMobile(e.target.value)}
              className="w-full px-3 py-2 border border-gray-300 rounded-xl font-mono text-gray-900 focus:ring-2 focus:ring-emerald-500 focus:outline-hidden"
              placeholder="10-digit Mobile"
            />
          </div>

          <div>
            <label className="block text-[11px] font-bold text-gray-700 mb-1">Village / Address</label>
            <input
              type="text"
              value={customerAddress}
              onChange={(e) => setCustomerAddress(e.target.value)}
              className="w-full px-3 py-2 border border-gray-300 rounded-xl text-gray-900 focus:ring-2 focus:ring-emerald-500 focus:outline-hidden"
              placeholder="Village Name"
            />
          </div>
        </div>

        <div>
          <label className="block text-[11px] font-bold text-gray-700 mb-1">Invoice Notes / Remarks</label>
          <textarea
            rows={2}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Reference notes or delivery remarks..."
            className="w-full px-3 py-2 border border-gray-300 rounded-xl text-gray-900 focus:ring-2 focus:ring-emerald-500 focus:outline-hidden"
          />
        </div>
      </div>

      {/* GST Accounting Notice */}
      <div className="p-3.5 bg-amber-50 border border-amber-200 rounded-2xl flex items-start gap-2.5 text-amber-900 text-xs">
        <AlertCircle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
        <div>
          <span className="font-extrabold block text-amber-950">GST Compliance Notice: Invoice Financials Are Immutable</span>
          <span>Under GST accounting regulations, line items, unit rates, discounts, taxes, and amounts on issued tax invoices cannot be modified in-place. Only customer contact details and invoice notes can be updated here. To alter billed items or amounts, please cancel this invoice and issue a new one.</span>
        </div>
      </div>

      {/* Read-Only Billed Products Table */}
      <div className="bg-white p-4 rounded-2xl border border-gray-200 shadow-2xs space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="font-extrabold text-gray-900 uppercase tracking-wider text-[11px] flex items-center gap-1.5">
            <FileText className="w-4 h-4 text-[#047857]" />
            <span>Billed Products ({items.length}) — Read Only</span>
          </h2>
        </div>

        <div className="w-full">
          {/* DESKTOP TABLE */}
          <div className="hidden md:block border border-gray-200 rounded-xl overflow-hidden">
            <table className="w-full text-left text-xs border-collapse">
              <thead className="bg-gray-100 font-bold text-gray-700 uppercase border-b border-gray-200 text-[10px]">
                <tr>
                  <th className="p-2.5">Product</th>
                  <th className="p-2.5 text-center w-24">Qty</th>
                  <th className="p-2.5 text-right w-32">Price (₹)</th>
                  <th className="p-2.5 text-right w-32">Total (₹)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {items.map((it, idx) => (
                  <tr key={it.id || idx} className="hover:bg-gray-50/50">
                    <td className="p-2.5 font-bold text-gray-900">
                      {it.productName || it.name || 'Agri Product'}
                    </td>
                    <td className="p-2.5 text-center font-bold text-gray-700">
                      {it.quantity} {it.unit || ''}
                    </td>
                    <td className="p-2.5 text-right font-mono font-bold text-gray-800">
                      ₹ {Number(it.unitPrice || it.price || 0).toLocaleString('en-IN')}
                    </td>
                    <td className="p-2.5 text-right font-mono font-extrabold text-emerald-900">
                      ₹ {Number(it.lineTotal || it.totalAmount || (it.quantity * it.unitPrice)).toLocaleString('en-IN')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* MOBILE CARDS */}
          <div className="block md:hidden space-y-2 p-1">
            {items.map((it, idx) => (
              <div key={it.id || idx} className="bg-gray-50 border border-gray-200 rounded-xl p-3 space-y-1 font-sans text-xs">
                <div className="font-extrabold text-gray-900">
                  {it.productName || it.name}
                </div>
                <div className="flex justify-between items-center text-gray-600 font-mono text-[11px]">
                  <span>{it.quantity} {it.unit || ''} × ₹{Number(it.unitPrice || 0).toLocaleString('en-IN')}</span>
                  <span className="font-extrabold text-[#047857]">₹{Number(it.lineTotal || it.totalAmount || 0).toLocaleString('en-IN')}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Bill Summary & Payment Info (Read-Only) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        {/* Payment Summary */}
        <div className="bg-white p-4 rounded-2xl border border-gray-200 shadow-2xs space-y-3">
          <h2 className="font-extrabold text-gray-900 uppercase tracking-wider text-[11px] flex items-center gap-1.5">
            <CreditCard className="w-4 h-4 text-[#047857]" />
            <span>Payment Summary (Read Only)</span>
          </h2>

          <div className="space-y-2 font-mono text-xs">
            <div className="flex justify-between text-gray-600">
              <span className="font-sans font-bold">Payment Mode:</span>
              <span className="font-bold text-gray-900">{paymentMode || 'Cash'}</span>
            </div>
            <div className="flex justify-between text-gray-600">
              <span className="font-sans font-bold">Paid at Invoice Creation:</span>
              <span className="font-bold text-emerald-800">₹ {Number(paidAmount || invoice?.paidAmount || 0).toLocaleString('en-IN')}</span>
            </div>
            <div className="flex justify-between text-gray-600">
              <span className="font-sans font-bold">Remaining Due:</span>
              <span className={`font-bold ${Number(invoice?.dueAmount || 0) > 0 ? 'text-red-600' : 'text-emerald-700'}`}>
                ₹ {Number(invoice?.dueAmount !== undefined ? invoice.dueAmount : dueVal).toLocaleString('en-IN')}
              </span>
            </div>
          </div>
        </div>

        {/* Amount Totals Box */}
        <div className="bg-white p-4 rounded-2xl border border-gray-200 shadow-2xs space-y-2.5 flex flex-col justify-between">
          <h2 className="font-extrabold text-gray-900 uppercase tracking-wider text-[11px]">
            Bill Totals Summary
          </h2>

          <div className="space-y-1.5 font-mono text-xs border-b border-gray-200 pb-3">
            <div className="flex justify-between text-gray-600">
              <span>Subtotal:</span>
              <span className="font-bold text-gray-900">₹ {Number(invoice?.subtotal || subtotal).toLocaleString('en-IN')}</span>
            </div>

            {Number(invoice?.productDiscountAmount || productDiscountTotal) > 0 && (
              <div className="flex justify-between text-emerald-700">
                <span>Product Discount:</span>
                <span className="font-bold">- ₹ {Number(invoice?.productDiscountAmount || productDiscountTotal).toLocaleString('en-IN')}</span>
              </div>
            )}

            {Number(invoice?.billDiscountAmount || billDiscountAmount) > 0 ? (
              <div className="flex justify-between text-emerald-700">
                <span>{invoice?.billDiscountSource === 'shop' ? 'Shop Discount:' : 'Bill Discount:'}</span>
                <span className="font-bold">- ₹ {Number(invoice?.billDiscountAmount || billDiscountAmount).toLocaleString('en-IN')}</span>
              </div>
            ) : (
              Number(invoice?.discountAmount || discountAmount) > 0 && Number(invoice?.productDiscountAmount || productDiscountTotal) <= 0 && (
                <div className="flex justify-between text-emerald-700">
                  <span>Total Discount:</span>
                  <span className="font-bold">- ₹ {Number(invoice?.discountAmount || discountAmount).toLocaleString('en-IN')}</span>
                </div>
              )
            )}

            {Number(invoice?.taxAmount || taxAmount) > 0 && (
              <div className="flex justify-between text-gray-600">
                <span>GST / Tax:</span>
                <span className="font-bold text-gray-900">+ ₹ {Number(invoice?.taxAmount || taxAmount).toLocaleString('en-IN')}</span>
              </div>
            )}

            {Number(invoice?.roundOff || 0) !== 0 && (
              <div className="flex justify-between text-gray-500">
                <span>Round Off:</span>
                <span>{Number(invoice.roundOff) > 0 ? '+' : '-'} ₹ {Math.abs(Number(invoice.roundOff)).toLocaleString('en-IN')}</span>
              </div>
            )}
          </div>

          <div className="space-y-1 font-mono">
            <div className="flex justify-between text-sm font-extrabold text-emerald-900">
              <span>Grand Total:</span>
              <span>₹ {Number(invoice?.grandTotal || invoice?.totalAmount || grandTotal).toLocaleString('en-IN')}</span>
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={handleCancel}
              className="px-4 py-2 border border-gray-300 hover:bg-gray-100 text-gray-700 font-bold rounded-xl cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={handleSave}
              disabled={updateMutation.isPending}
              className="px-5 py-2 bg-[#047857] hover:bg-[#036448] text-white font-extrabold rounded-xl shadow-2xs flex items-center gap-2 cursor-pointer transition-all"
            >
              <Save className="w-4 h-4" />
              <span>{updateMutation.isPending ? 'Saving...' : 'Save Details'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
