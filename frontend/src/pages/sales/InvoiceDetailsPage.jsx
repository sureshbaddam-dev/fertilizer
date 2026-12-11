import { useState, useMemo } from 'react';
import { useParams, useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  Printer,
  Download,
  Share2,
  FileText,
  CheckCircle2,
  AlertCircle,
  Edit,
  Ban,
  MessageSquare,
  X,
} from 'lucide-react';
import { invoiceService } from '../../services/invoiceService';
import { useSettings } from '../../contexts/SettingsContext';
import { authService } from '../../services/authService';
import { generateInvoicePdf } from '../../utils/pdfGenerator';
import PrintableInvoice from '../../components/sales/PrintableInvoice';
import SalesReturnSection from '../../components/sales/SalesReturnSection';
import { printInvoiceHtml } from '../../utils/invoicePrintHelper';
import { toast } from '../../contexts/ToastContext';

const buildWhatsappTemplateMessage = (invoice, shopSettings, upiPayLink) => {
  if (!invoice) return '';
  const custName = invoice.customerName || invoice.customer?.name || 'Valued Customer';
  const shopDisplayName = shopSettings.shopName || 'RAMESH FERTILIZERS & SEEDS AGENCY';
  const shopWhatsapp = (shopSettings.whatsappNumber || shopSettings.mobile || '').trim();

  const template =
    shopSettings.invoiceWhatsappTemplate ||
    'Dear {{CUSTOMER_NAME}},\n\nThank you for purchasing from {{SHOP_NAME}}.\n\nInvoice No: {{INVOICE_NO}}\nInvoice Amount: ₹ {{AMOUNT}}\n\nPayment Link:\n{{UPI_PAYMENT_LINK}}\n\nThank you.\n{{SHOP_NAME}}\nPhone: {{SHOP_MOBILE}}';

  return template
    .replace(/{{CUSTOMER_NAME}}/g, custName)
    .replace(/{{SHOP_NAME}}/g, shopDisplayName)
    .replace(/{{INVOICE_NO}}/g, invoice.invoiceNumber || '')
    .replace(/{{AMOUNT}}/g, Number(invoice.grandTotal ?? invoice.totalAmount ?? 0).toLocaleString('en-IN'))
    .replace(/{{UPI_PAYMENT_LINK}}/g, upiPayLink)
    .replace(/{{SHOP_MOBILE}}/g, shopWhatsapp)
    .replace(/{{SHOP_WHATSAPP}}/g, shopWhatsapp);
};

