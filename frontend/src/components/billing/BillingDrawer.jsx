import React, { useEffect, useState, useMemo, useCallback, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  X,
  Printer,
  Check,
  Plus,
  Minus,
  Trash2,
  UserPlus,
  RotateCcw,
  Search,
  ShoppingBag,
  MessageSquare,
} from 'lucide-react';
import ProductAvatar from '../ui/ProductAvatar';
import { customerService } from '../../services/customerService';
import { productService } from '../../services/productService';
import { invoiceService } from '../../services/invoiceService';
import { settingService } from '../../services/settingService';
import { authService } from '../../services/authService';
import { useSettings } from '../../contexts/SettingsContext';
import { generateMonthlyStatementPdf } from '../../utils/pdfGenerator';
import { calculateCustomerStatement, buildWhatsAppStatementMessage, formatInvoiceCustomerAddress } from '../../utils/statementCalculator';
import AddCustomerModal from '../customers/AddCustomerModal';
import { printInvoiceHtml } from '../../utils/invoicePrintHelper';
import { calculateInvoiceTotals, resolveEffectiveDiscount, resolveEffectiveGstRate, isConfigured, isShopDiscountActive } from '../../utils/pricing';
import { createBillKeyTracker } from '../../utils/billSubmission';
import { sellableBatches } from '../../utils/batchSelection';
import { formatAmount, roundPaise } from '../../utils/money';
import { GENERAL_CUSTOMER_NAME, isGeneralMobileRequired } from '../../utils/customerSelection';
import { setUnsavedBill } from '../../utils/unsavedBill';
import { useT } from '../../i18n';
import { toast } from '../../contexts/ToastContext';
import { billSaveErrorToast, isRejectedByServer } from '../../utils/apiError';
import { getSalePrice } from '../../utils/productPrice';
import { billDraft, buildDraftContent, restoreCartItems } from '../../utils/billDraft';
import BillDraftPrompt from './BillDraftPrompt';

// The saved invoice of an earlier attempt to save this bill, or null. Throws when the server cannot be
// asked: then the bill must not be sent under a new key either.
async function findSavedAttempt(keys) {
  for (const key of keys) {
    const res = await invoiceService.getSaveAttempt(key);
    const result = res?.data || res;
    if (result?.saved) return result.invoice;
  }
  return null;
}

// Memoized Cart Item Row Component to isolate re-renders on quantity / price input
const CartItemRow = React.memo(function CartItemRow({
  item,
  onUpdateQty,
  onDirectQtyInput,
  onUpdatePrice,
  onDeleteItem,
}) {
  const targetId = item.originalProductId || item.id;
  const lineTotalVal = item.lineTotal !== undefined ? item.lineTotal : (item.qty * item.price);

  return (
    <div className="p-2 sm:p-2.5 hover:bg-gray-50/60 transition-colors flex items-center justify-between gap-2 text-xs">
      {/* 1. Product Image & Name */}
      <div className="flex items-center gap-2 min-w-0 flex-1">
        <ProductAvatar src={item.image} name={item.name} size={32} />
        <div className="min-w-0">
          <span className="font-bold text-gray-900 block text-xs truncate leading-tight" title={item.name}>
            {item.name}
          </span>
          <span className="text-[10px] text-gray-500 font-medium truncate block">
            {item.brand}{item.batchNumber ? ` • Batch: ${item.batchNumber}` : ''}
          </span>
          {item.discountVal > 0 && (
            <span className="text-[10px] font-semibold text-emerald-700 bg-emerald-50 px-1.5 py-0.5 rounded border border-emerald-200 block w-fit mt-0.5">
              Discount: {item.discountType === 'Percentage' ? `${item.discountVal}%` : `₹${item.discountVal}`}
            </span>
          )}
          {item.isFifoSplit && item.fifoSplitNotice && (
            <span className="text-[9.5px] font-semibold text-amber-700 bg-amber-50 border border-amber-200/80 px-1.5 py-0.5 rounded block mt-0.5 leading-tight">
              ✨ {item.fifoSplitNotice}
            </span>
          )}
        </div>
      </div>

      {/* 2. Qty Counter (Buttons + Direct Typing) */}
      <div className="flex items-center border border-gray-200 rounded-lg overflow-hidden bg-white shrink-0">
        <button
          type="button"
          onClick={() => onUpdateQty(targetId, -1)}
          className="px-1.5 py-0.5 bg-gray-50 hover:bg-gray-100 text-gray-600 font-bold transition-colors cursor-pointer"
          title="Decrease Qty"
        >
          <Minus className="w-3 h-3" />
        </button>
        <input
          type="number"
          min="1"
          onFocus={(e) => e.target.select()}
          value={item.qty}
          onChange={(e) => onDirectQtyInput(targetId, e.target.value)}
          className="w-12 h-6 text-center font-mono font-bold text-gray-900 text-xs focus:outline-none focus:bg-emerald-50 border-x border-gray-200"
          title="Click to type quantity"
        />
        <button
          type="button"
          onClick={() => onUpdateQty(targetId, 1)}
          className="px-1.5 py-0.5 bg-gray-50 hover:bg-gray-100 text-gray-600 font-bold transition-colors cursor-pointer"
          title="Increase Qty"
        >
          <Plus className="w-3 h-3" />
        </button>
      </div>

      {/* 3. Selling Price (Editable) */}
      <div className="w-18 sm:w-20 shrink-0">
        <input
          type="number"
          value={item.price}
          onChange={(e) => onUpdatePrice(targetId, e.target.value)}
          className="w-full h-7 px-1 bg-gray-50 border border-gray-200 rounded-lg font-mono font-bold text-right text-xs focus:outline-none focus:border-[#00783C]"
        />
      </div>

      {/* 4. Line Amount = Qty x Effective Selling Price */}
      <div className="w-20 text-right font-mono font-extrabold text-gray-900 text-xs shrink-0">
        ₹ {formatAmount(lineTotalVal)}
      </div>

      {/* 5. Delete Button */}
      <button
        type="button"
        onClick={() => onDeleteItem(targetId)}
        className="p-1 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded-lg transition-colors cursor-pointer shrink-0"
        title="Remove item"
      >
        <Trash2 className="w-3.5 h-3.5" />
      </button>
    </div>
  );
});

