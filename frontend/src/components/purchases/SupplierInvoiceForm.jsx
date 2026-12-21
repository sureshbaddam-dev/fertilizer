import { Plus, Phone, MapPin, Calendar, Pencil, Wallet, Clock, BarChart2, ArrowRight } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import SmartMasterSelect from '../ui/SmartMasterSelect';
import { formatAmount } from '../../utils/money';

export default function SupplierInvoiceForm({
  suppliers = [],
  supplierId,
  setSupplierId,
  purchaseNumber = 'PUR-20260909-58216',
  purchaseDate,
  setPurchaseDate,
  paidAmount,
  setPaidAmount,
  onPaidAmountChange,
  totalInvoiceAmount = 0,
  advanceUsed = 0,
  payableAfterAdvance = 0,
  dueAmount = 0,
  finalSupplierBalance = 0,
  payment = null,
  paymentError = null,
  hasItems = false,
  onOpenAddSupplier,
}) {
  const navigate = useNavigate();
  const selectedSupplier = suppliers.find((s) => s._id === supplierId || s.id === supplierId);
  const prevOutstanding = Number(selectedSupplier?.outstandingBalance || 0);

  // Format purchase date for display if needed
  const formattedDate = purchaseDate || new Date().toISOString().split('T')[0];

  const handlePaidChange = (val) => {
    if (onPaidAmountChange) {
      onPaidAmountChange(val);
    } else {
      setPaidAmount(val);
    }
  };

  return (
    <div className="bg-white p-4 sm:p-5 rounded-2xl border border-gray-200/80 shadow-2xs space-y-4 font-sans">
      {/* 1. Section Header */}
      <div className="flex items-start gap-2.5">
        <span className="w-5 h-5 rounded-full bg-[#00783C] text-white flex items-center justify-center text-[11px] font-bold shrink-0 mt-0.5 shadow-2xs">
          1
        </span>
        <div>
          <h2 className="text-[15px] font-bold text-gray-900 leading-tight">Supplier &amp; Purchase Details</h2>
          <p className="text-[12px] text-gray-500 font-normal mt-0.5">Select supplier and enter purchase information</p>
        </div>
      </div>

      {/* Row 1: Supplier, Supplier Contact Number, Supplier Address */}
      <div className="grid grid-cols-1 md:grid-cols-12 gap-3.5 items-start">
        {/* Supplier Dropdown with + New button */}
        <div className="md:col-span-4 space-y-1">
          <label className="text-[12px] font-semibold text-gray-700 block">Supplier *</label>
          <div className="flex items-center gap-2">
            <div className="flex-1">
              <SmartMasterSelect
                options={suppliers}
                value={supplierId}
                onChange={setSupplierId}
                placeholder="Select Supplier"
                showSearchInput={false}
              />
            </div>
            <button
              type="button"
              onClick={() => onOpenAddSupplier()}
              className="h-[38px] px-3 bg-[#ECFDF5] text-[#00783C] border border-[#A7F3D0] rounded-xl hover:bg-[#D1FAE5] flex items-center gap-1 transition-colors text-xs font-bold shrink-0 cursor-pointer shadow-2xs"
              title="Add New Supplier"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>New</span>
            </button>
          </div>
        </div>

        {/* Supplier Contact Number */}
        <div className="md:col-span-4 space-y-1">
          <label className="text-[12px] font-semibold text-gray-700 block">Supplier Contact Number</label>
          <div className="relative">
            <Phone className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              type="text"
              readOnly
              value={selectedSupplier?.mobile || ''}
              placeholder="Enter contact number"
              className="w-full h-[38px] pl-9 pr-3 bg-gray-50/60 border border-gray-200 rounded-xl text-xs text-gray-800 font-medium placeholder-gray-400 cursor-not-allowed focus:outline-none"
            />
          </div>
        </div>

        {/* Supplier Address */}
        <div className="md:col-span-4 space-y-1">
          <label className="text-[12px] font-semibold text-gray-700 block">Supplier Address</label>
          <div className="relative">
            <MapPin className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              type="text"
              readOnly
              value={selectedSupplier?.address || ''}
              placeholder="Select or enter address"
              className="w-full h-[38px] pl-9 pr-3 bg-gray-50/60 border border-gray-200 rounded-xl text-xs text-gray-800 font-medium placeholder-gray-400 cursor-not-allowed truncate focus:outline-none"
              title={selectedSupplier?.address || ''}
            />
          </div>
        </div>
      </div>

      {/* Row 2: Purchase No. card & Purchase Date card */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
        {/* Left: Purchase No. */}
        <div className="bg-[#ECFDF5]/70 border border-[#A7F3D0]/80 rounded-xl p-3 flex items-center justify-between shadow-2xs">
          <div>
            <span className="text-[11px] font-medium text-gray-500 block leading-tight">Purchase No.</span>
            <div className="flex items-center gap-1.5 mt-0.5">
              <span className="text-xs sm:text-sm font-bold font-mono text-[#00783C]">
                {purchaseNumber}
              </span>
              <Pencil className="w-3 h-3 text-[#00783C]/70" />
            </div>
          </div>
        </div>

        {/* Right: Purchase Date without underline */}
        <div className="bg-[#ECFDF5]/70 border border-[#A7F3D0]/80 rounded-xl p-3 flex items-center justify-between shadow-2xs">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-white/90 border border-[#A7F3D0] flex items-center justify-center text-[#00783C] shrink-0 shadow-2xs">
              <Calendar className="w-4 h-4" />
            </div>
            <div>
              <span className="text-[11px] font-medium text-gray-500 block leading-tight">Purchase Date</span>
              <input
                type="date"
                value={formattedDate}
                onChange={(e) => setPurchaseDate(e.target.value)}
                className="bg-transparent font-bold text-xs sm:text-sm text-gray-800 focus:outline-none cursor-pointer py-0.5 border-0"
              />
            </div>
          </div>
        </div>
      </div>

      {/* Row 3: 4 Financial Summary Stat Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-0.5">
        {/* 1. Invoice Total */}
        <div className="p-3 bg-emerald-50/50 border border-emerald-100/90 rounded-xl flex items-center gap-3 shadow-2xs">
          <div className="w-9 h-9 rounded-full bg-emerald-100 text-[#00783C] flex items-center justify-center text-sm font-bold shrink-0">
            ₹
          </div>
          <div className="min-w-0">
            <span className="text-[11px] text-gray-500 font-medium block leading-tight">Invoice Total</span>
            <span className="text-xs sm:text-sm font-bold text-gray-900 block truncate mt-0.5">
              ₹ {formatAmount(totalInvoiceAmount)}
            </span>
            {advanceUsed > 0 && (
              <span className="text-[10px] text-[#00783C] font-semibold block truncate">
                Less: ₹{formatAmount(advanceUsed)} Advance
              </span>
            )}
          </div>
        </div>

        {/* 2. Paid Amount without underline or number spinner arrows */}
        <div className="p-3 bg-blue-50/40 border border-blue-100/90 rounded-xl flex items-center gap-3 shadow-2xs">
          <div className="w-9 h-9 rounded-full bg-blue-100 text-blue-600 flex items-center justify-center shrink-0">
            <Wallet className="w-4 h-4" />
          </div>
          <div className="min-w-0 flex-1">
            <span className="text-[11px] text-gray-500 font-medium block leading-tight">Paid Amount</span>
            <div className="flex items-center gap-1 mt-0.5">
              <span className="text-xs sm:text-sm font-bold text-gray-900 shrink-0">₹</span>
              <input
                type="number"
                min="0"
                step="0.01"
                inputMode="decimal"
                aria-label="Paid amount"
                aria-invalid={paymentError ? 'true' : 'false'}
                onFocus={(e) => e.target.select()}
                value={paidAmount ?? ''}
                onChange={(e) => handlePaidChange(e.target.value)}
                placeholder="0"
                className="w-full text-xs sm:text-sm font-bold text-gray-900 focus:outline-none bg-transparent border-0 p-0 [appearance:textfield] [&::-webkit-outer-spin-button]:appearance-none [&::-webkit-inner-spin-button]:appearance-none"
              />
            </div>
            {hasItems && payment && (
              <div className="flex flex-wrap gap-1 mt-1">
                <button type="button" onClick={() => handlePaidChange('')}
                  className="text-[10px] font-semibold px-1.5 py-0.5 rounded border border-blue-200 text-blue-700 hover:bg-blue-100 cursor-pointer">
                  Unpaid
                </button>
                {payment.payableNow > 0 && (
                  <button type="button" onClick={() => handlePaidChange(String(payment.payableNow))}
                    className="text-[10px] font-semibold px-1.5 py-0.5 rounded border border-blue-200 text-blue-700 hover:bg-blue-100 cursor-pointer">
                    {payment.previousDue > 0 ? 'Pay ' : 'Full '}₹{formatAmount(payment.payableNow)}
                  </button>
                )}
                {payment.previousDue > 0 && (
                  <button type="button" onClick={() => handlePaidChange(String(payment.maxPayable))}
                    className="text-[10px] font-semibold px-1.5 py-0.5 rounded border border-blue-200 text-blue-700 hover:bg-blue-100 cursor-pointer">
                    Bill + old dues ₹{formatAmount(payment.maxPayable)}
                  </button>
                )}
              </div>
            )}
            {paymentError ? (
              <span role="alert" className="text-[10px] text-red-600 font-semibold block leading-tight mt-0.5">
                {paymentError}
              </span>
            ) : payment && payment.toEarlierDues > 0 ? (
              <span className="text-[10px] text-blue-700 font-semibold block leading-tight mt-0.5">
                ₹{formatAmount(payment.toEarlierDues)} clears earlier dues first; ₹{formatAmount(payment.towardBill)} goes to this bill
              </span>
            ) : prevOutstanding > 0 ? (
              <span className="text-[10px] text-gray-500 font-medium block leading-tight mt-0.5">
                Earlier dues ₹{formatAmount(prevOutstanding)} are settled first
              </span>
            ) : advanceUsed > 0 && payableAfterAdvance > 0 ? (
              <span className="text-[10px] text-gray-500 font-medium block truncate">
                Net Payable: ₹{formatAmount(payableAfterAdvance)}
              </span>
            ) : null}
          </div>
        </div>

        {/* 3. Due Amount */}
        <div className="p-3 bg-amber-50/40 border border-amber-100/90 rounded-xl flex items-center gap-3 shadow-2xs">
          <div className="w-9 h-9 rounded-full bg-amber-100 text-amber-600 flex items-center justify-center shrink-0">
            <Clock className="w-4 h-4" />
          </div>
          <div className="min-w-0">
            <span className="text-[11px] text-gray-500 font-medium block leading-tight">
              Due on this bill
            </span>
            <span className={`text-xs sm:text-sm font-bold block truncate mt-0.5 ${
              dueAmount <= 0 ? 'text-[#00783C]' : 'text-amber-600'
            }`}>
              ₹ {formatAmount(dueAmount)}
            </span>
            {dueAmount === 0 && totalInvoiceAmount > 0 && (
              <span className="text-[10px] text-[#00783C] font-semibold block truncate">
                Fully Settled
              </span>
            )}
          </div>
        </div>

        {/* 4. Supplier Outstanding */}
        <div className="p-3 bg-purple-50/40 border border-purple-100/90 rounded-xl flex items-center justify-between shadow-2xs">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-full bg-purple-100 text-purple-600 flex items-center justify-center shrink-0">
              <BarChart2 className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <span className="text-[11px] text-gray-500 font-medium block leading-tight">
                {hasItems ? 'Supplier Balance After' : 'Supplier Outstanding'}
              </span>
              <span className={`text-xs sm:text-sm font-bold block truncate mt-0.5 ${
                !hasItems
                  ? prevOutstanding < 0 ? 'text-[#00783C]' : 'text-purple-900'
                  : finalSupplierBalance <= 0 ? 'text-[#00783C]' : 'text-purple-900'
              }`}>
                {!hasItems ? (
                  prevOutstanding < 0
                    ? `₹ ${formatAmount(Math.abs(prevOutstanding))} Advance Available`
                    : `₹ ${formatAmount(prevOutstanding)}`
                ) : (
                  finalSupplierBalance === 0
                    ? '₹ 0'
                    : finalSupplierBalance < 0
                    ? `-₹ ${formatAmount(Math.abs(finalSupplierBalance))} (Advance)`
                    : `₹ ${formatAmount(finalSupplierBalance)}`
                )}
              </span>
              <button
                type="button"
                onClick={() => navigate(supplierId ? `/suppliers/${supplierId}/ledger` : '/suppliers')}
                className="text-[10px] font-bold text-purple-700 hover:text-purple-900 flex items-center gap-0.5 hover:underline cursor-pointer mt-0.5"
              >
                <span>View Ledger</span>
                <ArrowRight className="w-2.5 h-2.5" />
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
