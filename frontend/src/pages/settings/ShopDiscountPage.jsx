import { useState, useMemo } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Tag, Save, CheckCircle2, Percent, IndianRupee, AlertCircle } from 'lucide-react';
import { settingService } from '../../services/settingService';
import { masterService } from '../../services/masterService';
import { toast } from '../../contexts/ToastContext';
import { useAuth } from '../../contexts/AuthContext';
import { getSafeErrorMessage } from '../../utils/apiError';
import { formatISTDateInput } from '../../utils/dateUtils';
import { SHOP_DISCOUNT_APPLICABILITY } from '../../utils/pricing';

export default function ShopDiscountPage() {
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const currentUserId = user?.id || user?._id;

  const { data: discountApi, isLoading } = useQuery({
    queryKey: ['shop-discount', currentUserId],
    queryFn: () => settingService.getShopDiscount(),
    enabled: Boolean(currentUserId),
  });

  const { data: categoriesApi } = useQuery({
    queryKey: ['categories-master', currentUserId],
    queryFn: () => masterService.getCategories({ isActive: true }),
    enabled: Boolean(currentUserId),
    staleTime: 5 * 60 * 1000,
  });

  const categoryOptions = useMemo(
    () => categoriesApi?.data?.categories || categoriesApi?.categories || [],
    [categoriesApi]
  );

  const discountData = discountApi?.data?.data || discountApi?.data;

  const [draftDiscount, setDraftDiscount] = useState(null);

  const isEnabled = draftDiscount?.isEnabled ?? (discountData ? Boolean(discountData.isEnabled) : false);
  const discountType = draftDiscount?.discountType ?? (discountData?.discountType === 'amount' ? 'amount' : 'percentage');
  const discountValue = draftDiscount?.discountValue ?? (discountData ? Number(discountData.discountValue || 0) : 0);
  const startDate = draftDiscount?.startDate ?? formatISTDateInput(discountData?.startDate);
  const endDate = draftDiscount?.endDate ?? formatISTDateInput(discountData?.endDate);
  const applicabilityMode = draftDiscount?.applicabilityMode ?? (discountData?.applicabilityMode || SHOP_DISCOUNT_APPLICABILITY.ALL_PRODUCTS);
  const applicableCategories = useMemo(
    () =>
      draftDiscount?.applicableCategories ??
      (Array.isArray(discountData?.applicableCategories)
        ? discountData.applicableCategories.map((c) => String(c?._id || c))
        : []),
    [draftDiscount, discountData]
  );
  const notes = draftDiscount?.notes ?? (discountData?.notes || '');

  const updateDraftField = (field, val) => {
    setDraftDiscount((prev) => ({
      isEnabled: prev?.isEnabled ?? isEnabled,
      discountType: prev?.discountType ?? discountType,
      discountValue: prev?.discountValue ?? discountValue,
      startDate: prev?.startDate ?? startDate,
      endDate: prev?.endDate ?? endDate,
      applicabilityMode: prev?.applicabilityMode ?? applicabilityMode,
      applicableCategories: prev?.applicableCategories ?? applicableCategories,
      notes: prev?.notes ?? notes,
      [field]: val,
    }));
  };
  const setIsEnabled = (val) => updateDraftField('isEnabled', val);
  const setDiscountType = (val) => updateDraftField('discountType', val);
  const setDiscountValue = (val) => updateDraftField('discountValue', val);
  const setStartDate = (val) => updateDraftField('startDate', val);
  const setEndDate = (val) => updateDraftField('endDate', val);
  const setApplicabilityMode = (val) => updateDraftField('applicabilityMode', val);
  const setApplicableCategories = (val) => updateDraftField('applicableCategories', val);
  const setNotes = (val) => updateDraftField('notes', val);

  const [saveSuccess, setSaveSuccess] = useState(false);
  const [saveErrorMsg, setSaveErrorMsg] = useState('');

  const updateDiscountMutation = useMutation({
    mutationFn: (data) => settingService.updateShopDiscount(data),
    onSuccess: () => {
      setDraftDiscount(null);
      queryClient.invalidateQueries({ queryKey: ['shop-discount'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard-summary'] });
      queryClient.invalidateQueries({ queryKey: ['dashboard-overview'] });
      toast.success('Shop discount settings updated successfully');
      setSaveSuccess(true);
      setSaveErrorMsg('');
      setTimeout(() => setSaveSuccess(false), 5000);
    },
    onError: (err) => {
      const msg = getSafeErrorMessage(err, 'Failed to update shop discount settings');
      toast.error('Failed to update shop discount settings', { description: msg });
      setSaveErrorMsg(msg);
      setSaveSuccess(false);
    },
  });

  const handleSave = (e) => {
    e.preventDefault();
    setSaveSuccess(false);
    setSaveErrorMsg('');
    const numValue = Number(discountValue);
    if (!Number.isFinite(numValue) || numValue < 0) {
      setSaveErrorMsg('Discount value must be a valid non-negative number');
      return;
    }
    if (discountType === 'percentage' && numValue > 100) {
      setSaveErrorMsg('Percentage discount cannot exceed 100%');
      return;
    }
    if (startDate && endDate && startDate > endDate) {
      setSaveErrorMsg('Start date cannot be later than end date');
      return;
    }
    if (applicabilityMode === SHOP_DISCOUNT_APPLICABILITY.SELECTED_CATEGORIES && applicableCategories.length === 0) {
      setSaveErrorMsg('Please select at least one category for category-based shop discount');
      return;
    }
    updateDiscountMutation.mutate({
      isEnabled,
      discountType,
      discountValue: numValue,
      startDate: startDate || null,
      endDate: endDate || null,
      applicabilityMode,
      applicableCategories:
        applicabilityMode === SHOP_DISCOUNT_APPLICABILITY.SELECTED_CATEGORIES ? applicableCategories : [],
      notes: notes.trim(),
    });
  };

  if (isLoading) {
    return (
      <div className="p-8 text-center bg-white rounded-2xl border border-slate-200 font-sans">
        <div className="inline-block h-6 w-6 animate-spin rounded-full border-2 border-emerald-700 border-t-transparent" />
        <p className="mt-2 text-xs font-semibold text-slate-500">Loading Shop Discount Settings...</p>
      </div>
    );
  }

  return (
    <form onSubmit={handleSave} className="bg-white p-5 sm:p-6 rounded-2xl border border-gray-200 shadow-2xs space-y-6 font-sans">
      {/* Page Header */}
      <div className="flex items-center justify-between pb-4 border-b border-gray-100">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-emerald-50 text-emerald-700 flex items-center justify-center border border-emerald-100">
            <Tag className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-base font-extrabold text-gray-900">Shop Discount Configuration</h2>
            <p className="text-xs text-slate-500 font-medium">Apply automated store-wide percentage or fixed discounts on customer bills.</p>
          </div>
        </div>

        <button
          type="submit"
          disabled={updateDiscountMutation.isPending}
          className="px-5 py-2.5 bg-[#047857] hover:bg-[#036448] text-white rounded-xl text-xs font-bold flex items-center gap-2 shadow-2xs cursor-pointer disabled:opacity-50 transition-all"
        >
          <Save className="w-4 h-4" />
          <span>{updateDiscountMutation.isPending ? 'Saving...' : 'Save Discount Settings'}</span>
        </button>
      </div>

      {saveSuccess && (
        <div className="p-3 bg-emerald-50 border border-emerald-200 text-emerald-800 rounded-xl flex items-center gap-2 text-xs font-bold animate-fadeIn">
          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
          <span>Shop Discount settings saved successfully! All new bills will immediately use these settings.</span>
        </div>
      )}

      {saveErrorMsg && (
        <div className="p-3 bg-rose-50 border border-rose-200 text-rose-800 rounded-xl flex items-center gap-2 text-xs font-bold animate-fadeIn">
          <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
          <span>{saveErrorMsg}</span>
        </div>
      )}

      {/* Main Form Fields */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {/* Enable / Disable Status */}
        <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200 space-y-3">
          <div className="flex items-center justify-between">
            <div>
              <span className="text-xs font-extrabold text-slate-900 block">Enable Shop Discount</span>
              <span className="text-[11px] text-slate-500 font-medium font-semibold">Turn global bill discount ON or OFF.</span>
            </div>
            <button
              type="button"
              onClick={() => setIsEnabled(!isEnabled)}
              className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
                isEnabled ? 'bg-[#047857]' : 'bg-slate-300'
              }`}
            >
              <span
                className={`pointer-events-none inline-block h-5 w-5 transform rounded-full bg-white shadow-sm ring-0 transition duration-200 ease-in-out ${
                  isEnabled ? 'translate-x-5' : 'translate-x-0'
                }`}
              />
            </button>
          </div>
          <div className="pt-2 border-t border-slate-200/60 flex items-center gap-2 text-xs">
            <span className="font-semibold text-slate-600">Status:</span>
            <span className={`font-bold px-2 py-0.5 rounded-md ${isEnabled ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-700'}`}>
              {isEnabled ? 'ACTIVE (Applied to all new bills)' : 'DISABLED (No discount applied)'}
            </span>
          </div>
        </div>

        {/* Discount Type */}
        <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200 space-y-3">
          <label className="text-xs font-extrabold text-slate-900 block">Discount Type</label>
          <div className="grid grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => setDiscountType('percentage')}
              className={`flex items-center justify-center gap-2 p-3 rounded-xl border text-xs font-bold cursor-pointer transition-all ${
                discountType === 'percentage'
                  ? 'bg-emerald-700 text-white border-emerald-700 shadow-2xs'
                  : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
              }`}
            >
              <Percent className="w-4 h-4" />
              <span>Percentage (%)</span>
            </button>

            <button
              type="button"
              onClick={() => setDiscountType('amount')}
              className={`flex items-center justify-center gap-2 p-3 rounded-xl border text-xs font-bold cursor-pointer transition-all ${
                discountType === 'amount'
                  ? 'bg-emerald-700 text-white border-emerald-700 shadow-2xs'
                  : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
              }`}
            >
              <IndianRupee className="w-4 h-4" />
              <span>Fixed Amount (₹)</span>
            </button>
          </div>
        </div>

        {/* Discount Value */}
        <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200 space-y-2">
          <label className="text-xs font-extrabold text-slate-900 block">
            Discount Value ({discountType === 'percentage' ? '%' : '₹'}) *
          </label>
          <div className="relative">
            <input
              type="number"
              min="0"
              step="any"
              required
              value={discountValue}
              onChange={(e) => setDiscountValue(e.target.value)}
              placeholder={discountType === 'percentage' ? 'e.g. 5 for 5%' : 'e.g. 50 for ₹50'}
              className="w-full h-10 px-3.5 bg-white border border-slate-300 rounded-xl text-sm font-bold text-slate-900 focus:outline-none focus:border-[#047857]"
            />
          </div>
          <p className="text-[11px] text-slate-500 font-medium">
            {discountType === 'percentage'
              ? 'Example: Entering 15 applies a 15% shop discount on the eligible net amount after product discounts.'
              : 'Example: Entering 50 subtracts a flat ₹50 shop discount from the eligible net amount (capped to prevent negative totals).'}
          </p>
        </div>

        {/* Shop Discount Applicability */}
        <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200 space-y-2.5">
          <label className="text-xs font-extrabold text-slate-900 block">Apply Shop Discount On *</label>
          <select
            value={applicabilityMode}
            onChange={(e) => setApplicabilityMode(e.target.value)}
            className="w-full h-10 px-3.5 bg-white border border-slate-300 rounded-xl text-xs font-bold text-slate-900 focus:outline-none focus:border-[#047857]"
          >
            <option value={SHOP_DISCOUNT_APPLICABILITY.ALL_PRODUCTS}>All Products (on net after product discount)</option>
            <option value={SHOP_DISCOUNT_APPLICABILITY.SELECTED_CATEGORIES}>Selected Categories</option>
            <option value={SHOP_DISCOUNT_APPLICABILITY.EXCLUDE_PRODUCT_DISCOUNT}>Exclude Products Already Having Product Discount</option>
          </select>
          {applicabilityMode === SHOP_DISCOUNT_APPLICABILITY.SELECTED_CATEGORIES ? (
            <div className="max-h-32 overflow-y-auto p-2.5 bg-white border border-slate-200 rounded-xl grid grid-cols-2 gap-2">
              {categoryOptions.length === 0 ? (
                <span className="text-[11px] text-slate-500 col-span-2">No active categories available.</span>
              ) : (
                categoryOptions.map((cat) => {
                  const catId = String(cat._id);
                  const checked = applicableCategories.includes(catId);
                  return (
                    <label key={catId} className="flex items-center gap-2 text-xs font-medium text-slate-800 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => {
                          const nextCats = e.target.checked
                            ? [...applicableCategories, catId]
                            : applicableCategories.filter((id) => id !== catId);
                          setApplicableCategories(nextCats);
                        }}
                        className="rounded border-slate-300 text-[#047857] focus:ring-emerald-500"
                      />
                      <span className="truncate">{cat.name}</span>
                    </label>
                  );
                })
              )}
            </div>
          ) : (
            <p className="text-[11px] text-slate-500 font-medium">
              {applicabilityMode === SHOP_DISCOUNT_APPLICABILITY.EXCLUDE_PRODUCT_DISCOUNT
                ? 'Only items without an active product discount will receive the shop discount.'
                : 'Applies sequentially to remaining net amounts after any product discounts.'}
            </p>
          )}
        </div>

        {/* Start Date & End Date (Optional) */}
        <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200 space-y-2">
          <label className="text-xs font-extrabold text-slate-900 block">Start Date (Optional)</label>
          <input
            type="date"
            value={startDate}
            onChange={(e) => setStartDate(e.target.value)}
            className="w-full h-10 px-3.5 bg-white border border-slate-300 rounded-xl text-xs font-semibold text-slate-900 focus:outline-none focus:border-[#047857]"
          />
          <p className="text-[11px] text-slate-500 font-medium">Optional offer start date (IST).</p>
        </div>

        <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200 space-y-2">
          <label className="text-xs font-extrabold text-slate-900 block">End Date (Optional)</label>
          <input
            type="date"
            value={endDate}
            onChange={(e) => setEndDate(e.target.value)}
            className="w-full h-10 px-3.5 bg-white border border-slate-300 rounded-xl text-xs font-semibold text-slate-900 focus:outline-none focus:border-[#047857]"
          />
          <p className="text-[11px] text-slate-500 font-medium">Optional offer end date (IST). Must not precede start date.</p>
        </div>

        {/* Notes / Reason */}
        <div className="md:col-span-2 p-4 bg-slate-50 rounded-2xl border border-slate-200 space-y-2">
          <label className="text-xs font-extrabold text-slate-900 block">Discount Notes / Promotion Title</label>
          <input
            type="text"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="e.g. Festival Offer / Flat 5% OFF"
            className="w-full h-10 px-3.5 bg-white border border-slate-300 rounded-xl text-xs font-medium text-slate-900 focus:outline-none focus:border-[#047857]"
          />
        </div>
      </div>
    </form>
  );
}