export default function InvoiceDetailsPage() {
  const { invoiceId } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  // Fetch Original Sales Invoice from MongoDB database using Invoice ID / Number
  const { data: invoiceApi, isLoading, isError } = useQuery({
    queryKey: ['sales-invoice-details', invoiceId],
    queryFn: () => invoiceService.getInvoiceById(invoiceId),
    enabled: Boolean(invoiceId),
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  const invoice = useMemo(() => {
    return invoiceApi?.data || invoiceApi || null;
  }, [invoiceApi]);

  const { settings: shopSettingsContext } = useSettings();
  const shopSettings = useMemo(() => shopSettingsContext || {}, [shopSettingsContext]);

  if (isLoading) {
    return (
      <div className="min-h-[400px] flex items-center justify-center gap-2 text-gray-400 font-sans text-xs">
        <div className="w-5 h-5 border-2 border-[#047857] border-t-transparent rounded-full animate-spin" />
        <span>Loading Sales Invoice details from database...</span>
      </div>
    );
  }

  if (isError || !invoice) {
    return (
      <div className="bg-white p-8 rounded-2xl border border-gray-200 text-center space-y-3 font-sans max-w-lg mx-auto my-8">
        <div className="w-12 h-12 rounded-full bg-red-50 text-red-600 flex items-center justify-center mx-auto">
          <AlertCircle className="w-6 h-6" />
        </div>
        <h2 className="text-base font-extrabold text-gray-900">Sales Invoice Not Found</h2>
        <p className="text-xs text-gray-500">
          The requested invoice (#{invoiceId}) could not be retrieved from the database.
        </p>
        <button
          type="button"
          onClick={() => navigate(-1)}
          className="px-4 py-2 bg-gray-900 text-white font-bold rounded-xl text-xs hover:bg-gray-800 transition-colors cursor-pointer"
        >
          Back
        </button>
      </div>
    );
  }

  const initialWhatsappOpen = searchParams.get('whatsapp') === 'true';
  const contentKey = `${invoice._id || invoice.id || invoiceId}-${initialWhatsappOpen ? 'wa' : 'view'}`;

  return (
    <InvoiceDetailsContent
      key={contentKey}
      invoice={invoice}
      invoiceId={invoiceId}
      shopSettings={shopSettings}
      initialWhatsappOpen={initialWhatsappOpen}
    />
  );
}

function InvoiceDetailsContent({ invoice, invoiceId, shopSettings, initialWhatsappOpen }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [isCancelModalOpen, setIsCancelModalOpen] = useState(false);
  const [cancellationReason, setCancellationReason] = useState('');
  const [cancelErrorMsg, setCancelErrorMsg] = useState('');

  // Cancel Invoice Mutation
  const cancelMutation = useMutation({
    mutationFn: ({ id, reason }) => invoiceService.cancelInvoice(id, reason),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['invoices'] });
      queryClient.invalidateQueries({ queryKey: ['sales-invoices'] });
      queryClient.invalidateQueries({ queryKey: ['sales-invoice-details', invoiceId] });
      queryClient.invalidateQueries({ queryKey: ['dashboard-summary'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard-stats'] });
      queryClient.invalidateQueries({ queryKey: ['customer-ledger-profile'] });
      queryClient.invalidateQueries({ queryKey: ['customers'] });
      queryClient.invalidateQueries({ queryKey: ['payments'] });
      queryClient.invalidateQueries({ queryKey: ['products-inventory'] });
      queryClient.invalidateQueries({ queryKey: ['products'] });
      queryClient.invalidateQueries({ queryKey: ['reports-bi'] });
      setIsCancelModalOpen(false);
      setCancellationReason('');
      toast.success('Invoice cancelled successfully');
    },
    onError: (err) => {
      const msg = err?.response?.data?.message || err?.message || 'Failed to cancel invoice';
      toast.error(msg);
      setCancelErrorMsg(msg);
    },
  });

  const handleEditInvoice = () => {
    const idToUse = invoice?._id || invoiceId;
    navigate(`/invoices/${idToUse}/edit`);
  };

  const handleOpenCancelModal = () => {
    setCancellationReason('');
    setCancelErrorMsg('');
    setIsCancelModalOpen(true);
  };

  const handleCloseCancelModal = () => {
    if (cancelMutation.isPending) return;
    setCancellationReason('');
    setCancelErrorMsg('');
    setIsCancelModalOpen(false);
  };

  const handleConfirmCancel = () => {
    if (!invoice || !cancellationReason.trim() || cancelMutation.isPending) {
      if (!cancellationReason.trim()) setCancelErrorMsg('Please provide a cancellation reason.');
      return;
    }
    setCancelErrorMsg('');
    cancelMutation.mutate({
      id: invoice._id || invoice.invoiceNumber,
      reason: cancellationReason.trim(),
    });
  };

  const authUser = useMemo(() => {
    return authService.getCurrentUser() || {};
  }, []);

  const shopDisplayName =
    shopSettings.shopName ||
    shopSettings.businessName ||
    shopSettings.name ||
    authUser.shopName ||
    authUser.businessName ||
    authUser.ownerName ||
    '-';

  const upiId = shopSettings.upiId || '';
  const upiPayeeName = shopSettings.upiPayeeName || shopDisplayName;
  const grandTotalAmt = Number(invoice?.totalAmount || 0);

  const upiPayLink = `upi://pay?pa=${upiId}&pn=${encodeURIComponent(upiPayeeName)}&am=${grandTotalAmt}&tr=${invoice?.invoiceNumber}&tn=${encodeURIComponent('Payment for Invoice ' + (invoice?.invoiceNumber || ''))}&cu=INR`;

  const handlePrint = async () => {
    if (!invoice) return;
    await printInvoiceHtml(invoice, shopSettings);
  };

  const [downloadNoticeMsg, setDownloadNoticeMsg] = useState('');

  const handleDownloadPdf = async () => {
    if (!invoice) return;
    try {
      await generateInvoicePdf(invoice, shopSettings);
    } catch (err) {
      console.error('Download PDF failed:', err);
    }
  };

  const [isWhatsappPreviewOpen, setIsWhatsappPreviewOpen] = useState(initialWhatsappOpen);
  const [editableMessage, setEditableMessage] = useState(() =>
    initialWhatsappOpen ? buildWhatsappTemplateMessage(invoice, shopSettings, upiPayLink) : ''
  );
  const [attachPdf, setAttachPdf] = useState(true);

  const openWhatsappPreview = () => {
    if (!invoice) return;
    setEditableMessage(buildWhatsappTemplateMessage(invoice, shopSettings, upiPayLink));
    setIsWhatsappPreviewOpen(true);
  };

  const [isSuccessDialogOpen, setIsSuccessDialogOpen] = useState(false);

  const handleSendFinalWhatsApp = () => {
    if (!invoice) return;

    // 1. Open WhatsApp Web immediately on active user click gesture to prevent browser popup blocking
    const custMobile = invoice.customerMobile || invoice.customer?.mobile || '';
    const cleanPhone = custMobile.replace(/\D/g, '');
    const formattedPhone = cleanPhone.length === 10 ? `91${cleanPhone}` : cleanPhone;
    window.open(`https://api.whatsapp.com/send?phone=${formattedPhone}&text=${encodeURIComponent(editableMessage)}`, '_blank');

    // 2. Download Invoice PDF locally in background (non-blocking)
    handleDownloadPdf().catch((err) => {
      console.warn('PDF download warning:', err);
    });

    // 3. Close document preview modal & open "Invoice Ready to Share" success dialog
    setIsWhatsappPreviewOpen(false);
    setIsSuccessDialogOpen(true);
  };

  const handleShareWhatsApp = () => {
    openWhatsappPreview();
  };

  return (
    <div className="space-y-4 sm:space-y-5 font-sans text-xs w-full pb-16 max-w-5xl mx-auto px-1 sm:px-0">
      
      {/* WHATSAPP PDF ATTACHMENT INSTRUCTION HELPER BANNER */}
      {downloadNoticeMsg && (
        <div className="p-3.5 bg-emerald-50 text-[#047857] border border-emerald-300 rounded-2xl font-bold flex items-center justify-between shadow-2xs animate-in fade-in slide-in-from-top-2 duration-200">
          <div className="flex items-center gap-2.5">
            <FileText className="w-5 h-5 text-[#047857] shrink-0" />
            <span>{downloadNoticeMsg}</span>
          </div>
          <button
            type="button"
            onClick={() => setDownloadNoticeMsg('')}
            className="p-1 hover:bg-emerald-100 rounded-lg text-emerald-800 cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* CANCELLED INVOICE AUDIT BANNER */}
      {invoice.status === 'Cancelled' && (
        <div className="p-4 bg-red-50 text-red-900 border border-red-300 rounded-2xl font-sans flex items-start gap-3 shadow-xs">
          <Ban className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
          <div className="space-y-1">
            <h4 className="font-extrabold text-sm text-red-900">
              This Invoice has been CANCELLED
            </h4>
            <p className="text-xs text-red-700">
              Cancelled on: <span className="font-bold">{invoice.cancelledAt ? new Date(invoice.cancelledAt).toLocaleString('en-IN') : 'N/A'}</span>
            </p>
            {invoice.cancellationReason && (
              <p className="text-xs text-red-800 bg-red-100/60 p-2 rounded-lg border border-red-200">
                <span className="font-bold">Reason:</span> {invoice.cancellationReason}
              </p>
            )}
            <p className="text-[11px] text-red-600 italic">
              Inventory stock has been restored and collected payments converted to customer credit. This document is retained permanently for GST Table 13 compliance.
            </p>
          </div>
        </div>
      )}
      
      {/* Top Header Action Bar */}
      <div className="bg-white p-3.5 sm:p-4 rounded-2xl border border-gray-200/80 shadow-2xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 print:hidden">
        
        {/* Back Button */}
        <button
          type="button"
          onClick={() => navigate(-1)}
          className="px-3.5 py-2 bg-white border border-gray-200 hover:bg-gray-50 text-gray-700 rounded-xl text-xs font-bold shadow-2xs flex items-center gap-2 cursor-pointer transition-colors shrink-0"
        >
          <ArrowLeft className="w-4 h-4 text-gray-600" />
          <span>Back</span>
        </button>

        {/* Action Buttons */}
        <div className="flex flex-wrap items-center gap-2">
          {invoice.status === 'Cancelled' ? (
            <span className="px-3 py-1.5 bg-red-100 border border-red-300 text-red-700 rounded-xl font-bold text-[11px] flex items-center gap-1.5">
              <Ban className="w-3.5 h-3.5 text-red-600" />
              <span>Cancelled Bill</span>
            </span>
          ) : (
            <button
              type="button"
              onClick={handleEditInvoice}
              className="px-3.5 py-2 bg-[#047857] hover:bg-[#036448] text-white rounded-xl font-bold text-xs shadow-2xs flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              <Edit className="w-4 h-4 text-white" />
              <span>Edit Bill</span>
            </button>
          )}

          <button
            type="button"
            onClick={handlePrint}
            className="px-3.5 py-2 bg-white border border-gray-200 hover:bg-gray-50 text-gray-700 rounded-xl font-bold text-xs shadow-2xs flex items-center gap-1.5 cursor-pointer transition-colors"
          >
            <Printer className="w-4 h-4 text-gray-600" />
            <span>Print Invoice</span>
          </button>

          <button
            type="button"
            onClick={handleDownloadPdf}
            className="px-3.5 py-2 bg-white border border-gray-200 hover:bg-gray-50 text-gray-700 rounded-xl font-bold text-xs shadow-2xs flex items-center gap-1.5 cursor-pointer transition-colors"
          >
            <Download className="w-4 h-4 text-gray-600" />
            <span>Download PDF</span>
          </button>

          <button
            type="button"
            onClick={handleShareWhatsApp}
            className="px-3.5 py-2 bg-emerald-50 hover:bg-emerald-100 text-[#047857] border border-emerald-200 rounded-xl font-bold text-xs shadow-2xs flex items-center gap-1.5 cursor-pointer transition-colors"
          >
            <Share2 className="w-4 h-4 text-[#047857]" />
            <span>Share WhatsApp</span>
          </button>

          {invoice.status !== 'Cancelled' && !(Number(invoice.returnedAmount) > 0) && (
            <button
              type="button"
              onClick={handleOpenCancelModal}
              className="px-3 py-2 bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 rounded-xl font-bold text-xs shadow-2xs flex items-center gap-1.5 cursor-pointer transition-colors"
            >
              <Ban className="w-4 h-4 text-red-600" />
              <span>Cancel Bill</span>
            </button>
          )}
        </div>
      </div>

      <SalesReturnSection invoice={invoice} invoiceId={invoiceId} shopSettings={shopSettings} />

      {/* Cancel Confirmation Modal Dialog */}
      {isCancelModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 font-sans text-xs"
          onClick={handleCloseCancelModal}
        >
          <div
            className="bg-white rounded-2xl max-w-md w-full shadow-2xl border border-gray-100 p-5 sm:p-6 space-y-4 text-left z-50 animate-in fade-in zoom-in-95 duration-150"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header: Ban Icon + Title + Warning */}
            <div className="flex items-start gap-3.5">
              <div className="w-10 h-10 rounded-xl bg-red-50 text-red-600 flex items-center justify-center shrink-0 border border-red-100">
                <Ban className="w-5 h-5 text-red-600" />
              </div>
              <div className="space-y-1 min-w-0 flex-1">
                <h3 className="text-base font-black text-gray-900 leading-tight">Cancel Invoice #{invoice.invoiceNumber}?</h3>
                <p className="text-xs text-gray-600 font-medium">
                  ⚠️ This action cannot be undone. Cancelling this invoice will:
                </p>
              </div>
            </div>

            {/* Instruction Box */}
            <div className="p-3 bg-amber-50/80 rounded-xl border border-amber-200/90 text-xs text-gray-700 space-y-1 font-medium">
              <p>• Restore deducted inventory stock to product batches</p>
              <p>• Retain collected payments as customer advance credit</p>
              <p>• Keep this invoice record for GST Table 13 compliance</p>
            </div>

            {/* Cancellation Reason Input (Mandatory) */}
            <div className="space-y-1.5 pt-1">
              <label className="text-xs font-bold text-gray-800 block">
                Cancellation Reason <span className="text-red-500">*</span>
              </label>
              <textarea
                value={cancellationReason}
                onChange={(e) => {
                  setCancellationReason(e.target.value);
                  if (cancelErrorMsg) setCancelErrorMsg('');
                }}
                placeholder="e.g. Order cancelled by buyer / damaged goods / billing error"
                disabled={cancelMutation.isPending}
                rows={3}
                className="w-full p-2.5 bg-gray-50 border border-gray-300 rounded-xl text-xs text-gray-900 placeholder:text-gray-400 focus:outline-none focus:border-red-500 focus:ring-2 focus:ring-red-100 transition-all disabled:opacity-60 resize-none"
                autoFocus
              />
            </div>

            {cancelErrorMsg && (
              <div className="p-2.5 bg-red-50 text-red-700 rounded-xl border border-red-200 text-xs font-medium flex items-start gap-1.5">
                <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
                <span>{cancelErrorMsg}</span>
              </div>
            )}

            {/* Modal Actions */}
            <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-gray-100">
              <button
                type="button"
                onClick={handleCloseCancelModal}
                disabled={cancelMutation.isPending}
                className="px-4 py-2 bg-white border border-gray-200 hover:bg-gray-100 text-gray-700 font-bold rounded-xl text-xs cursor-pointer transition-colors disabled:opacity-50"
              >
                Keep Bill
              </button>
              <button
                type="button"
                onClick={handleConfirmCancel}
                disabled={!cancellationReason.trim() || cancelMutation.isPending}
                className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white font-bold rounded-xl text-xs shadow-2xs cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-1.5 transition-all"
              >
                {cancelMutation.isPending ? (
                  <>
                    <div className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin shrink-0" />
                    <span>Cancelling...</span>
                  </>
                ) : (
                  <>
                    <Ban className="w-3.5 h-3.5 shrink-0" />
                    <span>Confirm Cancel</span>
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Main Printable Tax Invoice Document Card */}
      <PrintableInvoice invoice={invoice} shopSettings={shopSettings} />

      {/* ZOHO / VYAPAR / TALLY STYLE INVOICE DOCUMENT PREVIEW MODAL */}
      {isWhatsappPreviewOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 font-sans text-xs"
          onClick={() => setIsWhatsappPreviewOpen(false)}
        >
          <div
            className="bg-white rounded-2xl max-w-5xl w-full shadow-2xl border border-gray-100 p-5 space-y-4 z-50 max-h-[92vh] flex flex-col justify-between"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div className="flex items-center justify-between pb-3 border-b border-gray-100">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-xl bg-emerald-50 text-[#047857] flex items-center justify-center border border-emerald-200 font-bold shrink-0">
                  <FileText className="w-5 h-5" />
                </div>
                <div>
                  <h2 className="text-base font-extrabold text-gray-900">Tax Invoice Document Preview</h2>
                  <p className="text-[11px] text-gray-500 font-medium">
                    Official Tax Invoice #{invoice.invoiceNumber} • Ready to Print, Download, or Share
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setIsWhatsappPreviewOpen(false)}
                className="p-1 text-gray-400 hover:text-gray-700 rounded-lg hover:bg-gray-100 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Main Content Grid: CENTER PAPER DOCUMENT PREVIEW (col-span-8) & RIGHT SIDEBAR PANEL (col-span-4) */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 flex-1 overflow-hidden">
              
              {/* CENTER COLUMN: ACTUAL INVOICE DOCUMENT PAPER PREVIEW */}
              <div className="lg:col-span-8 bg-slate-100/80 p-4 rounded-2xl border border-slate-200 overflow-y-auto max-h-[64vh] shadow-inner space-y-4">
                <PrintableInvoice invoice={invoice} shopSettings={shopSettings} />
              </div>

              {/* RIGHT SIDEBAR COLUMN: WHATSAPP OPTIONS & MESSAGE PANEL */}
              <div className="lg:col-span-4 space-y-4 flex flex-col justify-between bg-gray-50/80 p-4 rounded-2xl border border-gray-200 text-xs">
                <div className="space-y-3">
                  <div className="flex items-center gap-2 font-extrabold text-gray-900 text-xs border-b border-gray-200 pb-2">
                    <MessageSquare className="w-4 h-4 text-[#047857]" />
                    <span>WhatsApp Share Options</span>
                  </div>

                  <div className="space-y-1.5">
                    <label className="font-bold text-gray-700 block text-[11px]">Editable WhatsApp Message</label>
                    <textarea
                      rows={8}
                      value={editableMessage}
                      onChange={(e) => setEditableMessage(e.target.value)}
                      className="w-full p-2.5 bg-white border border-gray-300 rounded-xl font-mono text-[11px] text-gray-900 focus:outline-none focus:ring-2 focus:ring-[#047857]/20 resize-none"
                    />
                  </div>

                  <div className="space-y-2 pt-1 border-t border-gray-200">
                    <span className="text-[10px] font-extrabold text-gray-400 uppercase tracking-wider block">Attachment Options</span>
                    <label className="flex items-center gap-2 cursor-pointer font-bold text-gray-700 text-[11px]">
                      <input type="checkbox" checked={attachPdf} onChange={(e) => setAttachPdf(e.target.checked)} className="rounded text-[#047857]" />
                      <span>Attach Invoice PDF Document</span>
                    </label>
                  </div>
                </div>

                <div className="p-3 bg-emerald-50 text-[#047857] border border-emerald-200 rounded-xl text-[11px] font-medium space-y-1">
                  <span className="font-bold block">📎 Attachment Note:</span>
                  <span>Share WhatsApp will download the Invoice PDF locally and open WhatsApp Web with pre-formatted text.</span>
                </div>
              </div>

            </div>

            {/* Modal Bottom Bar: Download PDF | Print | Share WhatsApp */}
            <div className="flex items-center justify-between pt-3 border-t border-gray-100">
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleDownloadPdf}
                  className="px-4 py-2.5 bg-gray-100 hover:bg-gray-200 text-gray-800 font-extrabold rounded-xl text-xs flex items-center gap-1.5 cursor-pointer shadow-2xs"
                >
                  <Download className="w-4 h-4 text-gray-600" />
                  <span>Download PDF</span>
                </button>
                <button
                  type="button"
                  onClick={handlePrint}
                  className="px-4 py-2.5 bg-gray-100 hover:bg-gray-200 text-gray-800 font-extrabold rounded-xl text-xs flex items-center gap-1.5 cursor-pointer shadow-2xs"
                >
                  <Printer className="w-4 h-4 text-gray-600" />
                  <span>Print Invoice</span>
                </button>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setIsWhatsappPreviewOpen(false)}
                  className="px-4 py-2.5 bg-gray-100 hover:bg-gray-200 text-gray-700 font-bold rounded-xl text-xs cursor-pointer"
                >
                  Close
                </button>
                <button
                  type="button"
                  onClick={handleSendFinalWhatsApp}
                  className="px-5 py-2.5 bg-[#047857] hover:bg-[#036448] text-white font-extrabold rounded-xl text-xs shadow-2xs flex items-center gap-2 cursor-pointer transition-all"
                >
                  <MessageSquare className="w-4 h-4" />
                  <span>Share WhatsApp</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* INVOICE READY TO SHARE SUCCESS DIALOG */}
      {isSuccessDialogOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 font-sans text-xs"
          onClick={() => setIsSuccessDialogOpen(false)}
        >
          <div
            className="bg-white rounded-2xl max-w-lg w-full shadow-2xl border border-gray-100 p-6 space-y-5 z-50 animate-in fade-in zoom-in-95 duration-150"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Success Header */}
            <div className="flex items-start gap-4">
              <div className="w-12 h-12 rounded-2xl bg-emerald-50 text-[#047857] flex items-center justify-center border border-emerald-200 shrink-0 font-bold">
                <CheckCircle2 className="w-6 h-6 text-[#047857]" />
              </div>
              <div className="space-y-1">
                <h2 className="text-base font-extrabold text-gray-900 leading-tight">Invoice Ready to Share</h2>
                <p className="text-xs text-gray-500 font-medium">WhatsApp opened in new tab • PDF downloaded to computer</p>
              </div>
            </div>

            {/* Success Message Body */}
            <div className="bg-emerald-50/70 p-4 rounded-xl border border-emerald-200/80 space-y-2 text-xs text-gray-800">
              <p className="font-semibold leading-relaxed">
                Your Invoice PDF has been downloaded successfully. WhatsApp has been opened with the message already prepared. Please click the <span className="font-extrabold text-[#047857]">📎 (Attach)</span> icon in WhatsApp, select the downloaded Invoice PDF, and send it to the customer.
              </p>
            </div>

            {/* Downloads Location Note */}
            <div className="p-3 bg-gray-50 rounded-xl border border-gray-200 text-[11px] text-gray-600 flex items-center gap-2">
              <Download className="w-4 h-4 text-gray-400 shrink-0" />
              <span>The Invoice PDF has been saved to your browser's default <strong>Downloads</strong> folder.</span>
            </div>

            {/* Footer Action Buttons */}
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-gray-100">
              <button
                type="button"
                onClick={() => {
                  handleDownloadPdf();
                }}
                className="px-4 py-2 bg-gray-100 hover:bg-gray-200 text-gray-800 font-bold rounded-xl text-xs flex items-center gap-1.5 cursor-pointer shadow-2xs"
              >
                <Download className="w-4 h-4 text-gray-600" />
                <span>Download Again</span>
              </button>

              <button
                type="button"
                onClick={() => setIsSuccessDialogOpen(false)}
                className="px-5 py-2 bg-[#047857] hover:bg-[#036448] text-white font-extrabold rounded-xl text-xs shadow-2xs cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
