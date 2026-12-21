import { Trash2, Edit, PackageOpen } from 'lucide-react';
import ProductAvatar from '../ui/ProductAvatar';
import { formatAmount } from '../../utils/money';
import { calculatePurchaseLine, calculatePurchaseTotals } from '../../utils/purchaseTotals';
import { PURCHASE_GST_RATES } from '../../utils/purchaseCalculation';

export default function PurchaseItemsTable({
  items = [],
  categories = [],
  units = [],
  onItemChange,
  onItemDelete,
  onEditProduct,
  gstOptions = {},
  onGstOptionsChange,
  batchIssues = [],
}) {
  const totalItemsCount = items.length;
  const invoiceTotals = calculatePurchaseTotals(items, gstOptions);
  const totalAmount = invoiceTotals.totalInvoiceAmount;
  const gstSelect = (item, idx, className) => (
    <select
      value={item.purchaseGstRate ?? ''}
      onChange={(e) => onItemChange(idx, 'purchaseGstRate', e.target.value)}
      title="GST rate on the supplier's bill. Leave as '-' if the bill shows no GST for this line."
      className={className}
    >
      <option value="">-</option>
      {PURCHASE_GST_RATES.map((rate) => <option key={rate} value={rate}>{rate}%</option>)}
    </select>
  );

  // Batch number (supplier / manufacturer, blank = automatic) and expiry date of the new batch this line creates
  const batchFields = (item, idx, productName, compact) => (
    <>
      <input
        type="text"
        maxLength={50}
        aria-label={`Batch number for ${productName}`}
        value={item.batchNumber || ''}
        onChange={(e) => onItemChange(idx, 'batchNumber', e.target.value)}
        placeholder={compact ? 'Batch no. (auto)' : 'Auto'}
        title="Batch number printed on the supplier's bags. Leave blank to get the next number automatically."
        className={compact
          ? 'w-full h-8 px-2 bg-gray-50 border border-gray-200 rounded-xl text-xs font-mono text-gray-900 focus:outline-none focus:border-[#00783C]'
          : 'w-24 h-6 px-1.5 bg-white border border-gray-300 rounded text-[10px] font-mono text-gray-900 focus:outline-none focus:border-[#00783C]'}
      />
      <input
        type="date"
        aria-label={`Expiry date for ${productName}`}
        value={item.expiryDate || ''}
        onChange={(e) => onItemChange(idx, 'expiryDate', e.target.value)}
        title="Expiry date of this batch (optional)"
        className={compact
          ? 'w-full h-8 px-2 bg-gray-50 border border-gray-200 rounded-xl text-xs text-gray-900 focus:outline-none focus:border-[#00783C]'
          : 'h-6 px-1 bg-white border border-gray-300 rounded text-[10px] text-gray-700 focus:outline-none focus:border-[#00783C]'}
      />
    </>
  );
  const batchIssue = (idx) => batchIssues[idx]
    ? <span role="alert" className="text-[10px] text-red-600 font-semibold block leading-tight">{batchIssues[idx]}</span>
    : null;

  return (
    <div className="bg-white border border-gray-200/80 rounded-xl overflow-hidden shadow-2xs">
      {/* DESKTOP PURCHASE ITEMS TABLE */}
      <div className="hidden md:block w-full overflow-x-auto">
        <table className="w-full text-xs border-collapse min-w-[760px]">
          <thead className="bg-[#F8FAFC] border-b border-gray-200/90 text-gray-700 font-bold text-[11px]">
            <tr>
              <th className="py-2.5 px-3 w-10 text-center align-middle">#</th>
              <th className="py-2.5 px-3 min-w-[180px] text-center align-middle">Product</th>
              <th className="py-2.5 px-2 w-24 text-center align-middle">Category</th>
              <th className="py-2.5 px-2 w-16 text-center align-middle">Unit</th>
              <th className="py-2.5 px-2 w-16 text-center align-middle">Qty</th>
              <th className="py-2.5 px-2 w-28 text-center align-middle">Purchase Rate (₹)</th>
              <th className="py-2.5 px-2 w-28 text-center align-middle">Selling Price (₹)</th>
              <th className="py-2.5 px-2 w-24 text-center align-middle">Discount (%)</th>
              <th className="py-2.5 px-2 w-20 text-center align-middle">GST (%)</th>
              <th className="py-2.5 px-3 w-28 text-center align-middle">Amount (₹)</th>
              <th className="py-2.5 px-2 w-16 text-center align-middle">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 font-normal text-gray-800">
            {items.length > 0 ? (
              items.map((item, idx) => {
                const lineTotal = calculatePurchaseLine(item).net;

                const brandName = item.product?.brandId?.name || item.product?.companyId?.name || 'Brand';
                const productName = item.product?.name || 'Product';
                const productImage = item.product?.image;

                const categoryObj = categories.find((c) => c._id === (item.categoryId || item.product?.categoryId?._id || item.product?.categoryId));
                const categoryName = categoryObj?.name || item.product?.categoryId?.name || 'Category';

                const unitObj = units.find((u) => u._id === (item.unitId || item.product?.defaultUnitId?._id || item.product?.defaultUnitId || item.product?.unitId?._id || item.product?.unitId));
                const unitName = unitObj?.shortName || unitObj?.name || item.product?.defaultUnitId?.shortName || item.product?.defaultUnitId?.name || item.product?.unitId?.name || 'Unit';


                const itemSellingPrice = item.sellingPrice !== undefined
                  ? item.sellingPrice
                  : (item.product?.currentSellingPrice ?? item.product?.defaultSellingPrice ?? '');

                return (
                  <tr key={item.tempId || idx} className="hover:bg-slate-50/70 transition-colors">
                    {/* Index */}
                    <td className="py-2.5 px-3 text-center text-gray-500 font-medium align-middle">
                      {idx + 1}
                    </td>

                    {/* Product */}
                    <td className="py-2.5 px-3 align-middle text-left">
                      <div className="flex items-center gap-2.5">
                        <ProductAvatar
                          src={productImage}
                          name={productName}
                          size={40}
                        />

                        <div className="flex flex-col justify-center min-w-0 space-y-0.5">
                          <span className="font-bold text-xs text-gray-900 leading-tight block truncate max-w-[180px]" title={productName}>
                            {productName}
                          </span>
                          <span className="text-[11px] font-normal text-gray-500 block truncate">
                            {brandName}
                          </span>
                          <div className="flex items-center gap-1 pt-0.5">
                            {batchFields(item, idx, productName, false)}
                          </div>
                          {batchIssue(idx)}
                        </div>
                      </div>
                    </td>

                    {/* Category */}
                    <td className="py-2.5 px-2 text-xs text-center text-gray-700 font-normal align-middle">
                      {categoryName}
                    </td>

                    {/* Unit */}
                    <td className="py-2.5 px-2 text-xs text-center text-gray-700 font-normal align-middle">
                      {unitName}
                    </td>

                    {/* Qty */}
                    <td className="py-2.5 px-2 align-middle text-center">
                      <input
                        type="number"
                        min="1"
                        onFocus={(e) => e.target.select()}
                        value={item.quantity === 0 || item.quantity === '0' || !item.quantity ? '' : item.quantity}
                        onChange={(e) => onItemChange(idx, 'quantity', e.target.value)}
                        placeholder="1"
                        className="w-14 h-7 px-1 bg-white border border-gray-300 rounded text-xs font-semibold text-gray-900 focus:outline-none focus:border-[#00783C] text-center mx-auto block"
                      />
                    </td>

                    {/* Purchase Rate (₹) */}
                    <td className="py-2.5 px-2 align-middle text-center">
                      <input
                        type="number"
                        step="0.01"
                        onFocus={(e) => e.target.select()}
                        value={item.purchaseRate === 0 || item.purchaseRate === '0' || !item.purchaseRate ? '' : item.purchaseRate}
                        onChange={(e) => onItemChange(idx, 'purchaseRate', e.target.value)}
                        placeholder="0.00"
                        className="w-20 h-7 px-1 bg-white border border-gray-300 rounded text-xs font-semibold text-gray-900 focus:outline-none focus:border-[#00783C] text-center mx-auto block font-mono"
                      />
                    </td>

                    {/* Selling Price (₹) */}
                    <td className="py-2.5 px-2 align-middle text-center">
                      <input
                        type="number"
                        step="0.01"
                        onFocus={(e) => e.target.select()}
                        value={itemSellingPrice === 0 || itemSellingPrice === '0' || !itemSellingPrice ? '' : itemSellingPrice}
                        onChange={(e) => onItemChange(idx, 'sellingPrice', e.target.value)}
                        placeholder="0.00"
                        className="w-20 h-7 px-1 bg-emerald-50/50 border border-emerald-300 rounded text-xs font-bold text-[#00783C] focus:outline-none focus:border-[#00783C] text-center mx-auto block font-mono"
                      />
                    </td>

                    {/* Discount (%) */}
                    <td className="py-2.5 px-2 align-middle text-center">
                      <div className="flex items-center justify-center gap-1">
                        <input
                          type="number"
                          step="0.01"
                          onFocus={(e) => e.target.select()}
                          value={item.discount === 0 || item.discount === '0' || !item.discount ? '' : item.discount}
                          onChange={(e) => onItemChange(idx, 'discount', e.target.value)}
                          placeholder="0"
                          className="w-12 h-7 px-1 bg-white border border-gray-300 rounded text-xs font-semibold text-gray-900 text-center focus:outline-none focus:border-[#00783C] font-mono"
                        />
                        <button
                          type="button"
                          onClick={() => onItemChange(idx, 'discountType', item.discountType === 'Amount' || item.discountType === '₹' ? 'Percentage' : 'Amount')}
                          className="h-7 px-1.5 bg-emerald-50 text-[#00783C] border border-emerald-200 rounded text-[10px] font-bold hover:bg-emerald-100 transition-colors cursor-pointer"
                          title="Toggle Discount Type (% or ₹)"
                        >
                          {item.discountType === 'Amount' || item.discountType === '₹' ? '₹' : '%'}
                        </button>
                      </div>
                    </td>

                    {/* Purchase GST (%) on the supplier's bill */}
                    <td className="py-2.5 px-2 align-middle text-center">
                      {gstSelect(item, idx, 'w-16 h-7 px-1 bg-white border border-gray-300 rounded text-xs font-semibold text-gray-900 focus:outline-none focus:border-[#00783C]')}
                    </td>

                    {/* Amount (₹) */}
                    <td className="py-2.5 px-3 text-center font-bold text-gray-900 text-xs align-middle">
                      ₹ {formatAmount(lineTotal)}
                    </td>

                    {/* Actions */}
                    <td className="py-2.5 px-2 text-center align-middle">
                      <div className="flex items-center justify-center gap-1">
                        {onEditProduct && item.product && (
                          <button
                            type="button"
                            onClick={() => onEditProduct(item.product)}
                            className="p-1 rounded text-emerald-700 hover:bg-emerald-50 hover:text-emerald-900 transition-colors cursor-pointer"
                            title="Edit Product Master Details"
                          >
                            <Edit className="w-3.5 h-3.5" />
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => onItemDelete(idx)}
                          className="p-1 rounded text-red-500 hover:bg-red-50 hover:text-red-700 transition-colors cursor-pointer"
                          title="Remove Item from Purchase"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })
            ) : (
              /* EMPTY STATE MATCHING REFERENCE IMAGE */
              <tr>
                <td colSpan={11} className="py-12 text-center align-middle">
                  <div className="flex flex-col items-center justify-center space-y-2">
                    <div className="w-12 h-12 rounded-2xl bg-gray-50 flex items-center justify-center text-gray-300">
                      <PackageOpen className="w-8 h-8 stroke-[1.5]" />
                    </div>
                    <div>
                      <p className="text-sm font-bold text-gray-700">No products added yet</p>
                      <p className="text-xs text-gray-400 font-normal mt-0.5">Search and add products to create your purchase list</p>
                    </div>
                  </div>
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {/* MOBILE PURCHASE ITEM CARDS */}
      <div className="block md:hidden space-y-3 p-3">
        {items.length > 0 ? (
          items.map((item, idx) => {
            const lineTotal = calculatePurchaseLine(item).net;

            const brandName = item.product?.brandId?.name || item.product?.companyId?.name || 'Brand';
            const productName = item.product?.name || 'Product';
            const productImage = item.product?.image;

            const categoryObj = categories.find((c) => c._id === (item.categoryId || item.product?.categoryId?._id || item.product?.categoryId));
            const categoryName = categoryObj?.name || item.product?.categoryId?.name || 'Category';

            const unitObj = units.find((u) => u._id === (item.unitId || item.product?.defaultUnitId?._id || item.product?.defaultUnitId || item.product?.unitId?._id || item.product?.unitId));
            const unitName = unitObj?.shortName || unitObj?.name || item.product?.defaultUnitId?.shortName || item.product?.defaultUnitId?.name || item.product?.unitId?.name || 'Unit';

            return (
              <div
                key={item.tempId || idx}
                className="bg-white border border-gray-200/90 rounded-2xl p-3.5 shadow-2xs space-y-3 font-sans"
              >
                {/* Header */}
                <div className="flex items-start justify-between border-b border-gray-100 pb-2 gap-2">
                  <div className="flex items-center gap-2.5 min-w-0">
                    <ProductAvatar src={productImage} name={productName} size={36} />
                    <div className="min-w-0">
                      <span className="font-bold text-gray-900 text-xs block leading-tight truncate">{productName}</span>
                      <span className="text-[11px] text-gray-500 font-normal block">{brandName} • {categoryName}</span>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => onItemDelete(idx)}
                    className="p-1.5 rounded-lg text-red-500 hover:bg-red-50 cursor-pointer shrink-0"
                    title="Remove Item"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>

                {/* Editable Inputs Grid */}
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div>
                    <label className="text-[10px] text-gray-400 font-bold block uppercase tracking-wider mb-1">Qty ({unitName})</label>
                    <input
                      type="number"
                      min="1"
                      onFocus={(e) => e.target.select()}
                      value={item.quantity === 0 || item.quantity === '0' || !item.quantity ? '' : item.quantity}
                      onChange={(e) => onItemChange(idx, 'quantity', e.target.value)}
                      placeholder="1"
                      className="w-full h-8 px-2 bg-gray-50 border border-gray-200 rounded-xl text-xs font-mono font-bold text-gray-900 focus:outline-none focus:border-[#00783C]"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] text-gray-400 font-bold block uppercase tracking-wider mb-1">Rate (₹)</label>
                    <input
                      type="number"
                      step="0.01"
                      onFocus={(e) => e.target.select()}
                      value={item.purchaseRate === 0 || item.purchaseRate === '0' || !item.purchaseRate ? '' : item.purchaseRate}
                      onChange={(e) => onItemChange(idx, 'purchaseRate', e.target.value)}
                      placeholder="0.00"
                      className="w-full h-8 px-2 bg-gray-50 border border-gray-200 rounded-xl text-xs font-mono font-bold text-gray-900 focus:outline-none focus:border-[#00783C]"
                    />
                  </div>
                  <div>
                    <label className="text-[10px] text-gray-400 font-bold block uppercase tracking-wider mb-1">GST (%)</label>
                    {gstSelect(item, idx, 'w-full h-8 px-2 bg-gray-50 border border-gray-200 rounded-xl text-xs font-bold text-gray-900 focus:outline-none focus:border-[#00783C]')}
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div className="col-span-2 grid grid-cols-2 gap-2">
                    <label className="text-[10px] text-gray-400 font-bold uppercase tracking-wider">Batch No.</label>
                    <label className="text-[10px] text-gray-400 font-bold uppercase tracking-wider">Expiry</label>
                    {batchFields(item, idx, productName, true)}
                  </div>
                  <div className="col-span-2">{batchIssue(idx)}</div>
                </div>

                {/* Item Line Total */}
                <div className="p-2.5 bg-slate-50/80 rounded-xl border border-slate-100 flex items-center justify-between font-mono">
                  <span className="text-[10px] text-gray-400 font-bold uppercase font-sans">Line Total</span>
                  <span className="text-xs font-bold text-[#00783C]">
                    ₹ {formatAmount(lineTotal)}
                  </span>
                </div>
              </div>
            );
          })
        ) : (
          <div className="p-8 text-center text-gray-400 italic bg-white rounded-2xl border border-gray-200">
            No products added yet
          </div>
        )}
      </div>

      {/* Table Footer Summary Row */}
      <div className="px-4 py-2.5 bg-[#F8FAFC] border-t border-gray-200/80 flex items-center justify-between text-xs font-semibold text-gray-700">
        <div>
          Total Items: <span className="text-[#00783C] font-bold ml-1">{totalItemsCount}</span>
        </div>

        {onGstOptionsChange && (
          <div className="flex flex-wrap items-center gap-3 text-[11px]">
            <label className="flex items-center gap-1">
              <span>Supplier GST:</span>
              <select
                value={gstOptions.gstType || 'CGST_SGST'}
                onChange={(e) => onGstOptionsChange({ ...gstOptions, gstType: e.target.value })}
                className="h-7 px-1 bg-white border border-gray-300 rounded text-xs"
              >
                <option value="CGST_SGST">CGST + SGST (same state)</option>
                <option value="IGST">IGST (other state)</option>
              </select>
            </label>
            <label className="flex items-center gap-1 cursor-pointer">
              <input
                type="checkbox"
                checked={gstOptions.ratesIncludeGst === true}
                onChange={(e) => onGstOptionsChange({ ...gstOptions, ratesIncludeGst: e.target.checked })}
              />
              <span>Rates include GST</span>
            </label>
            {invoiceTotals.taxAmount > 0 && (
              <span>GST: <span className="font-bold">₹ {formatAmount(invoiceTotals.taxAmount)}</span></span>
            )}
          </div>
        )}

        <div className="flex items-center gap-2">
          <span>Total Amount:</span>
          <span className="text-xs sm:text-sm font-bold text-[#00783C]">
            ₹ {formatAmount(totalAmount)}
          </span>
        </div>
      </div>
    </div>
  );
}