export default function BillingDrawer({ isOpen, onOpen, onClose, quickAddedProduct, presetCustomer, presetKey }) {
  const queryClient = useQueryClient();
  const t = useT();
  const currentUser = authService.getCurrentUser();
  const currentUserId = currentUser?.id || currentUser?._id;

  // Cart Items State
  const [items, setItems] = useState([]);

  // Customer Mode State: 'general' (Default) or 'add'
  const [customerMode, setCustomerMode] = useState('general');

  // General Customer Details (Default to empty with placeholder)
  const [generalName, setGeneralName] = useState('');
  const [generalMobile, setGeneralMobile] = useState('');
  // Set when Billing was opened from the General Customer button: the bill is saved under the
  // "General Customer" identity and the mobile number becomes optional.
  const [generalIdentityPreset, setGeneralIdentityPreset] = useState(false);

  // Customer Autocomplete Field State
  const [customerInput, setCustomerInput] = useState('');
  const [debouncedCustomerInput, setDebouncedCustomerInput] = useState('');
  const [isCustomerDropdownOpen, setIsCustomerDropdownOpen] = useState(false);
  const [selectedCustomer, setSelectedCustomer] = useState(null);
  const [isNewCustModalOpen, setIsNewCustModalOpen] = useState(false);
  const customerContainerRef = useRef(null);

  // In-Drawer Product Search State
  const [drawerProdSearch, setDrawerProdSearch] = useState('');
  const [debouncedDrawerProdSearch, setDebouncedDrawerProdSearch] = useState('');
  const [isDrawerProdDropdownOpen, setIsDrawerProdDropdownOpen] = useState(false);
  const [selectedProdIndex, setSelectedProdIndex] = useState(-1);
  const drawerProdRef = useRef(null);
  const drawerProdInputRef = useRef(null);

  // Bill-Level Manual Discount State ('amount' | 'percentage')
  const [manualDiscountType, setManualDiscountType] = useState('amount');
  const [manualDiscountValue, setManualDiscountValue] = useState('');

  // Editable Paid Amount & Notes State
  const [paidAmountInput, setPaidAmountInput] = useState('');
  const [isPaidAmountCustom, setIsPaidAmountCustom] = useState(false);
  const [selectedPaymentMode, setSelectedPaymentMode] = useState('Cash');
  const [notes, setNotes] = useState('');

  // Sync debounced values
  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedCustomerInput(customerInput.trim());
    }, 250);
    return () => clearTimeout(handler);
  }, [customerInput]);

  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedDrawerProdSearch(drawerProdSearch.trim());
    }, 200);
    return () => clearTimeout(handler);
  }, [drawerProdSearch]);

  // Close handler resets search UI cleanly on exit (avoiding setState inside effect)
  const resetDrawerSearchState = useCallback(() => {
    setIsDrawerProdDropdownOpen(false);
    setDrawerProdSearch('');
    setDebouncedDrawerProdSearch('');
    setSelectedProdIndex(-1);
  }, []);

  // Click outside listener for product search & customer dropdowns
  useEffect(() => {
    const handleClickOutside = (event) => {
      if (drawerProdRef.current && !drawerProdRef.current.contains(event.target)) {
        setIsDrawerProdDropdownOpen(false);
      }
      if (customerContainerRef.current && !customerContainerRef.current.contains(event.target)) {
        setIsCustomerDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Fetch Customers for Autocomplete (with debouncing and stable cache)
  const { data: drawerCustomersApi } = useQuery({
    queryKey: ['drawer-customers', currentUserId, debouncedCustomerInput],
    queryFn: () => customerService.getCustomers({ search: debouncedCustomerInput }),
    enabled: customerMode === 'add' && Boolean(isOpen) && Boolean(currentUserId),
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  const drawerCustomerOptions = useMemo(
    () => (Array.isArray(drawerCustomersApi?.data?.customers) ? drawerCustomersApi.data.customers : []),
    [drawerCustomersApi]
  );

  // Fetch Top Selling Products for In-Drawer Product Search (with stable cache)
  const { data: drawerProductsApi } = useQuery({
    queryKey: ['drawer-top-selling-products', currentUserId, debouncedDrawerProdSearch],
    queryFn: () => productService.getTopSellingProducts({ search: debouncedDrawerProdSearch }),
    enabled: isDrawerProdDropdownOpen && Boolean(isOpen) && Boolean(currentUserId),
    staleTime: 2 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  const drawerProductOptions = useMemo(
    () => drawerProductsApi?.data?.products || drawerProductsApi?.products || [],
    [drawerProductsApi]
  );

  // Fetch Active Shop Discount from Backend DB (Single Source of Truth)
  const { data: shopDiscountApi } = useQuery({
    queryKey: ['shop-discount', currentUserId],
    queryFn: () => settingService.getShopDiscount(),
    enabled: Boolean(currentUserId),
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  });

  const shopDiscountData = shopDiscountApi?.data?.data || shopDiscountApi?.data;
  const isShopDiscountEnabled = isShopDiscountActive(shopDiscountData);

  // Consume Live Shop Settings from Shared Context (Single Source of Truth)
  const { settings: shopSettingsData } = useSettings();
  const shopSettings = useMemo(() => shopSettingsData || {}, [shopSettingsData]);
  const isGstEnabled = shopSettingsData?.isGstEnabled !== false;
  const defaultGstRate = Number(shopSettingsData?.defaultGst ?? 0);
  const gstType = shopSettingsData?.gstType || 'CGST_SGST';
  const pricesIncludeGst = shopSettingsData?.pricesIncludeGst === true;
  const shopGstin = String(shopSettingsData?.gstNumber || shopSettingsData?.gstin || '').trim();
  const shopState = String(shopSettingsData?.state || '').trim();

  const [billKeyTracker] = useState(createBillKeyTracker);

  const isSelectingProdRef = useRef(false);

  // Expired batches cannot be sold, so they do not count as available
  const getProductTotalAvailableStock = useCallback((product) => {
    if (Array.isArray(product?.batches) && product.batches.some((b) => Number(b.quantityRemaining ?? b.currentStock ?? 0) > 0)) {
      return sellableBatches(product.batches).reduce((sum, b) => sum + Number(b.quantityRemaining ?? b.currentStock ?? 0), 0);
    }
    return Math.max(0, Number(product?.totalStock ?? product?.currentStock ?? product?.stock ?? 0));
  }, []);

  // Add Product to Cart with strict stock pre-validation
  const addProductToCart = useCallback((product, options = { focusSearch: false }) => {
    if (!product) return;
    isSelectingProdRef.current = true;

    // The batch the sale takes first, so the first price shown is already the one the bill charges
    const { price: pPrice, batch: saleBatch } = getSalePrice(product);

    const pId = (product._id || product.id)?.toString();
    const pName = product.name || 'Product';
    const pUnit = (product.defaultUnitId?.shortName) || product.defaultUnitId?.name || product.unit || 'Bag';
    const pBrand = (product.brandId?.name) || product.brand || 'Vedixa';
    const pCategoryId = (product.categoryId?._id || product.categoryId || '')?.toString();
    const pCategoryName = product.categoryId?.name || product.categoryName || '';
    const pStock = getProductTotalAvailableStock(product);

    // Calculate current quantity of this product already in cart
    const alreadyInCart = items
      .filter((i) => (i.id?.toString() === pId || i.originalProductId?.toString() === pId))
      .reduce((sum, i) => sum + (Number(i.qty) || 0), 0);

    const remainingStock = pStock - alreadyInCart;

    if (remainingStock <= 0) {
      toast.error(
        pStock <= 0
          ? `"${pName}" is currently out of stock.`
          : `Insufficient stock for "${pName}". Available: ${pStock} ${pUnit}, already in cart: ${alreadyInCart}.`
      );
      setTimeout(() => { isSelectingProdRef.current = false; }, 150);
      return;
    }

    const effDiscObj = resolveEffectiveDiscount(saleBatch, product);
    const discVal = effDiscObj.discount;
    const discType = effDiscObj.discountType;
    const itemGstRate = resolveEffectiveGstRate(saleBatch, product);
    const itemHsn = product.hsnCode || saleBatch?.hsnCode || '';

    setItems((prev) => {
      const existingIdx = prev.findIndex((i) => i.id?.toString() === pId);
      if (existingIdx >= 0) {
        const updated = [...prev];
        updated[existingIdx] = {
          ...updated[existingIdx],
          qty: updated[existingIdx].qty + 1,
          currentStock: pStock > 0 ? pStock : updated[existingIdx].currentStock,
          totalStock: pStock > 0 ? pStock : updated[existingIdx].totalStock,
          gstRate: itemGstRate,
          hsnCode: itemHsn || updated[existingIdx].hsnCode,
        };
        return updated;
      }
      return [
        ...prev,
        {
          id: pId,
          originalProductId: pId,
          name: pName,
          brand: pBrand,
          qty: 1,
          price: pPrice,
          categoryId: pCategoryId,
          categoryName: pCategoryName,
          discVal: discVal,
          discType: discType,
          unit: pUnit,
          image: product.image,
          currentStock: pStock,
          totalStock: pStock,
          batches: product.batches,
          discount: discVal,
          discountType: discType,
          gstRate: itemGstRate,
          productGstRate: product.gstRate,
          hsnCode: itemHsn,
        },
      ];
    });

    setDrawerProdSearch('');
    setDebouncedDrawerProdSearch('');
    setIsDrawerProdDropdownOpen(false);
    setSelectedProdIndex(-1);

    if (options.focusSearch && drawerProdInputRef.current) {
      drawerProdInputRef.current.value = '';
      drawerProdInputRef.current.focus();
    }

    setTimeout(() => {
      isSelectingProdRef.current = false;
    }, 150);
  }, [items, getProductTotalAvailableStock]);

  const handleProdSearchKeyDown = (e) => {
    if (!isDrawerProdDropdownOpen || drawerProductOptions.length === 0) return;

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setSelectedProdIndex((prev) => (prev < drawerProductOptions.length - 1 ? prev + 1 : 0));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setSelectedProdIndex((prev) => (prev > 0 ? prev - 1 : drawerProductOptions.length - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (selectedProdIndex >= 0 && selectedProdIndex < drawerProductOptions.length) {
        addProductToCart(drawerProductOptions[selectedProdIndex], { focusSearch: true });
      } else if (drawerProductOptions.length > 0) {
        addProductToCart(drawerProductOptions[0], { focusSearch: true });
      }
    } else if (e.key === 'Escape') {
      setIsDrawerProdDropdownOpen(false);
      setSelectedProdIndex(-1);
    }
  };

  const lastProcessedProductRef = useRef(null);

  useEffect(() => {
    if (quickAddedProduct && lastProcessedProductRef.current !== quickAddedProduct) {
      lastProcessedProductRef.current = quickAddedProduct;
      addProductToCart(quickAddedProduct, { focusSearch: false });
    }
  }, [quickAddedProduct, addProductToCart]);

  const handleExplicitClose = useCallback(() => {
    if (items.length > 0) {
      if (window.confirm('Cart contains items. Are you sure you want to close the billing drawer?')) {
        resetDrawerSearchState();
        onClose();
      }
    } else {
      resetDrawerSearchState();
      onClose();
    }
  }, [items.length, onClose, resetDrawerSearchState]);

  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.key === 'Escape' || e.key === 'Esc' || e.key === 'F2') {
        e.preventDefault();
        handleExplicitClose();
      }
    };
    if (isOpen) {
      window.addEventListener('keydown', handleKeyDown);
    }
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, handleExplicitClose]);

  // Customer chosen on the Customer Selection screen: applied once per visit (presetKey changes each
  // time), while rendering, as React recommends for state that follows a prop
  const [appliedPresetKey, setAppliedPresetKey] = useState(null);
  if (isOpen && presetCustomer && presetKey && appliedPresetKey !== presetKey) {
    setAppliedPresetKey(presetKey);
    if (presetCustomer.type === 'ADDED' && presetCustomer.customer?._id) {
      setCustomerMode('add');
      setSelectedCustomer(presetCustomer.customer);
      setCustomerInput(presetCustomer.customer.name || '');
      setIsCustomerDropdownOpen(false);
      setGeneralIdentityPreset(false);
    } else {
      setCustomerMode('general');
      setSelectedCustomer(null);
      setCustomerInput('');
      setGeneralName(GENERAL_CUSTOMER_NAME);
      setGeneralMobile('');
      setGeneralIdentityPreset(true);
    }
  }

  // Tell the inactivity timeout and the Select Customer button about an unsaved bill. The cart is
  // kept while the drawer is closed or hidden on another page, so any items count as unsaved work.
  useEffect(() => {
    setUnsavedBill(items.length > 0);
  }, [items.length]);
  useEffect(() => () => setUnsavedBill(false), []);

  // Keep the unsaved bill in this browser while it is edited (see utils/billDraft.js)
  const draftWarningShownRef = useRef(false);
  useEffect(() => {
    const content = buildDraftContent({
      items, customerMode, selectedCustomer, generalName, generalMobile, generalIdentityPreset,
      manualDiscountType, manualDiscountValue, paidAmountInput, isPaidAmountCustom, paymentMode: selectedPaymentMode, notes,
    });
    if (!content) {
      billDraft.discard();
    } else if (!billDraft.save(currentUserId, content) && !draftWarningShownRef.current) {
      draftWarningShownRef.current = true;
      toast.warning(t('draft.notStored'), { description: t('draft.notStoredHint'), duration: 8000 });
    }
  }, [items, customerMode, selectedCustomer, generalName, generalMobile, generalIdentityPreset, manualDiscountType,
    manualDiscountValue, paidAmountInput, isPaidAmountCustom, selectedPaymentMode, notes, currentUserId, t]);
  useEffect(() => () => billDraft.letGo(), []);

  // Unsaved bills left behind by a refresh, a reloaded tab or a closed browser: offered once per visit
  const [abandonedDrafts, setAbandonedDrafts] = useState([]);
  const [isRestoringDraft, setIsRestoringDraft] = useState(false);
  useEffect(() => {
    let active = true;
    let retry = null;
    const look = async () => {
      const found = await billDraft.findAbandoned(currentUserId);
      if (active && found.length > 0) setAbandonedDrafts(found);
      return found.length;
    };
    // Second look: the page that was just closed may still hold its bill for a moment
    look().then((count) => {
      if (active && count === 0) retry = setTimeout(look, 1500);
    });
    return () => {
      active = false;
      clearTimeout(retry);
    };
  }, [currentUserId]);
  const offeredDraft = items.length === 0 ? abandonedDrafts[0] || null : null;

  const handleDiscardDraft = () => {
    if (!window.confirm(t('draft.discardConfirm'))) return;
    billDraft.removeAbandoned(offeredDraft);
    setAbandonedDrafts((prev) => prev.filter((d) => d.id !== offeredDraft.id));
  };

  // Puts the bill back on the screen. It is never saved from here: the user checks it and presses Save.
  const handleRestoreDraft = async () => {
    const draft = offeredDraft;
    const { content } = draft;
    setIsRestoringDraft(true);
    try {
      const saved = await findSavedAttempt(draft.attempts || []);
      if (saved) {
        billDraft.removeAbandoned(draft);
        setAbandonedDrafts((prev) => prev.filter((d) => d.id !== draft.id));
        toast.success(t('draft.alreadySaved', { number: saved.invoiceNumber }), { description: t('draft.alreadySavedHint'), duration: 10000 });
        return;
      }
      const previewRes = await invoiceService.previewInvoice({
        items: content.items.map((i) => ({
          productId: i.id, name: i.name, qty: Number(i.qty) || 1, price: i.price, ...(i.priceEdited ? { priceEdited: true } : {}),
        })),
      });
      const { items: lines, priceChanges } = restoreCartItems(content.items, (previewRes?.data || previewRes)?.items);

      let customer = null;
      if (content.customer.type === 'ADDED' && content.customer.id) {
        try {
          const res = await customerService.getCustomerById(content.customer.id);
          customer = res?.data?.customer || null;
        } catch (err) {
          if (err?.statusCode !== 404) throw err; // deleted meanwhile: the user picks another customer
        }
      }
      if (!(await billDraft.adopt(draft))) {
        setAbandonedDrafts((prev) => prev.filter((d) => d.id !== draft.id));
        toast.warning(t('draft.openElsewhere'));
        return;
      }

      const isAdded = content.customer.type === 'ADDED';
      setAppliedPresetKey(presetKey || null); // the bill's own customer, not the one this page was opened with
      setCustomerMode(isAdded ? 'add' : 'general');
      setSelectedCustomer(customer);
      setCustomerInput(customer?.name || '');
      setIsCustomerDropdownOpen(false);
      setGeneralName(isAdded ? '' : content.customer.name);
      setGeneralMobile(isAdded ? '' : content.customer.mobile);
      setGeneralIdentityPreset(!isAdded && Boolean(content.customer.preset));
      setManualDiscountType(content.discount.type);
      setManualDiscountValue(content.discount.value);
      setSelectedPaymentMode(content.payment.mode || 'Cash');
      setIsPaidAmountCustom(content.payment.paid !== null);
      setPaidAmountInput(content.payment.paid ?? '');
      setNotes(content.notes || '');
      setItems(lines);
      setAbandonedDrafts([]); // any other one is offered on the next visit
      onOpen?.();

      toast.success(t('draft.restored'), { description: t('draft.restoredHint') });
      if (isAdded && !customer) toast.warning(t('draft.customerGone', { name: content.customer.name || '–' }), { duration: 10000 });
      if (priceChanges.length > 0) {
        toast.warning(t('draft.pricesChanged'), {
          description: priceChanges.map((c) => `${c.name}: ₹${formatAmount(c.from)} → ₹${formatAmount(c.to)}`).join(', '),
          duration: 12000,
        });
      }
      const short = lines.filter((l) => l.currentStock !== undefined && l.qty > l.currentStock);
      if (short.length > 0) {
        toast.warning(t('draft.stockShort'), { description: short.map((l) => `${l.name}: ${l.currentStock} / ${l.qty}`).join(', '), duration: 12000 });
      }
    } catch (err) {
      console.error('Draft restore failed:', err);
      toast.error(t('draft.restoreFailed'), { description: t('draft.restoreFailedHint') });
    } finally {
      setIsRestoringDraft(false);
    }
  };

  const generalMobileRequired = isGeneralMobileRequired({ presetIdentity: generalIdentityPreset, name: generalName });

  // Stabilized Item Update Handlers via useCallback with strict stock checking
  const handleUpdateQty = useCallback((id, delta) => {
    setItems((prev) => {
      const targetItem = prev.find((i) => i.id === id || i.originalProductId === id);
      if (!targetItem) return prev;
      const pId = (targetItem.originalProductId || targetItem.id)?.toString();
      const prodMaxStock = Number(targetItem.totalStock ?? targetItem.currentStock ?? 99999);

      const otherItemsQty = prev
        .filter((i) => (i.id?.toString() === pId || i.originalProductId?.toString() === pId) && i.id !== id)
        .reduce((sum, i) => sum + (Number(i.qty) || 0), 0);

      const currentLineQty = Number(targetItem.qty) || 0;
      const requestedLineQty = currentLineQty + delta;

      if (delta > 0 && otherItemsQty + requestedLineQty > prodMaxStock) {
        toast.error(`Insufficient stock for "${targetItem.name}". Available: ${prodMaxStock}, already in cart: ${otherItemsQty + currentLineQty}.`);
        return prev;
      }

      if (requestedLineQty < 1) {
        return prev.filter((i) => i.id !== id);
      }

      return prev.map((i) => {
        if (i.id !== id) return i;
        return { ...i, qty: requestedLineQty };
      });
    });
  }, []);

  const handleDirectQtyInput = useCallback((id, rawVal) => {
    if (rawVal === '') {
      setItems((prev) => prev.map((i) => (i.id === id || i._id === id || i.originalProductId === id ? { ...i, qty: '' } : i)));
      return;
    }
    const sanitizedVal = rawVal.length > 1 && rawVal.startsWith('0') ? rawVal.replace(/^0+/, '') || '0' : rawVal;
    const val = parseFloat(sanitizedVal);
    if (isNaN(val) || val <= 0) return;

    setItems((prev) => {
      const targetItem = prev.find((i) => i.id === id || i.originalProductId === id);
      if (!targetItem) return prev;
      const pId = (targetItem.originalProductId || targetItem.id)?.toString();
      const prodMaxStock = Number(targetItem.totalStock ?? targetItem.currentStock ?? 99999);

      const otherItemsQty = prev
        .filter((i) => (i.id?.toString() === pId || i.originalProductId?.toString() === pId) && i.id !== id)
        .reduce((sum, i) => sum + (Number(i.qty) || 0), 0);

      const maxAllowedForThisLine = Math.max(1, prodMaxStock - otherItemsQty);

      if (val > maxAllowedForThisLine) {
        toast.error(`Cannot exceed available stock of ${prodMaxStock} for "${targetItem.name}".`);
        return prev.map((i) => (i.id === id ? { ...i, qty: maxAllowedForThisLine } : i));
      }

      return prev.map((i) => (i.id === id ? { ...i, qty: val } : i));
    });
  }, []);

  const handleUpdatePrice = useCallback((id, newPrice) => {
    const priceVal = parseFloat(newPrice);
    setItems((prev) =>
      prev.map((i) => (i.id === id || i.originalProductId === id ? { ...i, price: isNaN(priceVal) || priceVal < 0 ? 0 : priceVal, priceEdited: true } : i))
    );
  }, []);

  const handleDeleteItem = useCallback((id) => {
    setItems((prev) => prev.filter((i) => i.id !== id && i.originalProductId !== id));
  }, []);

  const handleClearCart = useCallback(() => {
    if (!window.confirm(t('billing.clearAllConfirm'))) return;
    setItems([]);
    setManualDiscountValue('');
    setPaidAmountInput('');
    setIsPaidAmountCustom(false);
    billKeyTracker.clear();
  }, [billKeyTracker, t]);

  const [fifoPreview, setFifoPreview] = useState(null);
  // A preview counts only for the exact cart it was made for; an older one would drop newly added items
  const activeFifoPreview = fifoPreview?.forItems === items ? fifoPreview.data : null;

  // Debounced FIFO preview to eliminate network stutter during typing
  useEffect(() => {
    if (items.length === 0) {
      return;
    }

    let isMounted = true;
    const timer = setTimeout(async () => {
      try {
        const payload = {
          items: items.map((i) => ({
            productId: i.id || i._id || i.originalProductId,
            qty: Number(i.qty) || 1,
            // Only a price typed by the cashier is sent; otherwise the batch price applies
            ...(i.priceEdited ? { price: Number(i.price) || 0, priceEdited: true } : {}),
          })),
        };
        const res = await invoiceService.previewInvoice(payload);
        const data = res?.data || res;
        if (isMounted && data?.items) {
          setFifoPreview({ forItems: items, data });
        }
      } catch (err) {
        console.error('FIFO preview fetch error:', err);
      }
    }, 400);

    return () => {
      isMounted = false;
      clearTimeout(timer);
    };
  }, [items]);

  const displayItems = useMemo(() => {
    let baseList = [];
    if (activeFifoPreview && Array.isArray(activeFifoPreview.items) && activeFifoPreview.items.length > 0) {
      const itemMap = new Map();
      items.forEach((i) => {
        const idStr = (i.id || i._id || i.productId || i.originalProductId)?.toString();
        if (idStr) itemMap.set(idStr, i);
      });

      baseList = activeFifoPreview.items.map((pi) => {
        const pIdStr = (pi.productId || pi.originalProductId)?.toString();
        const parentItem = itemMap.get(pIdStr) || {};
        const pGst = isConfigured(pi.gstRate)
          ? Number(pi.gstRate)
          : (isConfigured(parentItem.gstRate) ? Number(parentItem.gstRate) : 0);
        const pHsn = pi.hsnCode || parentItem.hsnCode || '';
        const pDiscVal = isConfigured(pi.discVal)
          ? Number(pi.discVal)
          : (isConfigured(parentItem.discVal)
              ? Number(parentItem.discVal)
              : (isConfigured(parentItem.discount) ? Number(parentItem.discount) : (isConfigured(pi.discount) ? Number(pi.discount) : 0)));
        const pDiscType = pi.discType || parentItem.discType || parentItem.discountType || pi.discountType || 'Percentage';

        return {
          ...pi,
          id: pi.id || pi._id || pi.productId,
          originalProductId: pi.productId || pi.originalProductId,
          name: pi.productName || pi.name || parentItem.name,
          brand: pi.brandName || pi.brand || parentItem.brand || 'Vedixa',
          categoryId: pi.categoryId || parentItem.categoryId || '',
          categoryName: pi.categoryName || parentItem.categoryName || '',
          unit: pi.unitName || pi.unit || parentItem.unit || 'Bag',
          image: pi.image || parentItem.image || '',
          qty: pi.quantity || pi.qty,
          price: parentItem.priceEdited ? Number(parentItem.price) || 0 : pi.unitPrice || pi.price,
          priceEdited: Boolean(parentItem.priceEdited),
          discVal: pDiscVal,
          discType: pDiscType,
          discountVal: pDiscVal,
          discountType: pDiscType,
          gstRate: pGst,
          hsnCode: pHsn,
        };
      });
    } else {
      const expanded = [];
      items.forEach((item) => {
        const itemQty = Number(item.qty) || 0;
        const batches = Array.isArray(item.batches) ? sellableBatches(item.batches) : [];

        if (batches.length <= 1 || itemQty <= 0 || item.priceEdited) {
          expanded.push(item);
          return;
        }

        const sortedBatches = batches;
        let remainingToAlloc = itemQty;
        const batchGroups = [];

        for (const batch of sortedBatches) {
          if (remainingToAlloc <= 0) break;
          const bStock = Number(batch.currentStock || batch.quantityRemaining || 0);
          if (bStock <= 0) continue;

          const alloc = Math.min(bStock, remainingToAlloc);
          const bPrice = Number(batch.sellingPrice || item.price || 0);
          const bDisc = isConfigured(batch.discount) ? Number(batch.discount) : (isConfigured(item.discVal) ? Number(item.discVal) : 0);
          const bDiscType = batch.discountType || item.discType || 'Percentage';
          // Same rule as the server: the batch's own rate, else the product's
          const bGst = resolveEffectiveGstRate(batch, { gstRate: isConfigured(item.productGstRate) ? item.productGstRate : item.gstRate });
          const bHsn = batch.hsnCode || item.hsnCode || '';

          batchGroups.push({
            batchNumber: batch.batchNumber,
            qty: alloc,
            price: bPrice,
            discVal: bDisc,
            discType: bDiscType,
            gstRate: bGst,
            hsnCode: bHsn,
          });

          remainingToAlloc -= alloc;
        }

        if (remainingToAlloc > 0) {
          batchGroups.push({
            batchNumber: '',
            qty: remainingToAlloc,
            price: item.price,
            discVal: isConfigured(item.discVal) ? Number(item.discVal) : 0,
            discType: item.discType || 'Percentage',
            gstRate: isConfigured(item.gstRate) ? Number(item.gstRate) : 0,
            hsnCode: item.hsnCode || '',
          });
        }

        const distinctPrices = new Set(batchGroups.map((g) => g.price));
        // Batches with different GST rates are billed as separate lines, each at its own rate (as the server does)
        const distinctGst = new Set(batchGroups.map((g) => Number(g.gstRate)));
        if (distinctPrices.size <= 1 && (!isGstEnabled || distinctGst.size <= 1)) {
          expanded.push(item);
        } else {
          batchGroups.forEach((group, idx) => {
            expanded.push({
              ...item,
              id: `${item.id}-batch-${group.batchNumber || idx}`,
              originalProductId: item.id,
              batchNumber: group.batchNumber,
              qty: group.qty,
              price: group.price,
              discVal: group.discVal,
              discType: group.discType,
              gstRate: group.gstRate,
              hsnCode: group.hsnCode,
              isFifoSplit: true,
              fifoSplitNotice: idx > 0
                ? (distinctPrices.size > 1
                  ? `Taken from next batch at ₹${group.price} (Previous batch contained ${batchGroups[0].qty} ${item.unit}s @ ₹${batchGroups[0].price})`
                  : `Next batch: ${group.gstRate}% GST`)
                : undefined,
            });
          });
        }
      });
      baseList = expanded;
    }

    return baseList.map((pi) => {
      const q = Number(pi.qty || pi.quantity) || 0;
      const basePrice = Number(pi.price || pi.unitPrice) || 0;
      const dVal = Number(pi.discVal !== undefined && pi.discVal !== null ? pi.discVal : (pi.discountVal || 0));
      const dType = pi.discType || pi.discountType || 'Percentage';
      const itemGst = Number(pi.gstRate ?? 0);

      let discPerUnit = 0;
      let effectivePrice = basePrice;
      let discLabel = '';

      if (dVal > 0) {
        if (dType === 'Percentage') {
          discPerUnit = (basePrice * dVal / 100);
          discLabel = `${dVal}% OFF`;
        } else {
          discPerUnit = dVal;
          discLabel = `₹${dVal} OFF`;
        }
        effectivePrice = Math.max(0, basePrice - discPerUnit);
      }

      return {
        ...pi,
        discountVal: dVal,
        discountType: dType,
        discLabel,
        discPerUnit,
        effectivePrice,
        gstRate: itemGst,
        lineTotal: q * effectivePrice,
      };
    });
  }, [items, activeFifoPreview, isGstEnabled]);

  // Unified Invoice Calculations via Authoritative Pricing Engine
  const invoiceCalculation = useMemo(() => {
    return calculateInvoiceTotals({
      items: displayItems,
      manualDiscountValue,
      manualDiscountType,
      shopDiscountData,
      isGstEnabled,
      gstType,
      defaultGstRate,
      pricesIncludeGst,
    });
  }, [displayItems, manualDiscountValue, manualDiscountType, shopDiscountData, isGstEnabled, gstType, defaultGstRate, pricesIncludeGst]);

  // A GST bill should carry the shop's GSTIN and state and each product's HSN code. These are
  // warnings only: the bill can still be saved, and the figures are not affected.
  const gstSetupWarnings = useMemo(() => {
    const charged = invoiceCalculation.items?.some((it) => Number(it.gstRate) > 0);
    if (!isGstEnabled || !charged) return [];
    const warnings = [];
    if (!shopGstin) warnings.push('Shop GSTIN is missing. Add it in Settings > Shop Profile.');
    if (!shopState && !/^\d{2}/.test(shopGstin)) warnings.push('Shop state is missing, so the place of supply cannot be shown.');
    const noHsn = [...new Set((invoiceCalculation.items || [])
      .filter((it) => Number(it.gstRate) > 0 && !String(it.hsnCode || '').trim())
      .map((it) => it.name || 'Product'))];
    if (noHsn.length) warnings.push(`HSN code missing for: ${noHsn.join(', ')}. Add it to the product.`);
    return warnings;
  }, [invoiceCalculation.items, isGstEnabled, shopGstin, shopState]);

  const subtotal = invoiceCalculation.grossSubtotal;
  const productDiscountTotal = invoiceCalculation.productDiscountTotal;
  const netAfterProductDiscount = invoiceCalculation.netAfterProductDiscount;
  const activeDiscount = invoiceCalculation.activeBillDiscount;
  const billDiscountAmount = invoiceCalculation.billDiscountAmount;
  const shopDiscountInfo = invoiceCalculation.shopDiscountInfo;
  const totalDiscount = invoiceCalculation.totalDiscount;
  const subtotalAfterDiscount = invoiceCalculation.taxableSubtotal;
  const gstCalculation = invoiceCalculation.gstCalculation;
  const grandTotal = invoiceCalculation.grandTotal;

  // Outstanding & Available Advance for Selected Customer
  const isGeneral = customerMode === 'general';
  const availableAdvance = isGeneral ? 0 : Number(selectedCustomer?.advanceBalance || 0);
  const customerOldDue = isGeneral
    ? 0
    : Number(selectedCustomer?.outstandingBalance || 0);
  const advanceUsed = roundPaise(Math.min(availableAdvance, grandTotal));
  const netBillToPay = roundPaise(Math.max(0, grandTotal - advanceUsed));

  // Derive displayed Paid Amount when user hasn't customized it
  const displayedPaidAmountInput = isPaidAmountCustom
    ? paidAmountInput
    : selectedPaymentMode === 'Credit' ? '0' : String(netBillToPay);

  const effectivePaidAmount = useMemo(() => {
    if (displayedPaidAmountInput === '' || displayedPaidAmountInput === null || displayedPaidAmountInput === undefined) return 0;
    const parsed = parseFloat(displayedPaidAmountInput);
    return isNaN(parsed) || parsed < 0 ? 0 : parsed;
  }, [displayedPaidAmountInput]);

  const isSubmittingRef = useRef(false);
  const [isSavingBill, setIsSavingBill] = useState(false);
  const [isPrintingBill, setIsPrintingBill] = useState(false);

  // Unified Validation & Invoice Payload Construction (Single Source of Truth)
  const validateAndBuildInvoicePayload = () => {
    if (items.length === 0) {
      toast.warning('Cart is empty. Please add items before proceeding.');
      return null;
    }

    // Frontend Stock Verification Before Submit (authoritative check happens on backend)
    for (const item of items) {
      if (item.currentStock !== undefined && item.currentStock !== null && Number(item.currentStock) > 0) {
        const available = Math.max(0, Number(item.currentStock));
        if (item.qty > available) {
          toast.warning(`Insufficient stock for "${item.name}". Available stock: ${available}, Requested: ${item.qty}`);
          return null;
        }
      }
    }

    let customerData = null;
    let isAddedCust = false;

    if (customerMode === 'general') {
      if (!generalName.trim() || (generalMobileRequired && !generalMobile.trim())) {
        toast.warning('Please enter General Customer Name and Mobile Number.');
        return null;
      }
      customerData = { name: generalName.trim(), mobile: generalMobile.trim() };
      isAddedCust = false;
    } else {
      if (!selectedCustomer) {
        toast.warning('Please search and select a customer.');
        return null;
      }
      customerData = selectedCustomer;
      isAddedCust = true;
    }

    if (effectivePaidAmount > netBillToPay) {
      toast.warning('Payment cannot exceed the invoice amount. Please record extra payment from Customer Ledger.');
      return null;
    }

    const idempotencyKey = billKeyTracker.keyFor({
      customer: isAddedCust ? selectedCustomer?._id : [customerData.name, customerData.mobile],
      items: items.map((i) => [i.originalProductId || i.id || i._id, i.qty, i.price, i.discVal, i.discType, i.gstRate]),
      discount: [manualDiscountValue, manualDiscountType, activeDiscount.source, billDiscountAmount],
      paid: [effectivePaidAmount, selectedPaymentMode],
      notes: notes.trim(),
    });

    const payload = {
      customer: customerData,
      customerId: isAddedCust ? selectedCustomer?._id : null,
      customerType: isAddedCust ? 'ADDED' : 'GENERAL',
      customerName: customerData.name,
      customerMobile: customerData.mobile,
      customerAddress: formatInvoiceCustomerAddress(customerData, ''),
      isAddedCustomer: isAddedCust,
      customerMode,
      items: invoiceCalculation.items.map((it) => ({
        id: it.originalProductId || it.id || it._id,
        productId: it.originalProductId || it.id || it._id,
        categoryId: it.categoryId || null,
        name: it.name,
        qty: it.qty,
        quantity: it.qty,
        price: it.price,
        unitPrice: it.price,
        priceEdited: Boolean(it.priceEdited),
        unit: it.unit,
        unitName: it.unit,
        lineTotal: it.lineTotal,
        currentStock: it.currentStock,
        primaryBatch: it.primaryBatch || null,
        batchNumber: it.batchNumber || '',
        batchCode: it.batchCode || '',
        gstRate: it.gstRate,
        gstAmount: it.gstAmount,
        taxableAmount: it.taxableAmount,
        discount: it.discVal || it.discountVal || 0,
        discountType: it.discType || it.discountType || 'Percentage',
        discountPct: it.discountPct || 0,
        discountAmount: it.discountAmount || 0,
      })),
      subtotal,
      productDiscountAmount: productDiscountTotal,
      billDiscountSource: activeDiscount.source,
      billDiscount: activeDiscount.source === 'manual'
        ? activeDiscount.value
        : activeDiscount.source === 'shop'
        ? Number(shopDiscountData?.discountValue || 0)
        : 0,
      billDiscountType: activeDiscount.type === 'percentage' ? 'percentage' : 'amount',
      billDiscountAmount,
      discountAmount: totalDiscount,
      taxableAmount: subtotalAfterDiscount,
      taxAmount: gstCalculation.gstAmount,
      totalAmount: grandTotal,
      grandTotal,
      paidAmount: effectivePaidAmount,
      paymentMode: selectedPaymentMode,
      paymentMethod: selectedPaymentMode,
      notes: notes.trim(),
      idempotencyKey,
    };

    return { payload, isAddedCust, customerData };
  };

  // Centralized Save Invoice to Database & React Query Invalidation
  const executeSaveInvoice = async (payload) => {
    const key = payload.idempotencyKey;
    // An earlier attempt of this bill may have been saved although its reply never arrived. Sending the
    // same content again is safe (same key); after a change it would become a second bill, so ask first.
    const alreadySaved = await findSavedAttempt(billDraft.attempts.filter((k) => k !== key));
    if (alreadySaved) throw { alreadySaved, message: t('draft.alreadySaved', { number: alreadySaved.invoiceNumber }) };

    billDraft.recordAttempt(key);
    let savedRes;
    try {
      savedRes = await invoiceService.createInvoice(payload);
    } catch (err) {
      if (isRejectedByServer(err)) billDraft.forgetAttempt(key);
      throw err;
    }
    const savedInvoice = savedRes?.data?.invoice || savedRes?.invoice || savedRes?.data || savedRes || {};

    queryClient.invalidateQueries({ queryKey: ['sales-invoices'] });
    queryClient.invalidateQueries({ queryKey: ['invoices'] });
    queryClient.invalidateQueries({ queryKey: ['products'] });
    queryClient.invalidateQueries({ queryKey: ['products-inventory'] });
    queryClient.invalidateQueries({ queryKey: ['product-details'] });
    queryClient.invalidateQueries({ queryKey: ['product-detail-drawer'] });
    queryClient.invalidateQueries({ queryKey: ['customers-list-page'] });
    queryClient.invalidateQueries({ queryKey: ['general-customers-list'] });
    queryClient.invalidateQueries({ queryKey: ['customer-ledger-profile'] });
    queryClient.invalidateQueries({ queryKey: ['customer-ledger-details'] });
    queryClient.invalidateQueries({ queryKey: ['dashboard-overview'] });
    queryClient.invalidateQueries({ queryKey: ['dashboard-summary'] });
    queryClient.invalidateQueries({ queryKey: ['dashboard-stats'] });
    queryClient.invalidateQueries({ queryKey: ['dashboard-products'] });

    return savedInvoice;
  };

  // After a saved bill nothing of it may stay behind: not its key, and not the customer with old balances
  const resetBillForm = () => {
    billDraft.discard();
    billKeyTracker.clear();
    setSelectedCustomer(null);
    setCustomerInput('');
    setGeneralName('');
    setGeneralMobile('');
    setGeneralIdentityPreset(false);
    setItems([]);
    setManualDiscountValue('');
    setPaidAmountInput('');
    setIsPaidAmountCustom(false);
    setNotes('');
    resetDrawerSearchState();
  };

  const reportSaveError = (err) => {
    if (err?.alreadySaved) {
      toast.warning(err.message, { description: t('draft.alreadySavedEdited'), duration: 12000 });
      resetBillForm();
      onClose();
      return;
    }
    toast.error(...billSaveErrorToast(err));
  };

  // 1. Submit & Save Bill
  const handleSubmitBill = async () => {
    if (isSubmittingRef.current || isSavingBill || isPrintingBill || isWhatsAppProcessing) return;

    const validated = validateAndBuildInvoicePayload();
    if (!validated) return;

    isSubmittingRef.current = true;
    setIsSavingBill(true);

    try {
      await executeSaveInvoice(validated.payload);
      toast.success('Bill submitted & saved successfully');
      resetBillForm();
      onClose();
    } catch (err) {
      reportSaveError(err);
    } finally {
      setIsSavingBill(false);
      isSubmittingRef.current = false;
    }
  };

  const [isWhatsAppProcessing, setIsWhatsAppProcessing] = useState(false);

  const handleWhatsAppFlow = async () => {
    if (isSubmittingRef.current || isSavingBill || isPrintingBill || isWhatsAppProcessing) return;

    if (items.length === 0) {
      toast.warning('Cart is empty. Please add items before sending WhatsApp statement.');
      return;
    }

    // Frontend Stock Check
    for (const item of items) {
      if (item.currentStock !== undefined && item.currentStock !== null && Number(item.currentStock) > 0) {
        const available = Math.max(0, Number(item.currentStock));
        if (item.qty > available) {
          toast.warning(`Insufficient stock for "${item.name}". Available stock: ${available}, Requested: ${item.qty}`);
          return;
        }
      }
    }

    let customerData = null;
    let isAddedCust = false;

    if (customerMode === 'general') {
      if (!generalName.trim()) {
        toast.warning('Please enter General Customer Name.');
        return;
      }
      customerData = { name: generalName.trim(), mobile: generalMobile.trim() };
      isAddedCust = false;
    } else {
      if (!selectedCustomer) {
        toast.warning('Please search and select a customer.');
        return;
      }
      customerData = selectedCustomer;
      isAddedCust = true;
    }

    const custMobile = (customerData.mobile || '').trim();
    if (!custMobile) {
      toast.warning('Customer mobile number is missing. Please add a valid mobile/WhatsApp number.');
      return;
    }

    if (effectivePaidAmount > netBillToPay) {
      toast.warning('Payment cannot exceed the invoice amount. Please record extra payment from Customer Ledger.');
      return;
    }

    setIsWhatsAppProcessing(true);
    isSubmittingRef.current = true;

    // Allocate popup tab synchronously during active user click gesture to prevent browser popup suppression
    let waWindow = null;
    try {
      waWindow = window.open('', '_blank');
      if (waWindow && waWindow.document) {
        waWindow.document.write(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Opening WhatsApp Statement - VEDIXA ERP</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      background: #f0fdf4;
      color: #14532d;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 1.5rem;
    }
    .card {
      background: #ffffff;
      border: 1px solid #bbf7d0;
      border-radius: 1.25rem;
      padding: 2.25rem 2rem;
      max-width: 440px;
      width: 100%;
      text-align: center;
      box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.05), 0 8px 10px -6px rgba(0, 0, 0, 0.04);
    }
    .spinner {
      width: 44px;
      height: 44px;
      border: 4px solid #dcfce7;
      border-top-color: #16a34a;
      border-radius: 50%;
      animation: spin 0.8s linear infinite;
      margin: 0 auto 1.25rem;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    h2 {
      font-size: 1.25rem;
      font-weight: 800;
      color: #14532d;
      margin-bottom: 0.5rem;
    }
    p {
      font-size: 0.875rem;
      color: #4b5563;
      margin-bottom: 1.5rem;
      line-height: 1.4;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.5rem;
      background-color: #16a34a;
      color: #ffffff;
      font-weight: 700;
      font-size: 0.875rem;
      padding: 0.8rem 1.75rem;
      border-radius: 0.75rem;
      text-decoration: none;
      box-shadow: 0 4px 6px -1px rgba(22, 163, 74, 0.3);
      transition: all 0.2s;
    }
    .btn:hover {
      background-color: #15803d;
      transform: translateY(-1px);
    }
    .hint {
      font-size: 0.75rem;
      color: #9ca3af;
      margin-top: 1.25rem;
    }
  </style>
</head>
<body>
  <div class="card">
    <div id="spinner" class="spinner"></div>
    <h2 id="heading">Generating WhatsApp Statement...</h2>
    <p id="subtext">Saving bill and compiling customer ledger statement.</p>
    <a id="btn-redirect" class="btn" style="display: none;" href="#" target="_self">
      <span>Open WhatsApp Now</span>
      <span>&rarr;</span>
    </a>
    <div id="hint" class="hint">Please keep this window open while we prepare your statement...</div>
  </div>
  <script>
    (function() {
      var ALLOWED_ORIGIN = ${JSON.stringify(window.location.origin)};
      window.addEventListener('message', function(e) {
        if (e.origin !== ALLOWED_ORIGIN) return;
        if (!e.data || e.data.type !== 'REDIRECT_WHATSAPP' || typeof e.data.url !== 'string') return;
        try {
          var parsed = new URL(e.data.url);
          if (parsed.protocol === 'https:' && (parsed.hostname === 'api.whatsapp.com' || parsed.hostname === 'wa.me')) {
            window.location.replace(parsed.href);
          }
        } catch (_err) {
          /* ignore malformed postMessage URL */
        }
      });
    })();
  ${'</' + 'script>'}
</body>
</html>`);
        waWindow.document.close();
      }
    } catch (_e) {
      waWindow = null;
    }

    let savedInvoice = null;
    try {
      // 1. Save this bill. Sharing starts only after the server has confirmed it.
      const validated = validateAndBuildInvoicePayload();
      if (!validated) {
        if (waWindow) {
          try { waWindow.close(); } catch (_closeErr) { /* ignore popup close failure */ }
        }
        return;
      }
      savedInvoice = await executeSaveInvoice(validated.payload);

      // 2. Re-fetch fresh Customer Ledger directly from database
      const targetCustomerId = isAddedCust ? selectedCustomer?._id : (savedInvoice.customerId || savedInvoice.customer?._id || savedInvoice.customer);
      let freshTransactions = [];
      let freshCustomer = customerData;

      if (targetCustomerId) {
        try {
          const ledgerRes = await customerService.getCustomerById(targetCustomerId);
          const ledgerData = ledgerRes?.data?.data || ledgerRes?.data || ledgerRes || {};
          if (Array.isArray(ledgerData.transactions)) {
            freshTransactions = ledgerData.transactions;
          }
          if (ledgerData.customer) {
            freshCustomer = ledgerData.customer;
          }
        } catch (err) {
          // Without the ledger the message would show a wrong total due for a registered customer
          if (isAddedCust) throw err;
          console.warn('Could not fetch fresh customer ledger for WhatsApp statement:', err);
        }
      }

      // Fallback for general customer without prior DB transactions
      if (freshTransactions.length === 0 && savedInvoice) {
        const savedDebit = Number(savedInvoice.grandTotal ?? savedInvoice.totalAmount ?? grandTotal);
        const savedCredit = Number(savedInvoice.paidAmount ?? (effectivePaidAmount > 0 ? effectivePaidAmount : 0));
        freshTransactions = [
          {
            type: 'Invoice',
            date: new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
            createdAt: new Date().toISOString(),
            invoiceNumber: savedInvoice.invoiceNumber || 'INV',
            items: savedInvoice.items || displayItems,
            debit: savedDebit,
            credit: savedCredit,
          },
        ];
      }

      const now = new Date();
      const defaultMonthStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

      // 3. Centralized Authoritative Statement Calculation
      const monthlyData = calculateCustomerStatement({
        transactions: freshTransactions,
        customer: freshCustomer,
        statementType: 'MONTHLY',
        selectedMonth: defaultMonthStr,
      });

      // 4. Open WhatsApp Redirect deterministically
      const cleanPhone = custMobile.replace(/\D/g, '');
      const formattedPhone = cleanPhone.length === 10 ? `91${cleanPhone}` : cleanPhone;

      const waMsg = buildWhatsAppStatementMessage({
        monthLabel: monthlyData.monthLabel,
        invoiceNumber: savedInvoice.invoiceNumber,
        newPurchases: Number(savedInvoice.grandTotal ?? savedInvoice.totalAmount ?? grandTotal),
        openingBalance: monthlyData.openingBalance,
        totalPurchases: monthlyData.newPurchases,
        payments: monthlyData.payments,
        returns: monthlyData.returns,
        refunds: monthlyData.refunds,
        due: monthlyData.closingDue,
        advance: monthlyData.closingAdvance,
        shopSettings,
        isFromBillDrawer: true,
      });

      const waUrl = `https://api.whatsapp.com/send?phone=${formattedPhone}&text=${encodeURIComponent(waMsg)}`;

      if (waWindow && !waWindow.closed) {
        // 1. Update window DOM elements so user can click fallback button if browser delays auto-navigation
        try {
          if (waWindow.document) {
            const heading = waWindow.document.getElementById('heading');
            const subtext = waWindow.document.getElementById('subtext');
            const btn = waWindow.document.getElementById('btn-redirect');
            const hint = waWindow.document.getElementById('hint');
            if (heading) heading.innerText = 'Redirecting to WhatsApp...';
            if (subtext) subtext.innerText = 'Opening WhatsApp chat with customer statement.';
            if (btn) {
              btn.href = waUrl;
              btn.style.display = 'inline-flex';
            }
            if (hint) hint.innerText = 'If WhatsApp does not open automatically, click the button above.';
          }
        } catch (_domErr) { /* ignore cross-origin window DOM update error */ }

        // 2. Post message to trigger in-window script navigation
        try {
          waWindow.postMessage({ type: 'REDIRECT_WHATSAPP', url: waUrl }, window.location.origin);
        } catch (_msgErr) { /* ignore postMessage error */ }

        // 3. Direct navigation
        try {
          waWindow.location.replace(waUrl);
        } catch (_) {
          try {
            waWindow.location.href = waUrl;
          } catch (_navErr) { /* ignore fallback navigation error */ }
        }

        try {
          waWindow.focus?.();
        } catch (_focusErr) { /* ignore focus error */ }
      } else {
        const proceed = window.confirm(
          'Your browser blocked the WhatsApp popup window. Would you like to open WhatsApp now?'
        );
        if (proceed) {
          window.location.href = waUrl;
        }
      }

      // 5. Generate Monthly Statement PDF in background (non-blocking)
      generateMonthlyStatementPdf(freshCustomer, shopSettings, monthlyData).catch((pdfErr) => {
        console.warn('Monthly Statement PDF generation warning:', pdfErr);
      });

      resetBillForm();
      onClose();
    } catch (err) {
      if (waWindow && !waWindow.closed) {
        try {
          if (waWindow.document) {
            const heading = waWindow.document.getElementById('heading');
            const subtext = waWindow.document.getElementById('subtext');
            const spinner = waWindow.document.getElementById('spinner');
            const hint = waWindow.document.getElementById('hint');
            if (spinner) spinner.style.display = 'none';
            if (heading) {
              heading.innerText = 'Unable to Open WhatsApp';
              heading.style.color = '#dc2626';
            }
            if (subtext) {
              subtext.innerText = savedInvoice
                ? `Bill ${savedInvoice.invoiceNumber || ''} is saved. Only sharing on WhatsApp failed.`
                : err?.message || 'Failed to save bill.';
            }
            if (hint) hint.innerText = 'This window will close automatically.';
          }
        } catch (_errDom) { /* ignore popup error banner failure */ }
        setTimeout(() => {
          try {
            waWindow.close();
          } catch (_closeErr) { /* ignore delayed popup close failure */ }
        }, 3000);
      }
      if (savedInvoice) {
        // The bill exists: clear the cart so that it cannot be saved a second time
        toast.warning(`Bill ${savedInvoice.invoiceNumber || ''} saved, but WhatsApp could not be opened`, {
          description: 'You can send the statement from the customer ledger.',
        });
        resetBillForm();
        onClose();
      } else {
        reportSaveError(err);
      }
    } finally {
      setIsWhatsAppProcessing(false);
      isSubmittingRef.current = false;
    }
  };

  // 2. Print Bill: SAVE FIRST -> THEN PRINT REAL HTML INVOICE VIA ISOLATED IFRAME
  const handlePrintBill = async () => {
    if (isSubmittingRef.current || isSavingBill || isPrintingBill || isWhatsAppProcessing) return;

    const validated = validateAndBuildInvoicePayload();
    if (!validated) return;

    isSubmittingRef.current = true;
    setIsPrintingBill(true);

    try {
      // Step A: Save invoice in the database
      const savedInvoice = await executeSaveInvoice(validated.payload);
      toast.success('Bill saved successfully');

      // Step B: Print the real HTML invoice document via isolated hidden iframe
      try {
        await printInvoiceHtml(savedInvoice, shopSettings);
      } catch (printErr) {
        console.warn('Print launch notice:', printErr);
      }

      // Step C: Reset form and close drawer
      resetBillForm();
      onClose();
    } catch (err) {
      reportSaveError(err);
    } finally {
      setIsPrintingBill(false);
      isSubmittingRef.current = false;
    }
  };

  const draftPrompt = (
    <BillDraftPrompt
      draft={offeredDraft}
      isBusy={isRestoringDraft}
      onRestore={handleRestoreDraft}
      onLater={() => setAbandonedDrafts([])}
      onDiscard={handleDiscardDraft}
    />
  );

  if (!isOpen) return draftPrompt;

  return (
    <>
      {draftPrompt}
      {/* Backdrop overlay for Mobile & Tablet (xl:hidden) */}
      <div
        onClick={handleExplicitClose}
        className="fixed inset-0 z-40 bg-slate-900/50 backdrop-blur-xs xl:hidden transition-opacity"
      />

      <aside
        // Typing here is part of the bill, which has its own unsaved-bill check (not the page edit tracker)
        data-unsaved-tracking="ignore"
        className="fixed inset-0 z-50 flex w-full h-full flex-col justify-between overflow-y-auto bg-white text-sm shadow-2xl animate-in slide-in-from-right duration-200 lg:top-[var(--topbar-height)] lg:bottom-0 lg:right-0 lg:left-auto lg:z-40 w-full sm:max-w-lg md:max-w-xl lg:max-w-[30rem] 2xl:max-w-[33.75rem] lg:h-[calc(100vh-var(--topbar-height))] lg:border-l lg:border-slate-200"
      >
        {/* Drawer Header */}
      <div className="sticky top-0 z-10 bg-white border-b border-gray-200 px-4 py-3 flex items-center justify-between shadow-2xs">
        <div className="flex items-center gap-2">
          <h2 className="text-base font-extrabold text-gray-900">{t('billing.cart')}</h2>
          <span className="px-2.5 py-0.5 text-xs font-bold text-[#047857] bg-emerald-50 border border-emerald-200 rounded-full font-mono">
            {t('billing.newBillAuto')}
          </span>
        </div>

        <button
          type="button"
          onClick={handleExplicitClose}
          className="p-1.5 rounded-xl text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors cursor-pointer"
          title={t('billing.closeDrawer')}
        >
          <X className="w-5 h-5" />
        </button>
      </div>

      {/* Drawer Body Content */}
      <div className="p-4 space-y-4 flex-1">
        
        {/* CUSTOMER SELECTION */}
        <div className="bg-gray-50/70 border border-gray-200/80 p-3.5 rounded-2xl space-y-3" ref={customerContainerRef}>
          <div className="flex items-center gap-5 text-xs font-semibold text-gray-800">
            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="radio"
                name="customerMode"
                checked={customerMode === 'general'}
                onChange={() => {
                  setCustomerMode('general');
                  setSelectedCustomer(null);
                  setCustomerInput('');
                }}
                className="w-4 h-4 text-[#00783C] accent-[#00783C]"
              />
              <span>{t('billing.generalCustomer')}</span>
            </label>

            <label className="flex items-center gap-1.5 cursor-pointer">
              <input
                type="radio"
                name="customerMode"
                checked={customerMode === 'add'}
                onChange={() => {
                  setCustomerMode('add');
                  setIsCustomerDropdownOpen(true);
                }}
                className="w-4 h-4 text-[#00783C] accent-[#00783C]"
              />
              <span>{t('billing.addSearchCustomer')}</span>
            </label>
          </div>

          {/* GENERAL CUSTOMER: NAME & MOBILE */}
          {customerMode === 'general' && (
            <div className="space-y-2 pt-1 border-t border-gray-200/60">
              <div className="flex items-center justify-between text-[11px]">
                <span className="font-bold text-gray-800">{t('billing.generalDetails')}</span>
                <span className="text-[10px] text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full font-semibold">
                  {t('billing.savedOnBillOnly')}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div className="space-y-1">
                  <label className="text-[10px] font-bold text-gray-700 block">{t('billing.customerName')} *</label>
                  <input
                    type="text"
                    required
                    value={generalName}
                    onChange={(e) => setGeneralName(e.target.value)}
                    placeholder="Select or enter customer"
                    className="w-full h-8 px-2.5 bg-white border border-gray-200 rounded-xl text-xs font-semibold text-gray-900 focus:outline-none focus:border-[#00783C]"
                  />
                </div>

                <div className="space-y-1">
                  <label className="text-[10px] font-bold text-gray-700 block">
                    {generalMobileRequired ? `${t('billing.mobileNumber')} *` : t('billing.mobileOptional')}
                  </label>
                  <input
                    type="tel"
                    required={generalMobileRequired}
                    maxLength={10}
                    value={generalMobile}
                    onChange={(e) => setGeneralMobile(e.target.value.replace(/\D/g, ''))}
                    placeholder="Enter 10-digit mobile number"
                    className="w-full h-8 px-2.5 bg-white border border-gray-200 rounded-xl text-xs font-mono font-semibold text-gray-900 focus:outline-none focus:border-[#00783C]"
                  />
                </div>
              </div>
            </div>
          )}

          {/* ADD / SEARCH CUSTOMER AUTOCOMPLETE DROPDOWN */}
          {customerMode === 'add' && (
            <div className="space-y-2">
              <div className="relative">
                <input
                  type="text"
                  value={customerInput || selectedCustomer?.name || ''}
                  onFocus={() => setIsCustomerDropdownOpen(true)}
                  onChange={(e) => {
                    setCustomerInput(e.target.value);
                    setIsCustomerDropdownOpen(true);
                  }}
                  placeholder="Search customer name, mobile, village..."
                  className="w-full h-9 px-3 bg-white border border-gray-200 rounded-xl text-xs font-semibold text-gray-900 focus:outline-none focus:border-[#00783C]"
                />

                {isCustomerDropdownOpen && (
                  <div className="absolute left-0 right-0 top-full mt-1 bg-white border border-gray-200 rounded-2xl shadow-xl z-50 max-h-60 overflow-y-auto p-1 divide-y divide-gray-100 [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-thumb]:bg-slate-200 [&::-webkit-scrollbar-thumb]:rounded-full hover:[&::-webkit-scrollbar-thumb]:bg-slate-300">
                    <div
                      onClick={() => {
                        setIsCustomerDropdownOpen(false);
                        setIsNewCustModalOpen(true);
                      }}
                      className="p-2.5 hover:bg-emerald-50 text-[#047857] font-bold flex items-center gap-2 cursor-pointer transition-colors border-b border-emerald-100"
                    >
                      <UserPlus className="w-4 h-4 text-[#047857]" />
                      <span>➕ Add New Customer</span>
                    </div>

                    {drawerCustomerOptions.map((c) => (
                      <div
                        key={c._id}
                        onClick={() => {
                          setSelectedCustomer(c);
                          setCustomerInput(c.name);
                          setIsCustomerDropdownOpen(false);
                        }}
                        className="p-2.5 hover:bg-gray-50 flex items-center justify-between cursor-pointer transition-colors"
                      >
                        <div>
                          <span className="font-bold text-gray-900 block">{c.name}</span>
                          <span className="text-[10px] text-gray-500 font-mono">
                            {c.village ? `${c.mobile} • ${c.village}` : c.mobile}
                          </span>
                        </div>
                        {c.outstandingBalance > 0 && (
                          <span className="text-[10px] font-mono font-bold text-red-600">
                            Due: ₹ {c.outstandingBalance.toLocaleString()}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {selectedCustomer && (
                <div className="p-2 bg-emerald-50/70 border border-emerald-200 rounded-xl flex items-center justify-between font-mono text-xs">
                  <div>
                    <span className="font-bold text-gray-900 block">{selectedCustomer.name}</span>
                    <span className="text-[10px] text-gray-600">Mobile: {selectedCustomer.mobile}</span>
                  </div>
                  <div className="text-right">
                    <span className="text-[10px] text-gray-500 block">Current Due</span>
                    <span className="font-bold text-red-600">
                      ₹ {(selectedCustomer.outstandingBalance || 0).toLocaleString()}
                    </span>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* POS-STYLE PRODUCT SEARCH AUTOCOMPLETE DROPDOWN */}
        <div className="relative" ref={drawerProdRef}>
          <div className="relative">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400 pointer-events-none" />
            <input
              ref={drawerProdInputRef}
              type="text"
              value={drawerProdSearch}
              onFocus={() => {
                if (!isSelectingProdRef.current) {
                  setIsDrawerProdDropdownOpen(true);
                }
              }}
              onClick={() => {
                if (!isSelectingProdRef.current) {
                  setIsDrawerProdDropdownOpen(true);
                }
              }}
              onTouchStart={() => {
                if (!isSelectingProdRef.current) {
                  setIsDrawerProdDropdownOpen(true);
                }
              }}
              onChange={(e) => {
                setDrawerProdSearch(e.target.value);
                setSelectedProdIndex(-1);
                setIsDrawerProdDropdownOpen(true);
              }}
              onKeyDown={handleProdSearchKeyDown}
              placeholder="Quick Add Product by Name, Brand, SKU..."
              className="w-full h-9 pl-9 pr-8 bg-gray-50 border border-gray-200 rounded-xl text-xs font-medium text-gray-900 focus:outline-none focus:border-[#00783C] focus:bg-white transition-all shadow-2xs"
            />
            {drawerProdSearch && (
              <button
                type="button"
                onClick={() => {
                  setDrawerProdSearch('');
                  setDebouncedDrawerProdSearch('');
                  setIsDrawerProdDropdownOpen(false);
                  setSelectedProdIndex(-1);
                }}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Autocomplete Dropdown List */}
          {isDrawerProdDropdownOpen && (
            <div className="absolute left-0 right-0 top-full mt-1 bg-white border border-gray-200 rounded-2xl shadow-xl z-50 max-h-60 overflow-y-auto p-1 divide-y divide-gray-100/80 [&::-webkit-scrollbar]:w-1.5 [&::-webkit-scrollbar-thumb]:bg-slate-200 [&::-webkit-scrollbar-thumb]:rounded-full hover:[&::-webkit-scrollbar-thumb]:bg-slate-300">
              {drawerProductOptions.length > 0 ? (
                drawerProductOptions.map((p, idx) => {
                  const brandName = p.brandId?.name || p.companyId?.name || p.brand || 'Vedixa';
                  const catName = p.categoryId?.name || p.category || '';
                  const unitName = p.defaultUnitId?.shortName || p.defaultUnitId?.name || p.unit || 'Bag';
                  const { price: pPrice, batchNumber } = getSalePrice(p);
                  const stockQty = Number(p.totalStock || p.currentStock || p.stock || 0);
                  const isSelected = selectedProdIndex === idx;

                  return (
                    <div
                      key={p._id || p.id}
                      onClick={() => addProductToCart(p, { focusSearch: true })}
                      onMouseEnter={() => setSelectedProdIndex(idx)}
                      className={`p-2 sm:p-2.5 flex items-center justify-between gap-3 cursor-pointer transition-colors rounded-xl ${
                        isSelected
                          ? 'bg-emerald-50 border-l-4 border-l-[#047857]'
                          : 'hover:bg-gray-50 border-l-4 border-l-transparent'
                      }`}
                    >
                      {/* Product Image (40x40) + Name & Brand */}
                      <div className="flex items-center gap-2.5 min-w-0 flex-1">
                        <ProductAvatar
                          src={p.image}
                          name={p.name}
                          size={40}
                          className="w-10 h-10 rounded-lg overflow-hidden shrink-0"
                        />
                        <div className="min-w-0">
                          <span className="font-extrabold text-gray-900 text-xs block truncate leading-tight" title={p.name}>
                            {p.name}
                          </span>
                          <span className="text-[11px] text-gray-500 font-medium truncate block">
                            {brandName}{catName ? ` • ${catName}` : ''}
                          </span>
                        </div>
                      </div>

                      {/* Selling Price & Stock */}
                      <div className="text-right shrink-0">
                        <span className="font-mono font-extrabold text-xs text-gray-900 block">
                          ₹ {formatAmount(pPrice)} <span className="text-[10px] text-gray-400 font-normal">/ {unitName}</span>
                        </span>
                        <span className="text-[11px] font-bold text-[#047857] block">
                          Stock: {stockQty}{batchNumber ? ` • Batch: ${batchNumber}` : ''}
                        </span>
                      </div>
                    </div>
                  );
                })
              ) : drawerProdSearch.trim() ? (
                <div className="p-4 text-center text-gray-400 text-xs flex items-center justify-center gap-2 font-medium">
                  <Search className="w-4 h-4 text-gray-400 shrink-0" />
                  <span>No matching products found</span>
                </div>
              ) : null}
            </div>
          )}
        </div>

        {/* CART ITEMS TABLE */}
        <div className="border border-gray-200/80 rounded-2xl overflow-hidden shadow-2xs">
          <div className="bg-gray-50 px-3 py-2 border-b border-gray-200 flex items-center justify-between text-[11px] font-bold text-gray-700">
            <span>Item Details ({items.length})</span>
            {items.length > 0 && (
              <button
                type="button"
                onClick={handleClearCart}
                className="text-red-600 hover:underline flex items-center gap-1 cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                <span>{t('billing.clearAll')}</span>
              </button>
            )}
          </div>

          {items.length === 0 ? (
            <div className="p-8 text-center space-y-2">
              <ShoppingBag className="w-8 h-8 text-gray-300 mx-auto" />
              <p className="font-bold text-gray-500 text-xs">Cart is empty</p>
              <p className="text-[11px] text-gray-400">Search products above or click any product on the dashboard</p>
            </div>
          ) : (
            <div className="divide-y divide-gray-100">
              {displayItems.map((item, idx) => {
                const itemKey = `${item.id || item.productId || 'cart-item'}-${item.batchNumber || idx}-${idx}`;
                return (
                  <CartItemRow
                    key={itemKey}
                    item={item}
                    onUpdateQty={handleUpdateQty}
                    onDirectQtyInput={handleDirectQtyInput}
                    onUpdatePrice={handleUpdatePrice}
                    onDeleteItem={handleDeleteItem}
                  />
                );
              })}
            </div>
          )}
        </div>

        {/* BILL SUMMARY & ADVANCE APPLIED */}
        <div className="bg-gray-50/70 border border-gray-200/80 p-3.5 rounded-2xl space-y-2.5 font-sans">
          
          <div className="flex justify-between text-gray-600 font-medium">
            <span>{t('billing.subtotal')}</span>
            <span className="font-mono font-bold text-gray-900">
              ₹ {formatAmount(subtotal)}
            </span>
          </div>

          {productDiscountTotal > 0 && (
            <>
              <div className="flex justify-between text-xs font-semibold text-emerald-700">
                <span>Product Discount</span>
                <span className="font-mono font-extrabold">
                  - ₹ {formatAmount(productDiscountTotal)}
                </span>
              </div>
              <div className="flex justify-between text-[11px] font-semibold text-slate-600">
                <span>Net After Product Discount</span>
                <span className="font-mono font-bold text-slate-800">
                  ₹ {formatAmount(netAfterProductDiscount)}
                </span>
              </div>
            </>
          )}

          {/* DISCOUNT PRIORITY CONTROLS (#2, #3, #4) */}
          <div className="space-y-1 border-t border-b border-gray-200/60 py-2">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="text-gray-700 font-bold">Bill Discount</span>
                {activeDiscount.source === 'shop' && (
                  <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-0.5 rounded-full truncate">
                    ✨ Shop Discount Auto-Applied
                  </span>
                )}
                {activeDiscount.source === 'manual' && (
                  <span className="text-[10px] font-bold text-[#047857] bg-emerald-50 border border-emerald-300 px-2 py-0.5 rounded-full truncate">
                    Manual Discount (Overrides Shop)
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <select
                  value={manualDiscountType}
                  onChange={(e) => setManualDiscountType(e.target.value)}
                  className="h-7 px-2 bg-white border border-emerald-300 hover:border-[#047857] rounded-lg text-xs font-extrabold text-[#047857] focus:outline-none focus:border-[#047857] focus:ring-2 focus:ring-emerald-500/20 cursor-pointer shadow-2xs transition-colors"
                >
                  <option value="amount" className="font-bold text-gray-900 bg-white">₹</option>
                  <option value="percentage" className="font-bold text-gray-900 bg-white">%</option>
                </select>

                <div className="relative">
                  <input
                    type="number"
                    value={manualDiscountValue}
                    onChange={(e) => setManualDiscountValue(e.target.value)}
                    placeholder={
                      isShopDiscountEnabled
                        ? `${shopDiscountData?.discountValue}${shopDiscountData?.discountType === 'percentage' ? '%' : ' (Shop)'}`
                        : '0'
                    }
                    className="w-24 h-7 pl-2 pr-5 bg-white border border-gray-200 rounded-lg font-mono font-bold text-right text-xs focus:outline-none focus:border-[#00783C]"
                  />
                  {manualDiscountValue && (
                    <button
                      type="button"
                      onClick={() => setManualDiscountValue('')}
                      className="absolute right-1 top-1/2 -translate-y-1/2 text-gray-400 hover:text-red-600 cursor-pointer"
                      title="Clear manual discount to restore Shop Discount"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>
              </div>
            </div>

            {billDiscountAmount > 0 && (
              <div className="space-y-0.5 pt-0.5">
                <div className="flex justify-between text-xs font-semibold text-emerald-700">
                  <span>{activeDiscount.label}</span>
                  <span className="font-mono font-extrabold">- ₹ {formatAmount(billDiscountAmount)}</span>
                </div>
                {activeDiscount.source === 'shop' && shopDiscountInfo?.excludedItemsCount > 0 && (
                  <p className="text-[10px] text-slate-500">
                    Applied on eligible net ₹ {formatAmount(shopDiscountInfo.eligibleNetAmount)} ({shopDiscountInfo.excludedItemsCount} excluded)
                  </p>
                )}
              </div>
            )}
            {isShopDiscountEnabled && !manualDiscountValue && billDiscountAmount === 0 && items.length > 0 && shopDiscountInfo?.eligibleItemsCount === 0 && (
              <p className="text-[10px] text-amber-700 font-medium pt-0.5">
                Shop discount active, but current cart items do not match applicability rules.
              </p>
            )}

            {/* GST / Tax Row (Dynamic Rate Badge or Amount) */}
            <div className="flex justify-between text-xs font-semibold text-slate-700 pt-0.5 border-t border-slate-100">
              <span>
                GST / Tax {gstCalculation.isGstEnabled ? `(${gstCalculation.gstRateLabel || `${gstCalculation.gstRate}%`})` : '(0%)'}
              </span>
              <span className="font-mono font-extrabold text-slate-900">
                + ₹ {formatAmount(gstCalculation.gstAmount)}
              </span>
            </div>
            {gstSetupWarnings.length > 0 && (
              <div className="text-[10px] text-amber-700 font-medium space-y-0.5" role="status">
                {gstSetupWarnings.map((w) => (
                  <p key={w}>⚠ {w}</p>
                ))}
              </div>
            )}
            {invoiceCalculation.roundOff !== 0 && (
              <div className="flex justify-between text-xs font-semibold text-slate-500 pt-0.5">
                <span>Round Off</span>
                <span className="font-mono">{invoiceCalculation.roundOff > 0 ? '+' : '-'} ₹ {formatAmount(Math.abs(invoiceCalculation.roundOff))}</span>
              </div>
            )}
          </div>

          {/* Advance Used Indicator if customer has advance */}
          {advanceUsed > 0 && (
            <div className="flex justify-between text-emerald-700 font-bold bg-emerald-50/80 p-2 rounded-xl border border-emerald-200 text-[11px]">
              <span>Customer Advance Applied</span>
              <span className="font-mono">- ₹ {formatAmount(advanceUsed)}</span>
            </div>
          )}

          {/* Grand Total / Current Invoice Row */}
          <div className="flex justify-between items-center text-gray-900 font-extrabold text-sm pt-1">
            <span>Current Invoice</span>
            <span className="font-mono text-[#047857] text-base font-extrabold">
              ₹ {formatAmount(grandTotal)}
            </span>
          </div>

          {/* Registered Customer Old Due Breakdown */}
          {customerMode === 'added' && selectedCustomer && customerOldDue > 0 && (
            <div className="bg-amber-50/90 border border-amber-200 rounded-xl p-2.5 space-y-1.5 text-xs">
              <div className="flex justify-between items-center text-amber-900 font-medium">
                <span>Old Due (Previous Balance):</span>
                <span className="font-mono font-bold text-amber-900">
                  ₹ {formatAmount(customerOldDue)}
                </span>
              </div>
              <div className="flex justify-between items-center text-gray-900 font-black border-t border-amber-200/80 pt-1 text-[13px]">
                <span>Total Amount Due:</span>
                <span className="font-mono text-red-600 font-black">
                  ₹ {formatAmount(grandTotal + customerOldDue)}
                </span>
              </div>
            </div>
          )}

          {/* EDITABLE PAID AMOUNT FIELD */}
          <div className="pt-2 space-y-1">
            <div className="flex items-center justify-between">
              <label className="text-[11px] font-extrabold text-gray-900 block">
                Payment for This Invoice (₹) <span className="text-red-500">*</span>
              </label>

              {/* Dynamic Payment State Helper Tag */}
              {effectivePaidAmount === netBillToPay ? (
                <span className="text-[10px] font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-md">
                  Exact Payment (Bill Settled)
                </span>
              ) : effectivePaidAmount < netBillToPay ? (
                <span className="text-[10px] font-bold text-amber-700 bg-amber-50 px-2 py-0.5 rounded-md">
                  Bill Due: ₹ {(netBillToPay - effectivePaidAmount).toLocaleString('en-IN')}
                </span>
              ) : (
                <span className="text-[10px] font-bold text-red-700 bg-red-50 border border-red-200 px-2 py-0.5 rounded-md">
                  Max allowed: ₹ {netBillToPay.toLocaleString('en-IN')}
                </span>
              )}
            </div>

            <input
              type="number"
              max={netBillToPay}
              min={0}
              value={displayedPaidAmountInput}
              onChange={(e) => {
                setPaidAmountInput(e.target.value);
                setIsPaidAmountCustom(true);
              }}
              placeholder="0"
              className={`w-full h-9 px-3 rounded-xl font-mono font-extrabold text-sm focus:outline-none transition-colors ${
                effectivePaidAmount > netBillToPay
                  ? 'bg-red-50/80 border border-red-300 text-red-700 focus:border-red-500 focus:ring-2 focus:ring-red-200'
                  : 'bg-[#ECFDF5] border border-emerald-300 text-[#047857] focus:border-[#00783C]'
              }`}
            />
            {effectivePaidAmount > netBillToPay && (
              <p className="text-[11px] font-medium text-red-600">
                Payment cannot exceed the invoice amount. Please record extra payment from Customer Ledger.
              </p>
            )}
          </div>

          {/* Balance Breakdown After Payment */}
          {customerMode === 'added' && selectedCustomer && customerOldDue > 0 && (
            <div className="bg-slate-50 border border-slate-200/80 rounded-xl p-2.5 space-y-1 text-[11px]">
              <div className="flex justify-between text-slate-600 font-medium">
                <span>Current Invoice Balance:</span>
                <span className="font-mono font-bold text-slate-800">
                  ₹ {formatAmount(Math.max(0, netBillToPay - effectivePaidAmount))}
                </span>
              </div>
              <div className="flex justify-between text-slate-600 font-medium">
                <span>Old Due:</span>
                <span className="font-mono font-bold text-amber-800">
                  ₹ {formatAmount(customerOldDue)}
                </span>
              </div>
              <div className="flex justify-between text-slate-900 font-black border-t border-slate-200 pt-1 text-xs">
                <span>Remaining Total Balance:</span>
                <span className="font-mono text-red-600">
                  ₹ {formatAmount(Math.max(0, netBillToPay - effectivePaidAmount) + customerOldDue)}
                </span>
              </div>
            </div>
          )}
        </div>

        {/* PAYMENT MODE & NOTES */}
        <div className="space-y-2">
          <label className="text-[11px] font-semibold text-gray-700 block">{t('billing.paymentMode')}</label>
          <div className="grid grid-cols-5 gap-1.5">
            {['Cash', 'UPI', 'Card', 'Credit', 'Bank Transfer'].map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => setSelectedPaymentMode(mode)}
                className={`py-1.5 px-1 rounded-xl text-[10px] font-bold border transition-all cursor-pointer text-center ${
                  selectedPaymentMode === mode
                    ? 'bg-[#ECFDF5] text-[#047857] border-[#A7F3D0] shadow-2xs'
                    : 'bg-gray-50 border-gray-200 text-gray-700 hover:bg-gray-100'
                }`}
              >
                {mode}
              </button>
            ))}
          </div>
          {selectedPaymentMode === 'Credit' && (
            <p className="text-[10px] font-semibold text-amber-700">
              Credit bill: an amount entered as paid is recorded as cash received now.
            </p>
          )}

          <input
            type="text"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="Add bill notes / reference (Optional)..."
            className="w-full h-8 px-2.5 bg-gray-50 border border-gray-200 rounded-xl text-xs text-gray-900 focus:outline-none focus:border-[#00783C]"
          />
        </div>

      </div>

      {/* FOOTER ACTION BUTTONS */}
      <div className="sticky bottom-0 bg-white border-t border-gray-200 p-3 space-y-1.5 shadow-lg">
        <div className="grid grid-cols-12 gap-2">
          <button
            type="button"
            disabled={items.length === 0 || isSavingBill || isPrintingBill || isWhatsAppProcessing}
            onClick={handlePrintBill}
            className="col-span-3 py-2.5 px-1.5 text-[11px] font-bold text-gray-700 bg-white border border-gray-300 hover:bg-gray-50 rounded-xl flex items-center justify-center gap-1 cursor-pointer disabled:opacity-50"
          >
            {isPrintingBill ? (
              <span className="text-[10px] animate-pulse">Saving &amp; Printing...</span>
            ) : (
              <>
                <Printer className="w-3.5 h-3.5" />
                <span>{t('billing.printBill')}</span>
              </>
            )}
          </button>

          <button
            type="button"
            disabled={items.length === 0 || isSavingBill || isPrintingBill || isWhatsAppProcessing}
            onClick={handleWhatsAppFlow}
            className="col-span-4 py-2.5 px-1 text-[11px] font-bold text-white bg-[#047857] hover:bg-[#036448] rounded-xl shadow-2xs flex items-center justify-center gap-1 transition-all cursor-pointer disabled:opacity-50"
          >
            {isWhatsAppProcessing ? (
              <span className="text-[10px] animate-pulse">Saving &amp; WhatsApp...</span>
            ) : (
              <>
                <MessageSquare className="w-3.5 h-3.5 text-white" />
                <span>WhatsApp</span>
              </>
            )}
          </button>

          <button
            type="button"
            disabled={items.length === 0 || isSavingBill || isPrintingBill || isWhatsAppProcessing}
            onClick={handleSubmitBill}
            className="col-span-5 py-2.5 px-1.5 text-[11px] font-extrabold text-white bg-slate-900 hover:bg-slate-800 rounded-xl shadow-md flex items-center justify-center gap-1 transition-all cursor-pointer disabled:opacity-50"
          >
            {isSavingBill ? (
              <span>Saving...</span>
            ) : (
              <>
                <Check className="w-3.5 h-3.5 stroke-[3]" />
                <span>Submit &amp; Save Bill</span>
              </>
            )}
          </button>
        </div>
      </div>

      {/* Unified Reusable Add Customer Modal */}
      <AddCustomerModal
        isOpen={isNewCustModalOpen}
        onClose={() => setIsNewCustModalOpen(false)}
        onCustomerCreated={(newCust) => {
          setSelectedCustomer(newCust);
          setCustomerMode('add');
          setCustomerInput(newCust.name || '');
          setIsCustomerDropdownOpen(false);
        }}
      />
    </aside>
    </>
  );
}
