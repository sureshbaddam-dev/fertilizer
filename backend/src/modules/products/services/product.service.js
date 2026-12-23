import mongoose from 'mongoose';
import { Product } from '../models/product.model.js';
import { productRepository } from '../repositories/product.repository.js';
import { ProductBatch } from '../models/productBatch.model.js';
import { categoryRepository } from '../../masters/repositories/category.repository.js';
import { AppError } from '../../../utils/appError.js';
import { keepSameTenant, requireUserId } from '../../../common/tenantScope.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { logger } from '../../../config/logger.config.js';
import { isConfigured, normalizeMoney, resolveEffectiveDiscount, resolveEffectiveGstRate } from '../../../utils/pricingUtils.js';
import { PurchaseItem } from '../../purchases/models/purchaseItem.model.js';
import { SalesInvoice } from '../../sales/models/salesInvoice.model.js';
import { StockLedger } from '../../purchases/models/stockLedger.model.js';
import { Category } from '../../masters/models/category.model.js';
import { Brand } from '../../masters/models/brand.model.js';
import { Unit } from '../../masters/models/unit.model.js';
import { Supplier } from '../../suppliers/models/supplier.model.js';
import { withRetriedTransaction } from '../../../utils/transaction.utils.js';
import { roundPaise } from '../../../utils/money.js';
import { compareBatchesFefo, isBatchExpired, splitBatchesForSale, batchPurchaseTime } from '../batchSelection.js';
import { attachFifoDates } from '../batchFifoDate.js';
import { cloudinaryProductImageService } from './cloudinaryProductImage.service.js';
import { deleteFromCloudinary } from '../../../utils/cloudinary.utils.js';
import { getShopPrefixLetter } from '../../../utils/shopSettingsCache.utils.js';
import { createSafeSearchRegex, createSafeExactRegex, escapeRegex } from '../../../utils/regex.utils.js';

/**
 * Stocked batches in the order billing sells them (first to expire first, expired ones last because
 * they cannot be sold), so the price shown for a product is the price its next bill charges.
 */
const inSellingOrder = (activeBatches) => {
  const { sellable } = splitBatchesForSale(activeBatches);
  return [...sellable, ...activeBatches.filter((b) => !sellable.includes(b))];
};

/**
 * The low-stock alert level sent for a product. 0 is a real value (no alert); only a missing value
 * gets the usual 10. Anything that is not a whole, non-negative number is refused.
 */
function parseMinimumStockAlert(data) {
  const raw = data.minimumStockAlert !== undefined && data.minimumStockAlert !== null && data.minimumStockAlert !== ''
    ? data.minimumStockAlert
    : data.minStockAlert;
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) return 10;
  const n = Number(raw);
  if (typeof raw === 'boolean' || !Number.isFinite(n) || n < 0) {
    throw new AppError('Minimum stock alert must be 0 or more', HTTP_STATUS.BAD_REQUEST);
  }
  return n;
}

/** A product code (SKU) belongs to one product of the shop only, whatever its letter case. */
async function assertProductCodeFree(code, userId, exceptId = null) {
  const clean = typeof code === 'string' ? code.trim() : '';
  if (!clean) return;
  const filter = { userId, code: new RegExp(`^${escapeRegex(clean)}$`, 'i') };
  if (exceptId) filter._id = { $ne: exceptId };
  const other = await Product.findOne(filter, 'name isActive').lean().exec();
  if (other) {
    throw new AppError(
      `Product code "${clean}" is already used by "${other.name}"${other.isActive === false ? ' (deactivated)' : ''}. Use a different code.`,
      HTTP_STATUS.CONFLICT
    );
  }
}

/**
 * Computes FIFO batch-layer physical stock valuation up to calculatedCurrentStock.
 */
function calculateBatchLayerStockValuation(activeBatches, fallbackBatches, productObj, calculatedCurrentStock) {
  let remainingStockToValue = calculatedCurrentStock;
  let calculatedStockValue = 0;

  const activeBatchesSorted = [...activeBatches].sort((a, b) => batchPurchaseTime(a) - batchPurchaseTime(b) || compareBatchesFefo(a, b));

  for (const b of activeBatchesSorted) {
    if (remainingStockToValue <= 0) break;
    const bStock = Math.max(0, Number(b.currentStock ?? b.quantityRemaining ?? 0));
    if (bStock <= 0) continue;
    const allocated = Math.min(bStock, remainingStockToValue);
    const bRate = Number(b.purchaseRate ?? productObj.defaultPurchaseRate ?? 0);
    calculatedStockValue += allocated * bRate;
    remainingStockToValue -= allocated;
  }

  if (remainingStockToValue > 0) {
    const fallbackRate = Number(
      productObj.defaultPurchaseRate ||
      activeBatches[0]?.purchaseRate ||
      fallbackBatches[0]?.purchaseRate ||
      productObj.purchaseRate ||
      productObj.purchasePrice ||
      0
    );
    calculatedStockValue += remainingStockToValue * fallbackRate;
  }

  return calculatedStockValue;
}

/**
 * A batch number as typed (manufacturer / supplier lot): trimmed, inner spaces collapsed, case kept.
 * Old placeholder values (BATCH-..., AUTO...) mean "no number given" and return ''.
 */
export function normalizeBatchNumber(value) {
  const text = String(value ?? '').trim().replace(/\s+/g, ' ');
  const upper = text.toUpperCase();
  return upper.startsWith('BATCH-') || upper.startsWith('AUTO') ? '' : text;
}

export const MAX_BATCH_NUMBER_LENGTH = 50;

/**
 * The active (not deleted) batch of one product with this number, ignoring letter case, or null.
 * One product may not have two active batches with the same number; different products may share
 * a manufacturer lot number. Pass the session inside a transaction so earlier writes are seen.
 */
export async function findActiveBatchByNumber({ userId, productId, batchNumber, session = null, excludeIds = [] }) {
  if (!userId) throw new Error('userId is required');
  const filter = {
    userId,
    productId,
    batchNumber: new RegExp(`^${escapeRegex(batchNumber)}$`, 'i'),
    isDeleted: { $ne: true },
  };
  if (excludeIds.length > 0) filter._id = { $nin: excludeIds };
  return ProductBatch.findOne(filter, 'batchNumber purchaseId isOpeningStock productName', session ? { session } : {}).lean().exec();
}

export async function generateNextBatchNumber(userId, session = null) {
  if (!userId) throw new Error('userId is required');

  const shopLetter = await getShopPrefixLetter(userId, 'A');

  const now = new Date();
  const yy = String(now.getFullYear()).slice(-2);
  const mm = String(now.getMonth() + 1).padStart(2, '0');
  const prefix = `${shopLetter}B${yy}${mm}`;

  const prefixRegex = new RegExp(`^${prefix}(\\d+)$`, 'i');
  const opts = session ? { session } : {};
  const batches = await ProductBatch.find({ userId, batchNumber: { $regex: prefixRegex } }, { batchNumber: 1 }, opts)
    .lean()
    .exec();

  let maxSeq = 0;
  if (Array.isArray(batches) && batches.length > 0) {
    for (const b of batches) {
      if (b?.batchNumber) {
        const match = b.batchNumber.match(prefixRegex);
        if (match && match[1]) {
          const num = parseInt(match[1], 10);
          if (!isNaN(num) && num > maxSeq) {
            maxSeq = num;
          }
        }
      }
    }
  }

  let nextSeq = maxSeq + 1;
  let candidate = `${prefix}${nextSeq}`;

  while (await ProductBatch.exists({ userId, batchNumber: candidate }).session(session)) {
    nextSeq += 1;
    candidate = `${prefix}${nextSeq}`;
  }

  return candidate;
}

/**
 * Private helper: Resolves the supplier for a product/batch from PurchaseItem history
 */
async function resolveSupplierFromBatch({ batchId = null, batchNumber = '', productId = null, userId, session = null } = {}) {
  requireUserId(userId);
  const opts = session ? { session } : {};
  let resolvedSupplier = null;

  if (batchId) {
    const filter = { batchId, userId };
    const pItem = await PurchaseItem.findOne(filter, null, opts)
      .populate({ path: 'purchaseId', match: { userId }, populate: { path: 'supplierId', select: 'name companyName mobile', match: { userId } } })
      .lean();
    if (pItem?.purchaseId?.supplierId) {
      resolvedSupplier = pItem.purchaseId.supplierId;
    }
  }

  if (!resolvedSupplier && batchNumber && productId) {
    const filter = { batchNumber, productId, userId };
    const pItem = await PurchaseItem.findOne(filter, null, opts)
      .populate({ path: 'purchaseId', match: { userId }, populate: { path: 'supplierId', select: 'name companyName mobile', match: { userId } } })
      .lean();
    if (pItem?.purchaseId?.supplierId) {
      resolvedSupplier = pItem.purchaseId.supplierId;
    }
  }

  if (!resolvedSupplier && productId) {
    const filter = { productId, userId };
    const pItem = await PurchaseItem.findOne(filter, null, opts)
      .sort({ createdAt: -1 })
      .populate({ path: 'purchaseId', match: { userId }, populate: { path: 'supplierId', select: 'name companyName mobile', match: { userId } } })
      .lean();
    if (pItem?.purchaseId?.supplierId) {
      resolvedSupplier = pItem.purchaseId.supplierId;
    }
  }

  return resolvedSupplier;
}

export const productService = {
  async getTopSellingProducts(query = {}, userId) {
    if (!userId) throw new Error('userId is required');

    const userObjId = new mongoose.Types.ObjectId(userId);

    // 1. Aggregate SalesInvoice items to calculate total quantity sold per product
    const salesAggregation = await SalesInvoice.aggregate([
      { $match: { userId: userObjId } },
      { $unwind: '$items' },
      {
        $group: {
          _id: '$items.productId',
          totalSoldQty: { $sum: { $toDouble: { $ifNull: ['$items.quantity', 0] } } },
        },
      },
      { $sort: { totalSoldQty: -1 } },
    ]);

    const salesMap = new Map();
    salesAggregation.forEach((item) => {
      if (item._id) salesMap.set(item._id.toString(), item.totalSoldQty);
    });

    // 2. Fetch active products (with optional search filter)
    const filter = { userId, isActive: true };
    if (query.inStock === 'true' || query.inStockOnly === 'true') {
      filter.totalStock = { $gt: 0 };
    }

    if (query.search) {
      const searchRegex = createSafeSearchRegex(query.search, 'i', 100, 'Search query');
      if (searchRegex) {
        filter.$or = [
          { name: searchRegex },
          { code: searchRegex },
          { barcode: searchRegex },
        ];
      }
    }

    const productsDocs = await productRepository.findAllPopulated(filter, { sort: { name: 1 } });

    // Fetch associated product batches for bulk active FIFO batch attachment
    const productIds = productsDocs.map((p) => p._id);
    const allBatches = await ProductBatch.find({
      userId,
      productId: { $in: productIds },
      isDeleted: { $ne: true },
      isActive: true,
    }).lean().exec();
    await attachFifoDates(allBatches, userId);

    const batchMap = {};
    allBatches.forEach((b) => {
      const pid = b.productId.toString();
      if (!batchMap[pid]) batchMap[pid] = [];
      batchMap[pid].push(b);
    });

    // Attach totalSoldQty, active batches, and effective FIFO selling price to each product
    const productsWithSales = productsDocs.map((pDoc) => {
      const pObj = pDoc.toObject ? pDoc.toObject() : { ...pDoc };
      const pIdStr = pObj._id.toString();
      const pBatches = (batchMap[pIdStr] || []).sort((a, b) => batchPurchaseTime(a) - batchPurchaseTime(b) || compareBatchesFefo(a, b));
      const activeBatches = pBatches.filter((b) => (b.currentStock > 0 || b.quantityRemaining > 0) && b.isActive !== false && b.isDeleted !== true);
      const [saleBatch = null, upcomingBatch = null] = inSellingOrder(activeBatches);

      const rawSellingPrice = saleBatch?.sellingPrice > 0
        ? saleBatch.sellingPrice
        : (pObj.defaultSellingPrice ?? pObj.sellingPrice ?? 0);
      const effectiveSellingPrice = roundPaise(rawSellingPrice);
      const effectiveGstRate = resolveEffectiveGstRate(saleBatch, pObj);
      const effectiveDiscObj = resolveEffectiveDiscount(saleBatch, pObj);

      pObj.totalSoldQty = salesMap.get(pIdStr) || 0;
      pObj.batches = activeBatches.length > 0 ? activeBatches : pBatches;
      pObj.activeBatches = activeBatches;
      pObj.currentActiveBatch = saleBatch;
      pObj.upcomingBatch = upcomingBatch;
      pObj.gstRate = pObj.gstRate !== undefined && pObj.gstRate !== null ? Number(pObj.gstRate) : 0;
      pObj.discount = pObj.discount !== undefined && pObj.discount !== null ? Number(pObj.discount) : 0;
      pObj.discountType = pObj.discountType || 'Percentage';
      pObj.effectiveGstRate = effectiveGstRate;
      pObj.effectiveDiscount = effectiveDiscObj.discount;
      pObj.effectiveDiscountType = effectiveDiscObj.discountType;
      pObj.defaultSellingPrice = Number(pDoc.defaultSellingPrice ?? pDoc.sellingPrice ?? 0);
      pObj.sellingPrice = Number(pDoc.defaultSellingPrice ?? pDoc.sellingPrice ?? 0);
      pObj.currentSellingPrice = effectiveSellingPrice;
      pObj.effectiveSellingPrice = effectiveSellingPrice;

      return pObj;
    });

    // Sort: Primary by totalSoldQty DESC, Secondary by totalStock DESC, Tertiary by name ASC
    productsWithSales.sort((a, b) => {
      if (b.totalSoldQty !== a.totalSoldQty) {
        return b.totalSoldQty - a.totalSoldQty;
      }
      if ((b.totalStock || 0) !== (a.totalStock || 0)) {
        return (b.totalStock || 0) - (a.totalStock || 0);
      }
      return (a.name || '').localeCompare(b.name || '');
    });

    return {
      products: productsWithSales,
      total: productsWithSales.length,
    };
  },

  async seedDefaultProducts() {
    return;
  },

  async getAllProducts(query = {}, userId) {
    if (!userId) throw new Error('userId is required');

    const userObjId = new mongoose.Types.ObjectId(userId);
    const filter = { userId };
    if (query.search) {
      const searchRegex = createSafeSearchRegex(query.search, 'i', 100, 'Search query');
      if (searchRegex) {
        // Parallelize lookups for matching Brands, Categories, and Batches
        const [matchingBrands, matchingCategories, matchingBatches] = await Promise.all([
          Brand.find({ userId, name: searchRegex }).lean().exec(),
          categoryRepository.findAll({ userId, name: searchRegex }),
          ProductBatch.find({ userId, batchNumber: searchRegex, isActive: true }).lean().exec(),
        ]);

        const brandIds = matchingBrands.map((b) => b._id);
        const categoryIds = matchingCategories.map((c) => c._id);
        const batchProductIds = matchingBatches.map((b) => b.productId);

        filter.$or = [
          { name: searchRegex },
          { code: searchRegex },
          { barcode: searchRegex },
        ];

        if (brandIds.length > 0) filter.$or.push({ brandId: { $in: brandIds } });
        if (categoryIds.length > 0) filter.$or.push({ categoryId: { $in: categoryIds } });
        if (batchProductIds.length > 0) filter.$or.push({ _id: { $in: batchProductIds } });
      }
    }

    const brandId = query.brandId || query.companyId;
    if (brandId) {
      filter.brandId = brandId;
    } else if (query.brand && query.brand !== 'ALL' && query.brand !== 'All Brands') {
      const brandRegex = createSafeExactRegex(query.brand, 'i', 100, 'Brand filter');
      if (brandRegex) {
        const matchingBrands = await Brand.find({ userId, name: brandRegex }).lean().exec();
        const bIds = matchingBrands.map((b) => b._id);
        if (bIds.length > 0) filter.brandId = { $in: bIds };
      }
    }

    if (query.categoryId) {
      filter.categoryId = query.categoryId;
    } else if (query.category && query.category !== 'ALL' && query.category !== 'All Categories' && query.category !== 'All Products') {
      const catRegex = createSafeExactRegex(query.category, 'i', 100, 'Category filter');
      if (catRegex) {
        const matchingCats = await Category.find({ userId, name: catRegex }).lean().exec();
        const catIds = matchingCats.map((c) => c._id);
        if (catIds.length > 0) {
          filter.categoryId = { $in: catIds };
        } else {
          filter.category = catRegex;
        }
      }
    }
    if (query.isActive !== undefined) {
      filter.isActive = query.isActive === 'true' || query.isActive === true;
    } else if (
      query.includeInactive === 'true' ||
      query.includeDeleted === 'true' ||
      query.forInventory === 'true' ||
      query.inventory === 'true'
    ) {
      // Do not restrict isActive: return all products (active and archived) for complete inventory/stock management
    } else {
      filter.isActive = true;
    }

    // Hide zero-stock products if inStock filter is passed
    if (query.inStock === 'true' || query.inStockOnly === 'true') {
      filter.totalStock = { $gt: 0 };
    }

    const sort = { name: 1 };
    const page = parseInt(query.page, 10) || 1;
    const limit = parseInt(query.limit, 10) || 0;
    const skip = limit > 0 ? (page - 1) * limit : 0;
    const repoOptions = limit > 0 ? { sort, skip, limit } : { sort };

    const [productsDocs, total] = await Promise.all([
      productRepository.findAllPopulated(filter, repoOptions),
      productRepository.count(filter),
    ]);

    if (!productsDocs || productsDocs.length === 0) {
      return { products: [], total: total || 0 };
    }

    // FETCH ASSOCIATED PRODUCT BATCHES & INWARD/OUTWARD METRICS FOR TARGET PRODUCT IDS IN PARALLEL
    const productIds = productsDocs.map((p) => p._id);
    const productObjIds = productIds.map((id) => (id instanceof mongoose.Types.ObjectId ? id : new mongoose.Types.ObjectId(id)));

    const [allBatches, purchaseAgg, salesAgg, adjustmentAgg] = await Promise.all([
      ProductBatch.find({
        userId,
        productId: { $in: productIds },
        isDeleted: { $ne: true },
        isActive: true,
      }).lean().exec(),
      PurchaseItem.aggregate([
        { $match: { userId: userObjId, productId: { $in: productObjIds }, isDeleted: { $ne: true } } },
        {
          $lookup: {
            from: 'purchases',
            localField: 'purchaseId',
            foreignField: '_id',
            as: 'purchaseDoc',
          },
        },
        keepSameTenant('purchaseDoc', userObjId),
        {
          $unwind: { path: '$purchaseDoc', preserveNullAndEmptyArrays: true },
        },
        {
          $match: {
            $or: [
              { purchaseDoc: { $exists: false } },
              { 'purchaseDoc.isDeleted': { $ne: true } },
            ],
          },
        },
        {
          $group: {
            _id: '$productId',
            totalPurchasedQty: { $sum: { $toDouble: { $ifNull: ['$quantity', 0] } } },
            lastPurchaseDate: { $max: { $ifNull: ['$purchaseDoc.purchaseDate', '$createdAt'] } },
          },
        },
      ]),
      SalesInvoice.aggregate([
        {
          $match: {
            userId: userObjId,
            status: { $ne: 'Cancelled' },
            isDeleted: { $ne: true },
            'items.productId': { $in: productObjIds },
          },
        },
        { $unwind: '$items' },
        { $match: { 'items.productId': { $in: productObjIds } } },
        {
          $group: {
            _id: '$items.productId',
            totalSoldQty: { $sum: { $toDouble: { $ifNull: ['$items.quantity', 0] } } },
            totalSalesReturnedQty: { $sum: { $toDouble: { $ifNull: ['$items.returnedQuantity', 0] } } },
            lastSaleDate: { $max: { $ifNull: ['$date', '$createdAt'] } },
          },
        },
      ]),
      StockLedger.aggregate([
        {
          $match: {
            userId: userObjId,
            productId: { $in: productObjIds },
            isDeleted: { $ne: true },
            transactionType: { $in: ['DAMAGE', 'PURCHASE_RETURN', 'RETURN'] },
          },
        },
        {
          $group: {
            _id: { productId: '$productId', type: '$transactionType' },
            totalQty: { $sum: { $abs: { $toDouble: { $ifNull: ['$quantity', 0] } } } },
          },
        },
      ]),
    ]);

    await attachFifoDates(allBatches, userId);
    const batchMap = {};
    allBatches.forEach((b) => {
      const pid = b.productId.toString();
      if (!batchMap[pid]) batchMap[pid] = [];
      batchMap[pid].push(b);
    });

    const purchaseMap = new Map();
    purchaseAgg.forEach((item) => {
      if (item._id) {
        purchaseMap.set(item._id.toString(), {
          totalPurchasedQty: item.totalPurchasedQty || 0,
          lastPurchaseDate: item.lastPurchaseDate || null,
        });
      }
    });

    const salesMap = new Map();
    salesAgg.forEach((item) => {
      if (item._id) {
        salesMap.set(item._id.toString(), {
          totalSoldQty: item.totalSoldQty || 0,
          totalSalesReturnedQty: item.totalSalesReturnedQty || 0,
          lastSaleDate: item.lastSaleDate || null,
        });
      }
    });

    const damageMap = new Map();
    const returnMap = new Map();
    adjustmentAgg.forEach((item) => {
      if (item._id?.productId) {
        const pid = item._id.productId.toString();
        const type = (item._id.type || '').toUpperCase();
        if (type === 'DAMAGE') {
          damageMap.set(pid, (damageMap.get(pid) || 0) + (item.totalQty || 0));
        } else if (type === 'PURCHASE_RETURN' || type === 'RETURN') {
          returnMap.set(pid, (returnMap.get(pid) || 0) + (item.totalQty || 0));
        }
      }
    });

    // ATTACH BATCHES, INWARD/OUTWARD METRICS, EFFECTIVE SELLING PRICE, AND LAST DATES TO EACH PRODUCT DOCUMENT
    const products = productsDocs.map((pDoc) => {
      const pObj = pDoc.toObject ? pDoc.toObject() : { ...pDoc };
      const pIdStr = pObj._id.toString();
      const pBatches = (batchMap[pIdStr] || []).sort((a, b) => batchPurchaseTime(a) - batchPurchaseTime(b) || compareBatchesFefo(a, b));

      const activeBatches = pBatches.filter((b) => (b.currentStock > 0 || b.quantityRemaining > 0) && b.isActive !== false && b.isDeleted !== true);
      const [saleBatch = null, upcomingBatch = null] = inSellingOrder(activeBatches);
      const rawSellingPrice = saleBatch?.sellingPrice > 0
        ? saleBatch.sellingPrice
        : (pObj.defaultSellingPrice ?? pObj.sellingPrice ?? 0);
      const effectiveSellingPrice = roundPaise(rawSellingPrice);

      const primaryBatchNumber = saleBatch?.batchNumber || pBatches[0]?.batchNumber || undefined;

      const purData = purchaseMap.get(pIdStr) || {};
      const saleData = salesMap.get(pIdStr) || {};

      const openingBatches = pBatches.filter((b) => b.isOpeningStock === true);
      const totalOpeningStockQty = openingBatches.reduce((sum, b) => sum + Number(b.initialQuantity || b.currentStock || 0), 0);
      const totalPurchasedQty = purData.totalPurchasedQty || 0;
      const totalInward = totalOpeningStockQty + totalPurchasedQty;

      const totalSoldQty = saleData.totalSoldQty || 0;
      // Goods customers brought back (credit notes) came back into stock, so they are not outward
      const totalSalesReturnedQty = saleData.totalSalesReturnedQty || 0;
      const totalDamagedQty = damageMap.get(pIdStr) || 0;
      const totalReturnedQty = returnMap.get(pIdStr) || 0;
      const totalOutward = Math.max(0, totalSoldQty - totalSalesReturnedQty) + totalDamagedQty + totalReturnedQty;

      // The product's stock figure is the one every sale, purchase and return keeps up to date, and the one
      // billing checks. Recomputing it from history drifted (deleted purchases, restored bills, used-up opening stock).
      const calculatedCurrentStock = Math.max(0, Number(pObj.totalStock) || 0);
      const expiredStock = activeBatches.filter((b) => isBatchExpired(b)).reduce((sum, b) => sum + Number(b.currentStock || 0), 0);

      const calculatedStockValue = calculateBatchLayerStockValuation(
        activeBatches,
        pBatches,
        pObj,
        calculatedCurrentStock
      );

      const effectivePurchaseRate = activeBatches[0]?.purchaseRate || pBatches[0]?.purchaseRate || pObj.defaultPurchaseRate || pObj.purchasePrice || 0;
      const effectiveGstRate = resolveEffectiveGstRate(saleBatch, pObj);
      const effectiveDiscObj = resolveEffectiveDiscount(saleBatch, pObj);

      return {
        ...pObj,
        gstRate: pObj.gstRate !== undefined && pObj.gstRate !== null ? Number(pObj.gstRate) : 0,
        discount: pObj.discount !== undefined && pObj.discount !== null ? Number(pObj.discount) : 0,
        discountType: pObj.discountType || 'Percentage',
        effectiveGstRate,
        effectiveDiscount: effectiveDiscObj.discount,
        effectiveDiscountType: effectiveDiscObj.discountType,
        totalStock: calculatedCurrentStock,
        currentStock: calculatedCurrentStock,
        expiredStock,
        sellableStock: Math.max(0, calculatedCurrentStock - expiredStock),
        defaultPurchaseRate: pObj.defaultPurchaseRate > 0 ? pObj.defaultPurchaseRate : effectivePurchaseRate,
        purchaseRate: pObj.purchaseRate > 0 ? pObj.purchaseRate : effectivePurchaseRate,
        purchasePrice: pObj.purchasePrice > 0 ? pObj.purchasePrice : effectivePurchaseRate,
        defaultSellingPrice: Number(pObj.defaultSellingPrice ?? pObj.sellingPrice ?? 0),
        sellingPrice: Number(pObj.defaultSellingPrice ?? pObj.sellingPrice ?? 0),
        effectiveSellingPrice,
        currentSellingPrice: effectiveSellingPrice,
        stockValue: calculatedStockValue,
        totalStockValue: calculatedStockValue,
        batches: pBatches,
        activeBatches,
        currentActiveBatch: saleBatch,
        upcomingBatch,
        activeBatchCount: activeBatches.length,
        batchNumber: primaryBatchNumber,
        batchCode: primaryBatchNumber,
        totalOpeningStockQty,
        totalPurchasedQty,
        totalInward,
        totalSoldQty,
        totalSalesReturnedQty,
        totalDamagedQty,
        totalReturnedQty,
        totalOutward,
        lastPurchaseDate: purData.lastPurchaseDate || null,
        lastSaleDate: saleData.lastSaleDate || null,
      };
    });

    return { products, total };
  },

  /**
   * Lean inventory valuation snapshot for BI analytics (skips master population & full product DTO shaping).
   */
  async getProductsInventorySnapshot(userId) {
    if (!userId) throw new Error('userId is required');
    const productsDocs = await Product.find({ userId, isDeleted: { $ne: true } })
      .select('name totalStock currentStock minimumStockAlert lowStockAlert defaultPurchaseRate purchaseRate purchasePrice')
      .lean()
      .exec();

    if (!productsDocs || productsDocs.length === 0) {
      return { products: [], total: 0 };
    }

    const productIds = productsDocs.map((p) => p._id);
    const allBatches = await ProductBatch.find({
      userId,
      productId: { $in: productIds },
      isDeleted: { $ne: true },
      isActive: true,
    })
      .select('productId purchaseId currentStock quantityRemaining initialQuantity quantityPurchased purchaseRate expiryDate isOpeningStock isActive isDeleted createdAt')
      .lean()
      .exec();
    await attachFifoDates(allBatches, userId);

    const batchMap = new Map();
    for (const b of allBatches) {
      const pid = String(b.productId);
      if (!batchMap.has(pid)) batchMap.set(pid, []);
      batchMap.get(pid).push(b);
    }

    const products = productsDocs.map((pObj) => {
      const pid = String(pObj._id);
      const pBatches = (batchMap.get(pid) || []).sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
      const activeBatches = pBatches.filter((b) => (b.currentStock > 0 || b.quantityRemaining > 0) && b.isActive !== false && b.isDeleted !== true);
      const calculatedCurrentStock = Math.max(0, Number(pObj.totalStock) || 0);
      const expiredStock = activeBatches.filter((b) => isBatchExpired(b)).reduce((sum, b) => sum + Number(b.currentStock || 0), 0);
      const calculatedStockValue = calculateBatchLayerStockValuation(activeBatches, pBatches, pObj, calculatedCurrentStock);

      return {
        _id: pObj._id,
        name: pObj.name,
        totalStock: calculatedCurrentStock,
        currentStock: calculatedCurrentStock,
        expiredStock,
        sellableStock: Math.max(0, calculatedCurrentStock - expiredStock),
        minimumStockAlert: pObj.minimumStockAlert,
        lowStockAlert: pObj.lowStockAlert,
        defaultPurchaseRate: pObj.defaultPurchaseRate,
        stockValue: calculatedStockValue,
        totalStockValue: calculatedStockValue,
        batches: pBatches,
      };
    });

    return { products, total: products.length };
  },

  async getProductById(id, userId) {
    if (!userId) throw new Error('userId is required');
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError(`Invalid Product ID format: '${id}'`, HTTP_STATUS.BAD_REQUEST);
    }
    const userObjId = new mongoose.Types.ObjectId(userId);

    const productDoc = await Product.findOne({ _id: id, userId })
      .populate('brandId', 'name shortName logo')
      .populate('categoryId', 'name slug icon color')
      .populate('defaultUnitId', 'name shortName allowDecimals')
      .exec();

    if (!productDoc) {
      throw new AppError('Product not found', HTTP_STATUS.NOT_FOUND);
    }
    let rawBatches = await productRepository.findBatchesByProduct(id, userId);
    let validBatches = (await attachFifoDates(rawBatches
      .filter((b) => Boolean(b.batchNumber) && b.isDeleted !== true)
      .map((b) => (b.toObject ? b.toObject() : { ...b })), userId))
      .sort((a, b) => batchPurchaseTime(a) - batchPurchaseTime(b) || compareBatchesFefo(a, b));

    const productObj = productDoc.toObject ? productDoc.toObject() : { ...productDoc };

    // Fallback ONLY if product has stock but zero ProductBatch records exist in database
    if (validBatches.length === 0 && Number(productObj.totalStock || 0) > 0) {
      const defaultBatchNum = `BATCH-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-001`;
      const syntheticBatch = {
        _id: new mongoose.Types.ObjectId(),
        userId,
        productId: id,
        batchNumber: defaultBatchNum,
        purchaseRate: Number(productObj.defaultPurchaseRate || 0),
        sellingPrice: normalizeMoney(productObj.defaultSellingPrice || 0),
        initialQuantity: Number(productObj.totalStock || 0),
        currentStock: Number(productObj.totalStock || 0),
        isActive: true,
        status: 'ACTIVE',
      };
      validBatches.push(syntheticBatch);
    }

    const activeBatches = validBatches.filter((b) => (Number(b.currentStock) > 0 || (Number(b.initialQuantity) > 0 && b.currentStock === undefined)) && b.isActive !== false && b.isDeleted !== true);
    const [saleBatch = null, upcomingBatch = null] = inSellingOrder(activeBatches);
    const rawSellingPrice = saleBatch?.sellingPrice > 0
      ? saleBatch.sellingPrice
      : (productObj.defaultSellingPrice ?? productObj.sellingPrice ?? 0);
    const effectiveSellingPrice = roundPaise(rawSellingPrice);

    const annotatedBatches = validBatches.map((b) => {
      const bObj = b.toObject ? b.toObject() : { ...b };
      let status = 'DEPLETED';
      if ((bObj.currentStock > 0 || bObj.quantityRemaining > 0 || bObj.initialQuantity > 0) && bObj.isActive !== false) {
        if (saleBatch && bObj._id.toString() === saleBatch._id.toString()) {
          status = 'ACTIVE';
        } else {
          status = 'UPCOMING';
        }
      }
      return {
        ...bObj,
        status,
        quantityPurchased: bObj.initialQuantity ?? bObj.quantityPurchased ?? 0,
        quantityRemaining: bObj.currentStock ?? bObj.quantityRemaining ?? 0,
      };
    });

    const targetProdObjId = new mongoose.Types.ObjectId(id);
    const [purchaseAgg, salesAgg, adjustmentAgg] = await Promise.all([
      PurchaseItem.aggregate([
        { $match: { userId: userObjId, productId: targetProdObjId, isDeleted: { $ne: true } } },
        {
          $lookup: {
            from: 'purchases',
            localField: 'purchaseId',
            foreignField: '_id',
            as: 'purchaseDoc',
          },
        },
        keepSameTenant('purchaseDoc', userObjId),
        { $unwind: { path: '$purchaseDoc', preserveNullAndEmptyArrays: true } },
        {
          $match: {
            $or: [
              { purchaseDoc: { $exists: false } },
              { 'purchaseDoc.isDeleted': { $ne: true } },
            ],
          },
        },
        {
          $group: {
            _id: '$productId',
            totalPurchasedQty: { $sum: { $toDouble: { $ifNull: ['$quantity', 0] } } },
            lastPurchaseDate: { $max: { $ifNull: ['$purchaseDoc.purchaseDate', '$createdAt'] } },
          },
        },
      ]),
      SalesInvoice.aggregate([
        {
          $match: {
            userId: userObjId,
            status: { $ne: 'Cancelled' },
            isDeleted: { $ne: true },
            'items.productId': targetProdObjId,
          },
        },
        { $unwind: '$items' },
        { $match: { 'items.productId': targetProdObjId } },
        {
          $group: {
            _id: '$items.productId',
            totalSoldQty: { $sum: { $toDouble: { $ifNull: ['$items.quantity', 0] } } },
            totalSalesReturnedQty: { $sum: { $toDouble: { $ifNull: ['$items.returnedQuantity', 0] } } },
            lastSaleDate: { $max: { $ifNull: ['$date', '$createdAt'] } },
          },
        },
      ]),
      StockLedger.aggregate([
        {
          $match: {
            userId: userObjId,
            productId: targetProdObjId,
            isDeleted: { $ne: true },
            transactionType: { $in: ['DAMAGE', 'PURCHASE_RETURN', 'RETURN'] },
          },
        },
        {
          $group: {
            _id: '$transactionType',
            totalQty: { $sum: { $abs: { $toDouble: { $ifNull: ['$quantity', 0] } } } },
          },
        },
      ]),
    ]);

    const totalPurchasedQty = purchaseAgg[0]?.totalPurchasedQty || 0;
    const totalSoldQty = salesAgg[0]?.totalSoldQty || 0;
    const totalSalesReturnedQty = salesAgg[0]?.totalSalesReturnedQty || 0;
    let totalDamagedQty = 0;
    let totalReturnedQty = 0;
    adjustmentAgg.forEach((item) => {
      const type = (item._id || '').toUpperCase();
      if (type === 'DAMAGE') totalDamagedQty += item.totalQty || 0;
      else if (type === 'PURCHASE_RETURN' || type === 'RETURN') totalReturnedQty += item.totalQty || 0;
    });

    const openingBatches = annotatedBatches.filter((b) => b.isOpeningStock === true);
    const totalOpeningStockQty = openingBatches.reduce((sum, b) => sum + Number(b.initialQuantity || b.currentStock || 0), 0);
    const totalInward = totalOpeningStockQty + totalPurchasedQty;
    const totalOutward = Math.max(0, totalSoldQty - totalSalesReturnedQty) + totalDamagedQty + totalReturnedQty;
    const calculatedCurrentStock = Math.max(0, totalInward - totalOutward);

    const calculatedStockValue = calculateBatchLayerStockValuation(
      activeBatches,
      validBatches,
      productObj,
      calculatedCurrentStock
    );

    const primaryBatchNumber = saleBatch?.batchNumber || annotatedBatches[0]?.batchNumber || undefined;
    const effectivePurchaseRate = activeBatches[0]?.purchaseRate || validBatches[0]?.purchaseRate || productObj.defaultPurchaseRate || productObj.purchasePrice || 0;
    const effectiveGstRate = resolveEffectiveGstRate(saleBatch, productObj);
    const effectiveDiscObj = resolveEffectiveDiscount(saleBatch, productObj);

    return {
      product: {
        ...productObj,
        gstRate: productObj.gstRate !== undefined && productObj.gstRate !== null ? Number(productObj.gstRate) : 0,
        discount: productObj.discount !== undefined && productObj.discount !== null ? Number(productObj.discount) : 0,
        discountType: productObj.discountType || 'Percentage',
        effectiveGstRate,
        effectiveDiscount: effectiveDiscObj.discount,
        effectiveDiscountType: effectiveDiscObj.discountType,
        totalStock: calculatedCurrentStock,
        currentStock: calculatedCurrentStock,
        defaultPurchaseRate: productObj.defaultPurchaseRate > 0 ? productObj.defaultPurchaseRate : effectivePurchaseRate,
        purchaseRate: productObj.purchaseRate > 0 ? productObj.purchaseRate : effectivePurchaseRate,
        purchasePrice: productObj.purchasePrice > 0 ? productObj.purchasePrice : effectivePurchaseRate,
        defaultSellingPrice: Number(productObj.defaultSellingPrice ?? productObj.sellingPrice ?? 0),
        sellingPrice: Number(productObj.defaultSellingPrice ?? productObj.sellingPrice ?? 0),
        effectiveSellingPrice,
        currentSellingPrice: effectiveSellingPrice,
        currentActiveBatch: saleBatch,
        upcomingBatch: upcomingBatch,
        activeBatchCount: activeBatches.length,
        stockValue: calculatedStockValue,
        totalStockValue: calculatedStockValue,
        totalOpeningStockQty,
        totalPurchasedQty,
        totalInward,
        totalSoldQty,
        totalSalesReturnedQty,
        totalDamagedQty,
        totalReturnedQty,
        totalOutward,
        lastPurchaseDate: purchaseAgg[0]?.lastPurchaseDate || null,
        lastSaleDate: salesAgg[0]?.lastSaleDate || null,
        batches: annotatedBatches,
        batchNumber: primaryBatchNumber,
        batchCode: primaryBatchNumber,
      },
      batches: annotatedBatches,
    };
  },

  /**
   * Record Damaged Stock Write-off: atomically deduct product and batch stock, create StockLedger entry.
   */
  async recordDamagedStock(data, userId) {
    requireUserId(userId);

    const {
      productId,
      quantity,
      reason = 'Bag torn during unloading',
      notes = '',
      batchId = null,
      date,
      createdBy = 'Godown Staff',
    } = data;

    const damageQtyNum = Number(quantity);
    if (!productId) {
      throw new AppError('Product ID is required', HTTP_STATUS.BAD_REQUEST);
    }
    if (!damageQtyNum || damageQtyNum <= 0) {
      throw new AppError('Damaged quantity must be greater than 0', HTTP_STATUS.BAD_REQUEST);
    }

    const product = await Product.findOne({ _id: productId, userId });
    if (!product) {
      throw new AppError('Product not found or access denied', HTTP_STATUS.NOT_FOUND);
    }

    const currentStock = Number(product.totalStock || 0);
    if (damageQtyNum > currentStock) {
      throw new AppError(
        `Damaged quantity (${damageQtyNum}) cannot exceed available stock (${currentStock})`,
        HTTP_STATUS.BAD_REQUEST
      );
    }

    // Stock is reduced by the damaged quantity inside one transaction; a guard refuses it if stock ran
    // out in the meantime, and a write-off saved at the same moment makes MongoDB repeat this one.
    const executeSave = async (session = null) => {
      const updatedProduct = await Product.findOneAndUpdate(
        { _id: productId, userId, totalStock: { $gte: damageQtyNum } },
        { $inc: { totalStock: -damageQtyNum } },
        session ? { session, returnDocument: 'after' } : { returnDocument: 'after' }
      );
      if (!updatedProduct) {
        throw new AppError('Damaged quantity cannot exceed available stock', HTTP_STATUS.BAD_REQUEST);
      }
      const newStock = updatedProduct.totalStock;
      const previousStock = newStock + damageQtyNum;

      // 2. Deduct from Batches (Prioritize selected batchId, then FIFO)
      let remainingToDeduct = damageQtyNum;
      let effectivePurchasePrice = Number(product.defaultPurchaseRate || product.purchasePrice || 0);
      let deductedBatchId = null;
      let deductedBatchNumber = '';

      // Expired batches are written off first, then the batch that expires next
      const activeBatches = (await attachFifoDates(await ProductBatch.find({
        userId,
        productId,
        isDeleted: { $ne: true },
        currentStock: { $gt: 0 },
      }, null, session ? { session } : {}), userId, session)).sort((a, b) => (isBatchExpired(b) - isBatchExpired(a)) || compareBatchesFefo(a, b));

      if (batchId) {
        const targetIdx = activeBatches.findIndex((b) => b._id.toString() === batchId.toString());
        if (targetIdx > -1) {
          const [target] = activeBatches.splice(targetIdx, 1);
          activeBatches.unshift(target);
        }
      }

      for (const b of activeBatches) {
        if (remainingToDeduct <= 0) break;
        const deductQty = Math.min(b.currentStock, remainingToDeduct);
        const updatedBatch = await ProductBatch.findOneAndUpdate(
          { _id: b._id, userId, currentStock: { $gte: deductQty } },
          { $inc: { currentStock: -deductQty } },
          session ? { session, returnDocument: 'after' } : { returnDocument: 'after' }
        );
        if (!updatedBatch) {
          throw new AppError('Batch stock changed while writing off. Please try again.', HTTP_STATUS.CONFLICT);
        }
        if (updatedBatch.currentStock <= 0) {
          await ProductBatch.updateOne({ _id: b._id, userId }, { $set: { isActive: false } }, session ? { session } : {});
        }
        remainingToDeduct -= deductQty;
        if (!deductedBatchId) {
          deductedBatchId = b._id;
          deductedBatchNumber = b.batchNumber;
        }
        if (b.purchaseRate > 0 && effectivePurchasePrice === 0) {
          effectivePurchasePrice = Number(b.purchaseRate);
        }
      }

      const damageValue = damageQtyNum * effectivePurchasePrice;

      // Resolve supplier from batch or purchase history for audit traceability
      const supplierDoc = await resolveSupplierFromBatch({
        batchId: deductedBatchId,
        batchNumber: deductedBatchNumber,
        productId,
        userId,
        session,
      });
      const resolvedSupplierId = supplierDoc?._id || supplierDoc || null;

      // 3. Create StockLedger entry with transactionType: 'DAMAGE'
      await StockLedger.create(
        [
          {
            userId,
            transactionType: 'DAMAGE',
            productId,
            supplierId: resolvedSupplierId || null,
            batchId: deductedBatchId || null,
            batchNumber: deductedBatchNumber || '',
            quantity: -damageQtyNum,
            purchaseRate: effectivePurchasePrice,
            previousStock,
            currentStock: newStock,
            reason: reason || 'Defective / Damaged stock write-off',
            notes: notes || '',
            referenceNumber: `DAM-${Date.now().toString().slice(-6)}`,
            createdBy,
            timestamp: date ? new Date(date) : new Date(),
            isDeleted: false,
          },
        ],
        session ? { session } : {}
      );

      return {
        product: updatedProduct,
        previousStock,
        currentStock: newStock,
        damagedQuantity: damageQtyNum,
        purchaseRate: effectivePurchasePrice,
        damageValue,
        reason,
        notes,
      };
    };

    return await withRetriedTransaction(executeSave);
  },

  async reconcileProductBatches(productId, userId) {
    requireUserId(userId);
    if (!productId || !mongoose.Types.ObjectId.isValid(productId)) return null;

    const product = await Product.findOne({ _id: productId, userId }).exec();
    if (!product) return null;

    const batches = await ProductBatch.find({ productId, userId }).sort({ createdAt: 1 }).exec();

    if (!batches || batches.length === 0) return null;

    const prodObjId = new mongoose.Types.ObjectId(productId);
    const matchFilter = { userId: new mongoose.Types.ObjectId(userId), isDeleted: { $ne: true }, 'items.productId': prodObjId };

    const soldAgg = await SalesInvoice.aggregate([
      { $match: matchFilter },
      { $unwind: '$items' },
      { $match: { 'items.productId': prodObjId } },
      { $group: { _id: null, totalSold: { $sum: { $toDouble: '$items.quantity' } } } },
    ]);

    const totalSoldQty = soldAgg[0]?.totalSold || 0;

    let remainingSoldToAllocate = totalSoldQty;
    let totalStockAcc = 0;

    for (const batch of batches) {
      const rawInit = Number(batch.initialQuantity);
      const rawCurrent = Number(batch.currentStock);
      const initQty = (rawInit > 0) ? rawInit : (rawCurrent > 0 ? rawCurrent : 0);

      if ((!rawInit || rawInit === 0) && initQty > 0) {
        batch.initialQuantity = initQty;
      }

      const consumedQty = Math.min(initQty, remainingSoldToAllocate);
      const newStock = Math.max(0, initQty - consumedQty);

      batch.currentStock = newStock;
      batch.isActive = newStock > 0 || initQty === 0;
      await batch.save();

      totalStockAcc += newStock;
      remainingSoldToAllocate -= Math.min(initQty, remainingSoldToAllocate);
    }

    if (totalSoldQty > 0 && product.totalStock !== totalStockAcc) {
      product.totalStock = totalStockAcc;
      await product.save();
    }

    return { totalStock: totalStockAcc, totalSold: totalSoldQty, batches };
  },

  async updateBatch(batchId, data, userId) {
    if (!userId) throw new Error('userId is required');
    if (!mongoose.Types.ObjectId.isValid(batchId)) {
      throw new AppError(`Invalid Batch ID format: '${batchId}'`, HTTP_STATUS.BAD_REQUEST);
    }
    const batch = await ProductBatch.findOne({ _id: batchId, userId, isDeleted: { $ne: true } }).exec();
    if (!batch) {
      throw new AppError('Batch record not found or access denied', HTTP_STATUS.NOT_FOUND);
    }

    if (data.sellingPrice !== undefined) {
      const sPrice = Number(data.sellingPrice);
      if (isNaN(sPrice) || sPrice <= 0) {
        throw new AppError('Selling price must be greater than 0', HTTP_STATUS.BAD_REQUEST);
      }
      batch.sellingPrice = roundPaise(sPrice);
    }

    if (data.purchaseRate !== undefined) {
      const pRate = Number(data.purchaseRate);
      if (isNaN(pRate) || pRate <= 0) {
        throw new AppError('Purchase price must be greater than 0', HTTP_STATUS.BAD_REQUEST);
      }
      batch.purchaseRate = roundPaise(pRate);
    }

    if (data.mrp !== undefined) {
      const mrpVal = Number(data.mrp);
      if (!isNaN(mrpVal) && mrpVal >= 0) {
        batch.mrp = roundPaise(mrpVal);
      }
    }

    if (data.discount !== undefined) {
      if (data.discount === null || data.discount === '') {
        batch.discount = null;
        batch.discountType = null;
        batch.isExplicitDiscountZero = false;
      } else if (isConfigured(data.discount)) {
        batch.discount = Number(data.discount);
        if (batch.discount === 0) {
          batch.isExplicitDiscountZero = data.isExplicitDiscountZero !== undefined ? Boolean(data.isExplicitDiscountZero) : true;
        } else {
          batch.isExplicitDiscountZero = false;
        }
      }
    } else if (data.isExplicitDiscountZero !== undefined) {
      batch.isExplicitDiscountZero = Boolean(data.isExplicitDiscountZero);
    }

    if (data.discountType !== undefined) {
      batch.discountType = data.discountType || null;
    }

    if (data.gstRate !== undefined) {
      if (data.gstRate === null || data.gstRate === '') {
        batch.gstRate = null;
        batch.isExplicitGstZero = false;
      } else if (isConfigured(data.gstRate)) {
        batch.gstRate = Number(data.gstRate);
        if (batch.gstRate === 0) {
          batch.isExplicitGstZero = data.isExplicitGstZero !== undefined ? Boolean(data.isExplicitGstZero) : true;
        } else {
          batch.isExplicitGstZero = false;
        }
      }
    } else if (data.isExplicitGstZero !== undefined) {
      batch.isExplicitGstZero = Boolean(data.isExplicitGstZero);
    }

    await batch.save();
    logger.info(`⭐ Updated ProductBatch '${batch.batchNumber}' (ID: ${batch._id}) -> Selling Price: ₹${batch.sellingPrice}, Purchase Rate: ₹${batch.purchaseRate}, MRP: ₹${batch.mrp}, Discount: ₹${batch.discount}, GST: ${batch.gstRate}%`);

    return await this.getProductById(batch.productId, userId);
  },

  async createProduct(data, userId) {
    if (!userId) throw new Error('userId is required');
    if (!data || typeof data !== 'object') {
      throw new AppError('Invalid request payload', HTTP_STATUS.BAD_REQUEST);
    }

    if (!data.name || typeof data.name !== 'string' || !data.name.trim()) {
      throw new AppError('Product name is required', HTTP_STATUS.BAD_REQUEST);
    }

    const productName = data.name.trim();
    const rawBatchInput = (data.batchCode || data.batchNumber || '').toString().trim();
    const incomingBatchCode = (rawBatchInput.toUpperCase().startsWith('BATCH-') || rawBatchInput.toUpperCase().startsWith('AUTO'))
      ? ''
      : rawBatchInput;

    const brandId = data.brandId || data.companyId;
    if (!brandId) {
      throw new AppError('Brand is required', HTTP_STATUS.BAD_REQUEST);
    }
    if (!mongoose.Types.ObjectId.isValid(brandId)) {
      throw new AppError(`Invalid Brand ID format: '${brandId}'`, HTTP_STATUS.BAD_REQUEST);
    }
    const brandDoc = await Brand.findOne({ _id: brandId, userId });
    if (!brandDoc) {
      throw new AppError('Selected Brand not found or access denied', HTTP_STATUS.BAD_REQUEST);
    }

    if (!data.categoryId) {
      throw new AppError('Category is required', HTTP_STATUS.BAD_REQUEST);
    }
    if (!mongoose.Types.ObjectId.isValid(data.categoryId)) {
      throw new AppError(`Invalid Category ID format: '${data.categoryId}'`, HTTP_STATUS.BAD_REQUEST);
    }
    const categoryDoc = await Category.findOne({ _id: data.categoryId, userId });
    if (!categoryDoc) {
      throw new AppError('Selected Category not found or access denied', HTTP_STATUS.BAD_REQUEST);
    }

    const defaultUnitId = data.defaultUnitId || data.unitId;
    if (!defaultUnitId) {
      throw new AppError('Default Unit is required', HTTP_STATUS.BAD_REQUEST);
    }
    if (!mongoose.Types.ObjectId.isValid(defaultUnitId)) {
      throw new AppError(`Invalid Unit ID format: '${defaultUnitId}'`, HTTP_STATUS.BAD_REQUEST);
    }
    const unitDoc = await Unit.findOne({ _id: defaultUnitId, userId });
    if (!unitDoc) {
      throw new AppError('Selected Unit not found or access denied', HTTP_STATUS.BAD_REQUEST);
    }

    const matchingProducts = await productRepository.findAll({
      userId,
      name: new RegExp(`^${escapeRegex(productName)}$`, 'i'),
      isActive: true,
    });

    let isDuplicate = false;
    const minimumStockAlert = parseMinimumStockAlert(data);
    await assertProductCodeFree(data.code, userId);

    if (matchingProducts && matchingProducts.length > 0) {
      const matchingProductIds = matchingProducts.map((p) => p._id);

      if (incomingBatchCode) {
        const existingBatch = await ProductBatch.findOne({
          userId,
          productId: { $in: matchingProductIds },
          batchNumber: new RegExp(`^${escapeRegex(incomingBatchCode)}$`, 'i'),
          isActive: true,
        }).lean();

        if (existingBatch) {
          isDuplicate = true;
        }
      } else {
        const allMatchingBatches = await ProductBatch.find({
          userId,
          productId: { $in: matchingProductIds },
          isActive: true,
        }).lean();

        const prodBatchMap = new Map();
        allMatchingBatches.forEach((b) => {
          const pKey = b.productId?.toString();
          if (pKey) {
            if (!prodBatchMap.has(pKey)) prodBatchMap.set(pKey, []);
            prodBatchMap.get(pKey).push(b);
          }
        });

        for (const p of matchingProducts) {
          const pBatches = prodBatchMap.get(p._id.toString()) || [];
          const hasNonEmptyBatch = pBatches.some((b) => b.batchNumber && b.batchNumber.toString().trim().length > 0);
          if (!hasNonEmptyBatch || pBatches.length === 0) {
            isDuplicate = true;
            break;
          }
        }
      }
    }

    if (isDuplicate) {
      throw new AppError(
        incomingBatchCode
          ? `A product named "${productName}" with batch number "${incomingBatchCode}" already exists.`
          : `A product named "${productName}" already exists.`,
        HTTP_STATUS.CONFLICT
      );
    }

    const payload = {
      userId,
      name: productName,
      code: (data.code && typeof data.code === 'string') ? data.code.trim() : undefined,
      barcode: (data.barcode && typeof data.barcode === 'string') ? data.barcode.trim() : undefined,
      image: (data.image && typeof data.image === 'string' && data.image.trim()) ? data.image.trim() : '',
      brandId,
      categoryId: data.categoryId,
      defaultUnitId,
      hsnCode: (data.hsnCode && typeof data.hsnCode === 'string') ? data.hsnCode.trim() : undefined,
      gstRate: (data.gstRate !== undefined && data.gstRate !== null && data.gstRate !== '') ? Number(data.gstRate) : 0,
      discount: (data.discount !== undefined && data.discount !== null && data.discount !== '') ? Number(data.discount) : 0,
      discountType: data.discountType || 'Percentage',
      minimumStockAlert,
      defaultPurchaseRate: Number(data.defaultPurchaseRate) || 0,
      defaultMrp: Number(data.defaultMrp) || 0,
      defaultSellingPrice: Number(data.defaultSellingPrice) || 0,
      totalStock: Number(data.totalStock) || 0,
    };

    const newProduct = await productRepository.create(payload);

    if (newProduct && newProduct.image && typeof newProduct.image === 'string' && !newProduct.image.startsWith('/assets/')) {
      cloudinaryProductImageService.enrichImageLibraryRecord({
        imageUrl: newProduct.image,
        searchableName: newProduct.name,
        brand: brandDoc?.name || '',
        category: categoryDoc?.name || '',
        unit: unitDoc?.name || '',
      }).catch(() => {});
    }

    if (incomingBatchCode) {
      const batchData = {
        userId,
        productId: newProduct._id,
        batchNumber: incomingBatchCode,
        purchaseRate: Number(data.defaultPurchaseRate) || 0,
        mrp: Number(data.defaultMrp) || 0,
        sellingPrice: Number(data.defaultSellingPrice) || 0,
        expiryDate: data.expiryDate ? new Date(data.expiryDate) : undefined,
        quantity: Number(data.totalStock) || 0,
      };
      await productRepository.upsertBatch(batchData);
    }

    const populatedNew = await productRepository.findByIdPopulated(newProduct._id, userId);
    const batchesNew = await productRepository.findBatchesByProduct(newProduct._id, userId);
    const validBatchesNew = batchesNew.filter((b) => Boolean(b.batchNumber));
    const resObj = populatedNew.toObject ? populatedNew.toObject() : { ...populatedNew };

    resObj.batches = validBatchesNew;
    resObj.batchNumber = incomingBatchCode || validBatchesNew[0]?.batchNumber || undefined;
    resObj.batchCode = resObj.batchNumber;
    return resObj;
  },

  async updateProduct(id, data, userId) {
    if (!userId) throw new Error('userId is required');
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError(`Invalid Product ID format: '${id}'`, HTTP_STATUS.BAD_REQUEST);
    }
    const product = await productRepository.findById(id, userId);
    if (!product) {
      throw new AppError('Product not found', HTTP_STATUS.NOT_FOUND);
    }

    const payload = {};
    if (data.name) payload.name = data.name.trim();
    if (data.code !== undefined) {
      payload.code = data.code?.trim() || undefined;
      // Only a changed code is checked, so products that already share a code can still be edited
      if (payload.code && payload.code.toLowerCase() !== String(product.code || '').trim().toLowerCase()) {
        await assertProductCodeFree(payload.code, userId, product._id);
      }
    }
    if (data.barcode !== undefined) payload.barcode = data.barcode?.trim() || undefined;
    if (data.image !== undefined) {
      const newImg = (data.image && typeof data.image === 'string' && data.image.trim()) ? data.image.trim() : '';
      const isSharedLibraryImage = product.image && product.image.includes('fertilizer_erp/products');
      if (product.image && product.image !== newImg && product.image.includes('res.cloudinary.com') && !isSharedLibraryImage) {
        const stillReferenced = await Product.exists({ _id: { $ne: product._id }, image: product.image });
        if (!stillReferenced) {
          deleteFromCloudinary(product.image).catch(() => {});
        }
      }
      payload.image = newImg;
    }

    let brandDoc = null;
    let categoryDoc = null;
    let unitDoc = null;

    const brandId = data.brandId || data.companyId;
    if (brandId) {
      if (!mongoose.Types.ObjectId.isValid(brandId)) {
        throw new AppError(`Invalid Brand ID format: '${brandId}'`, HTTP_STATUS.BAD_REQUEST);
      }
      brandDoc = await Brand.findOne({ _id: brandId, userId });
      if (!brandDoc) {
        throw new AppError('Selected Brand not found or access denied', HTTP_STATUS.BAD_REQUEST);
      }
      payload.brandId = brandId;
    }

    if (data.categoryId) {
      if (!mongoose.Types.ObjectId.isValid(data.categoryId)) {
        throw new AppError(`Invalid Category ID format: '${data.categoryId}'`, HTTP_STATUS.BAD_REQUEST);
      }
      categoryDoc = await Category.findOne({ _id: data.categoryId, userId });
      if (!categoryDoc) {
        throw new AppError('Selected Category not found or access denied', HTTP_STATUS.BAD_REQUEST);
      }
      payload.categoryId = data.categoryId;
    }

    const defaultUnitId = data.defaultUnitId || data.unitId;
    if (defaultUnitId) {
      if (!mongoose.Types.ObjectId.isValid(defaultUnitId)) {
        throw new AppError(`Invalid Unit ID format: '${defaultUnitId}'`, HTTP_STATUS.BAD_REQUEST);
      }
      unitDoc = await Unit.findOne({ _id: defaultUnitId, userId });
      if (!unitDoc) {
        throw new AppError('Selected Unit not found or access denied', HTTP_STATUS.BAD_REQUEST);
      }
      payload.defaultUnitId = defaultUnitId;
    }

    if (data.hsnCode !== undefined) payload.hsnCode = data.hsnCode?.trim() || undefined;
    if (data.gstRate !== undefined) payload.gstRate = Number(data.gstRate) || 0;
    if (data.discount !== undefined) payload.discount = Number(data.discount) || 0;
    if (data.discountType !== undefined) payload.discountType = data.discountType || 'Percentage';
    if (data.minimumStockAlert !== undefined || data.minStockAlert !== undefined) {
      payload.minimumStockAlert = parseMinimumStockAlert(data);
    }
    if (data.defaultPurchaseRate !== undefined) payload.defaultPurchaseRate = Number(data.defaultPurchaseRate) || 0;
    if (data.defaultMrp !== undefined) payload.defaultMrp = Number(data.defaultMrp) || 0;
    if (data.defaultSellingPrice !== undefined) payload.defaultSellingPrice = Number(data.defaultSellingPrice) || 0;

    // Prices in the edit drawer belong to the selected batch. A product without batches keeps them as its defaults.
    const hasSelectedBatch = data.selectedBatchId && mongoose.isValidObjectId(data.selectedBatchId);
    if (!hasSelectedBatch) {
      if (data.sellingPrice !== undefined) payload.defaultSellingPrice = roundPaise(Number(data.sellingPrice) || 0);
      if (data.purchaseRate !== undefined) payload.defaultPurchaseRate = roundPaise(Number(data.purchaseRate) || 0);
      if (data.mrp !== undefined) payload.defaultMrp = roundPaise(Number(data.mrp) || 0);
    }

    await productRepository.update(id, payload, userId);

    if (hasSelectedBatch) {
      const batchChanges = {};
      if (data.sellingPrice !== undefined) batchChanges.sellingPrice = data.sellingPrice;
      if (data.purchaseRate !== undefined) batchChanges.purchaseRate = data.purchaseRate;
      if (data.mrp !== undefined) batchChanges.mrp = data.mrp;
      if (data.batchDiscount !== undefined) batchChanges.discount = data.batchDiscount;
      if (data.batchDiscountType !== undefined) batchChanges.discountType = data.batchDiscountType;
      if (data.isExplicitDiscountZero !== undefined) batchChanges.isExplicitDiscountZero = data.isExplicitDiscountZero;
      if (data.batchGstRate !== undefined) batchChanges.gstRate = data.batchGstRate;
      if (data.isExplicitGstZero !== undefined) batchChanges.isExplicitGstZero = data.isExplicitGstZero;
      if (Object.keys(batchChanges).length > 0) {
        const ownBatch = await ProductBatch.exists({ _id: data.selectedBatchId, productId: product._id, userId });
        if (!ownBatch) throw new AppError('Selected batch does not belong to this product', HTTP_STATUS.BAD_REQUEST);
        await this.updateBatch(data.selectedBatchId, batchChanges, userId);
      }
    }

    const updatedImage = payload.image || product.image;
    if (updatedImage && typeof updatedImage === 'string' && !updatedImage.startsWith('/assets/')) {
      cloudinaryProductImageService.enrichImageLibraryRecord({
        imageUrl: updatedImage,
        searchableName: payload.name || product.name,
        brand: brandDoc?.name || '',
        category: categoryDoc?.name || '',
        unit: unitDoc?.name || '',
      }).catch(() => {});
    }

    const rawBatchInput = (data.batchCode || data.batchNumber || '').toString().trim();
    const batchCode = (rawBatchInput.toUpperCase().startsWith('BATCH-') || rawBatchInput.toUpperCase().startsWith('AUTO'))
      ? ''
      : rawBatchInput;

    if (batchCode) {
      await productRepository.upsertBatch({
        userId,
        productId: id,
        batchNumber: batchCode,
        purchaseRate: Number(data.defaultPurchaseRate) || product.defaultPurchaseRate || 0,
        mrp: Number(data.defaultMrp) || product.defaultMrp || 0,
        sellingPrice: Number(data.defaultSellingPrice) || product.defaultSellingPrice || 0,
        expiryDate: data.expiryDate ? new Date(data.expiryDate) : undefined,
        quantity: 0,
      });
    }

    const targetBatchId = data.selectedBatchId || data.batchId;
    if (targetBatchId || data.selectedBatchNumber) {
      const batchUpdateObj = {};
      if (data.sellingPrice !== undefined && data.sellingPrice !== '') batchUpdateObj.sellingPrice = Number(data.sellingPrice);
      if (data.purchasePrice !== undefined && data.purchasePrice !== '') batchUpdateObj.purchaseRate = Number(data.purchasePrice);
      else if (data.purchaseRate !== undefined && data.purchaseRate !== '') batchUpdateObj.purchaseRate = Number(data.purchaseRate);
      if (data.mrp !== undefined && data.mrp !== '') batchUpdateObj.mrp = Number(data.mrp);

      if (data.batchDiscount !== undefined) {
        batchUpdateObj.discount = data.batchDiscount === null || data.batchDiscount === '' ? null : Number(data.batchDiscount);
      }
      if (data.isExplicitDiscountZero !== undefined) {
        batchUpdateObj.isExplicitDiscountZero = Boolean(data.isExplicitDiscountZero);
      }
      if (data.batchDiscountType !== undefined) {
        batchUpdateObj.discountType = data.batchDiscountType;
      }
      if (data.batchGstRate !== undefined) {
        batchUpdateObj.gstRate = data.batchGstRate === null || data.batchGstRate === '' ? null : Number(data.batchGstRate);
      }
      if (data.isExplicitGstZero !== undefined) {
        batchUpdateObj.isExplicitGstZero = Boolean(data.isExplicitGstZero);
      }

      if (Object.keys(batchUpdateObj).length > 0) {
        if (targetBatchId) {
          await this.updateBatch(targetBatchId, batchUpdateObj, userId);
        } else if (data.selectedBatchNumber) {
          const bDoc = await ProductBatch.findOne({ userId, productId: id, batchNumber: data.selectedBatchNumber, isDeleted: { $ne: true } });
          if (bDoc) {
            await this.updateBatch(bDoc._id, batchUpdateObj, userId);
          }
        }
      }
    }

    const updatedPopulated = await productRepository.findByIdPopulated(id, userId);
    const batches = await productRepository.findBatchesByProduct(id, userId);
    const validBatches = batches.filter((b) => Boolean(b.batchNumber));
    const resObj = updatedPopulated.toObject ? updatedPopulated.toObject() : { ...updatedPopulated };

    resObj.batches = validBatches;
    resObj.batchNumber = batchCode || validBatches[0]?.batchNumber || undefined;
    resObj.batchCode = resObj.batchNumber;
    return resObj;
  },

  async deactivateProduct(id, userId) {
    requireUserId(userId);
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError(`Invalid Product ID format: '${id}'`, HTTP_STATUS.BAD_REQUEST);
    }
    const product = await Product.findOne({ _id: id, userId }).exec();
    if (!product) {
      throw new AppError('Product not found', HTTP_STATUS.NOT_FOUND);
    }

    product.isActive = false;
    product.deletedAt = new Date();
    if (userId && mongoose.Types.ObjectId.isValid(userId)) {
      product.deletedBy = userId;
    }

    await product.save();
    logger.info(`🔒 Soft Deleted Product '${product.name}' [${id}] -> isActive: false, deletedAt: ${product.deletedAt}`);
    return product;
  },

  async restoreProduct(id, userId) {
    requireUserId(userId);
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError(`Invalid Product ID format: '${id}'`, HTTP_STATUS.BAD_REQUEST);
    }
    const product = await Product.findOne({ _id: id, userId }).exec();
    if (!product) {
      throw new AppError('Product not found', HTTP_STATUS.NOT_FOUND);
    }

    product.isActive = true;
    product.deletedAt = null;
    product.deletedBy = null;
    await product.save();
    logger.info(`🔓 Restored Product '${product.name}' [${id}] -> isActive: true`);
    return product;
  },

  async getProductHistory(id, userId) {
    if (!userId) throw new Error('userId is required');
    if (!mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError(`Invalid Product ID format: '${id}'`, HTTP_STATUS.BAD_REQUEST);
    }
    const productDoc = await productRepository.findByIdPopulated(id, userId);
    if (!productDoc) {
      throw new AppError('Product not found', HTTP_STATUS.NOT_FOUND);
    }

    const productId = new mongoose.Types.ObjectId(id);

    // Build batch map for rate/price fallbacks
    const batchMap = new Map();
    const batchesForProd = await ProductBatch.find({ userId, productId }).lean().exec();
    batchesForProd.forEach((b) => {
      if (b.batchNumber) batchMap.set(b.batchNumber, b);
      if (b._id) batchMap.set(b._id.toString(), b);
    });

    // 1. Fetch Purchase Items for this product from DB (excluding soft-deleted purchases/items)
    const rawPurchaseItems = await PurchaseItem.find({ userId, productId, isDeleted: { $ne: true } })
      .populate({
        path: 'purchaseId',
        select: 'purchaseNumber supplierInvoiceNumber purchaseDate supplierId isDeleted',
        populate: { path: 'supplierId', select: 'name' },
      })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean()
      .exec();

    const activePurchaseItems = rawPurchaseItems.filter((item) => item.purchaseId && item.purchaseId.isDeleted !== true);

    const purchaseHistory = activePurchaseItems.map((item) => {
      const pQty = Number(item.quantity || 0);
      const matchedBatch = item.batchId ? batchMap.get(item.batchId.toString()) : batchMap.get(item.batchNumber);

      let pRate = Number(item.purchaseRate || 0);
      if (pRate <= 0 && matchedBatch) pRate = Number(matchedBatch.purchaseRate || 0);
      if (pRate <= 0) pRate = Number(productDoc.defaultPurchaseRate || 0);

      let sPrice = Number(item.sellingPrice || 0);
      if (sPrice <= 0 && matchedBatch) sPrice = Number(matchedBatch.sellingPrice || 0);
      if (sPrice <= 0) sPrice = Number(productDoc.defaultSellingPrice || 0);

      const pDate = item.purchaseId?.purchaseDate || item.createdAt;
      return {
        id: item._id.toString(),
        date: pDate ? new Date(pDate).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : 'N/A',
        rawDate: pDate,
        invoiceNumber: item.purchaseId?.supplierInvoiceNumber || item.purchaseId?.purchaseNumber || 'PUR-REF',
        batchNumber: item.batchNumber || matchedBatch?.batchNumber || 'N/A',
        quantity: pQty,
        purchaseRate: pRate,
        rate: pRate,
        sellingPrice: sPrice,
        price: sPrice,
        amount: Number(item.totalAmount || pQty * pRate),
        supplierId: item.purchaseId?.supplierId?._id ? item.purchaseId.supplierId._id.toString() : null,
        supplierName: item.purchaseId?.supplierId?.name || 'General Supplier',
      };
    });

    const totalPurchasedQty = purchaseHistory.reduce((sum, p) => sum + p.quantity, 0);
    const lastPurchaseDate = purchaseHistory.length > 0 ? purchaseHistory[0].date : null;

    // 2. Fetch Sales Invoices containing this product from DB
    const rawSalesInvoices = await SalesInvoice.find({ userId, 'items.productId': productId })
      .sort({ date: -1, createdAt: -1 })
      .limit(50)
      .lean()
      .exec();

    const now = new Date();
    const currentMonth = now.getMonth();
    const currentYear = now.getFullYear();

    let totalSoldQty = 0;
    let monthlySalesQty = 0;
    let yearlySalesQty = 0;
    let monthlyRevenue = 0;
    let yearlyRevenue = 0;
    const salesHistory = [];

    rawSalesInvoices.forEach((inv) => {
      const invDate = inv.date ? new Date(inv.date) : new Date(inv.createdAt);
      const isThisMonth = invDate.getMonth() === currentMonth && invDate.getFullYear() === currentYear;
      const isThisYear = invDate.getFullYear() === currentYear;

      (inv.items || []).forEach((item) => {
        if (item.productId && item.productId.toString() === id) {
          const qty = Number(item.quantity || 0);
          let sPrice = Number(item.unitPrice || 0);
          let cogs = Number(item.purchaseCostRate || 0);

          const itemBatch = item.batchNumber ? batchMap.get(item.batchNumber) : null;
          if (sPrice <= 0 && itemBatch) sPrice = Number(itemBatch.sellingPrice || 0);
          if (sPrice <= 0) sPrice = Number(productDoc.defaultSellingPrice || 0);

          if (cogs <= 0 && itemBatch) cogs = Number(itemBatch.purchaseRate || 0);
          if (cogs <= 0) {
            // Find any batch for this product with a valid purchaseRate
            for (const [, b] of batchMap.entries()) {
              if (b.productId && b.productId.toString() === id && Number(b.purchaseRate || 0) > 0) {
                cogs = Number(b.purchaseRate);
                break;
              }
            }
          }
          if (cogs <= 0) cogs = Number(productDoc.defaultPurchaseRate || 0);

          const totalAmt = Number(item.totalAmount || qty * sPrice);
          const lineProfit = Number(item.lineProfit !== undefined ? item.lineProfit : ((sPrice - cogs) * qty));

          totalSoldQty += qty;
          if (isThisMonth) {
            monthlySalesQty += qty;
            monthlyRevenue += totalAmt;
          }
          if (isThisYear) {
            yearlySalesQty += qty;
            yearlyRevenue += totalAmt;
          }

          if (Array.isArray(item.batchAllocations) && item.batchAllocations.length > 0) {
            item.batchAllocations.forEach((alloc, aIdx) => {
              const aQty = Number(alloc.quantity || 0);
              const allocBatch = alloc.batchId ? batchMap.get(alloc.batchId.toString()) : batchMap.get(alloc.batchNumber);

              let aSelling = Number(alloc.sellingPrice || 0);
              if (aSelling <= 0 && allocBatch) aSelling = Number(allocBatch.sellingPrice || 0);
              if (aSelling <= 0) aSelling = sPrice;

              let aCogs = Number(alloc.purchaseRate || 0);
              if (aCogs <= 0 && allocBatch) aCogs = Number(allocBatch.purchaseRate || 0);
              if (aCogs <= 0) aCogs = cogs;

              const aProfit = (aSelling - aCogs) * aQty;
              salesHistory.push({
                id: `${inv._id}_${item._id}_${aIdx}`,
                date: invDate.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
                rawDate: invDate,
                invoiceNumber: inv.invoiceNumber,
                customerName: inv.customerName || 'Retail Customer',
                batchNumber: alloc.batchNumber || item.batchNumber || 'N/A',
                quantity: aQty,
                sellingPrice: aSelling,
                price: aSelling,
                purchaseRate: aCogs,
                rate: aCogs,
                cogs: aCogs,
                profit: aProfit,
                unitProfit: aQty > 0 ? aProfit / aQty : 0,
                totalAmount: aQty * aSelling,
              });
            });
          } else {
            salesHistory.push({
              id: `${inv._id}_${item._id}`,
              date: invDate.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
              rawDate: invDate,
              invoiceNumber: inv.invoiceNumber,
              customerName: inv.customerName || 'Retail Customer',
              batchNumber: item.batchNumber || 'N/A',
              quantity: qty,
              sellingPrice: sPrice,
              price: sPrice,
              purchaseRate: cogs,
              rate: cogs,
              cogs: cogs,
              profit: lineProfit,
              unitProfit: qty > 0 ? lineProfit / qty : 0,
              totalAmount: totalAmt,
            });
          }
        }
      });
    });

    const lastSaleDate = salesHistory.length > 0 ? salesHistory[0].date : null;

    // 3. Fetch StockLedger entries or synthesize complete Stock History audit log (excluding soft-deleted)
    const ledgerEntries = await StockLedger.find({ userId, productId, isDeleted: { $ne: true } })
      .sort({ timestamp: -1, createdAt: -1 })
      .lean()
      .exec();

    let stockHistory = [];
    let totalSupplierReturnedQty = 0;
    let totalDamagedQty = 0;

    if (ledgerEntries.length > 0) {
      ledgerEntries.forEach((l) => {
        const type = (l.transactionType || '').toUpperCase();
        const qty = Math.abs(Number(l.quantity || 0));
        if (type === 'PURCHASE_RETURN' || type === 'RETURN') {
          totalSupplierReturnedQty += qty;
        } else if (type === 'DAMAGE') {
          totalDamagedQty += qty;
        }
      });

      stockHistory = ledgerEntries.map((l) => ({
        id: l._id.toString(),
        date: l.timestamp
          ? new Date(l.timestamp).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
          : new Date(l.createdAt).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }),
        rawDate: l.timestamp || l.createdAt,
        type: l.transactionType || 'PURCHASE',
        batchNumber: l.batchNumber || 'N/A',
        quantity: l.quantity,
        formattedQuantity: l.quantity > 0 ? `+${l.quantity}` : `${l.quantity}`,
        purchaseRate: Number(l.purchaseRate || 0),
        sellingPrice: Number(l.sellingPrice || 0),
        stockAfter: Number(l.currentStock || 0),
        previousStock: Number(l.previousStock || 0),
        reference: l.referenceNumber || (l.referenceId ? l.referenceId.toString() : 'SYS-REF'),
      }));
    } else {
      const mergedEvents = [];

      purchaseHistory.forEach((p) => {
        mergedEvents.push({
          type: 'PURCHASE',
          date: p.rawDate,
          batchNumber: p.batchNumber,
          quantity: p.quantity,
          purchaseRate: p.purchaseRate,
          sellingPrice: p.sellingPrice,
          reference: p.invoiceNumber,
        });
      });

      salesHistory.forEach((s) => {
        mergedEvents.push({
          type: 'SALE',
          date: s.rawDate,
          batchNumber: s.batchNumber,
          quantity: -s.quantity,
          purchaseRate: s.cogs,
          sellingPrice: s.sellingPrice,
          reference: s.invoiceNumber,
        });
      });

      mergedEvents.sort((a, b) => new Date(a.date) - new Date(b.date));

      let runningStock = 0;
      const historyWithStock = mergedEvents.map((evt, idx) => {
        const prev = runningStock;
        runningStock += evt.quantity;
        return {
          id: `synth_${idx}`,
          date: evt.date
            ? new Date(evt.date).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
            : 'N/A',
          rawDate: evt.date,
          type: evt.type,
          batchNumber: evt.batchNumber || 'N/A',
          quantity: evt.quantity,
          formattedQuantity: evt.quantity > 0 ? `+${evt.quantity}` : `${evt.quantity}`,
          purchaseRate: evt.purchaseRate,
          sellingPrice: evt.sellingPrice,
          previousStock: prev,
          stockAfter: runningStock,
          reference: evt.reference,
        };
      });

      stockHistory = historyWithStock.reverse();
    }

    const openingBatches = await ProductBatch.find({
      userId,
      productId,
      isOpeningStock: true,
      isDeleted: { $ne: true },
    }).lean().exec();

    const totalOpeningStockQty = openingBatches.reduce((sum, b) => sum + Number(b.initialQuantity || b.currentStock || 0), 0);
    const totalInward = totalOpeningStockQty + totalPurchasedQty;
    // Totals come from every live bill (not only the 50 listed above), leave out cancelled or deleted
    // bills, and take off what customers returned on credit notes
    const [soldTotals] = await SalesInvoice.aggregate([
      { $match: { userId: new mongoose.Types.ObjectId(userId), status: { $ne: 'Cancelled' }, isDeleted: { $ne: true }, 'items.productId': new mongoose.Types.ObjectId(productId) } },
      { $unwind: '$items' },
      { $match: { 'items.productId': new mongoose.Types.ObjectId(productId) } },
      {
        $group: {
          _id: null,
          sold: { $sum: { $toDouble: { $ifNull: ['$items.quantity', 0] } } },
          returned: { $sum: { $toDouble: { $ifNull: ['$items.returnedQuantity', 0] } } },
        },
      },
    ]);
    totalSoldQty = Number(soldTotals?.sold || 0);
    const totalSalesReturnedQty = Number(soldTotals?.returned || 0);
    const totalOutward = Math.max(0, totalSoldQty - totalSalesReturnedQty) + totalSupplierReturnedQty + totalDamagedQty;
    const currentStock = Math.max(0, totalInward - totalOutward);

    const activeBatches = await ProductBatch.find({
      userId,
      productId,
      isDeleted: { $ne: true },
    }).sort({ createdAt: -1 }).lean().exec();

    const batches = activeBatches.map((b) => ({
      id: b._id.toString(),
      batchNumber: b.batchNumber || 'N/A',
      isOpeningStock: Boolean(b.isOpeningStock),
      initialQuantity: Number(b.initialQuantity || 0),
      currentStock: Number(b.currentStock || 0),
      purchaseRate: Number(b.purchaseRate || 0),
      sellingPrice: Number(b.sellingPrice || 0),
      mrp: Number(b.mrp || 0),
      expiryDate: b.expiryDate ? new Date(b.expiryDate).toLocaleDateString('en-IN') : null,
      isActive: b.isActive !== false && b.currentStock > 0,
      status: (b.currentStock || 0) > 0 ? 'Active' : 'Depleted',
    }));

    return {
      productId: id,
      totalOpeningStockQty,
      totalPurchasedQty,
      totalInward,
      totalSupplierReturnedQty,
      totalReturnedQty: totalSupplierReturnedQty,
      totalDamagedQty,
      totalSoldQty,
      totalSalesReturnedQty,
      totalOutward,
      currentStock,
      lastPurchaseDate,
      lastSaleDate,
      monthlySalesQty,
      yearlySalesQty,
      monthlyRevenue,
      yearlyRevenue,
      purchaseHistory,
      salesHistory,
      stockHistory,
      batches,
    };
  },

  /**
   * Get all stock adjustments (DAMAGE & PURCHASE_RETURN) for unified inventory audit table
   */
  async getStockAdjustments(query = {}, userId) {
    const filter = {
      userId: requireUserId(userId),
      isDeleted: { $ne: true },
      transactionType: { $in: ['DAMAGE', 'PURCHASE_RETURN', 'RETURN', 'ADJUSTMENT'] },
    };

    if (query.type) {
      if (query.type === 'DAMAGE') {
        filter.transactionType = 'DAMAGE';
      } else if (query.type === 'PURCHASE_RETURN' || query.type === 'SUPPLIER_RETURN' || query.type === 'RETURN') {
        filter.transactionType = { $in: ['PURCHASE_RETURN', 'RETURN'] };
      }
    }

    if (query.productId) {
      filter.productId = query.productId;
    }

    if (query.supplierId) {
      filter.supplierId = query.supplierId;
    }

    if (query.startDate || query.endDate) {
      filter.timestamp = {};
      if (query.startDate) {
        filter.timestamp.$gte = new Date(query.startDate);
      }
      if (query.endDate) {
        const end = new Date(query.endDate);
        end.setHours(23, 59, 59, 999);
        filter.timestamp.$lte = end;
      }
    }

    // 1. Fetch all matching ledger entries
    const ledgerEntries = await StockLedger.find(filter)
      .populate({
        path: 'productId',
        select: 'name brandId categoryId unit defaultUnitId image',
        populate: [
          { path: 'brandId', select: 'name' },
          { path: 'categoryId', select: 'name' },
          { path: 'defaultUnitId', select: 'shortName name' },
        ],
      })
      .populate('batchId', 'batchNumber expiryDate mfgDate purchaseRate')
      .populate({ path: 'supplierId', select: 'name companyName mobile', match: { userId } })
      .sort({ timestamp: -1, createdAt: -1 })
      .lean();

    // 2. Fetch purchase return references for return records that lack supplier info
    const returnRefIds = ledgerEntries
      .filter((e) => (e.transactionType === 'PURCHASE_RETURN' || e.transactionType === 'RETURN') && e.referenceId && !e.supplierId)
      .map((e) => e.referenceId);

    let returnDocsMap = new Map();
    if (returnRefIds.length > 0) {
      const { PurchaseReturn } = await import('../../purchases/models/purchaseReturn.model.js');
      const returnDocs = await PurchaseReturn.find({
        _id: { $in: returnRefIds },
        userId,
        isDeleted: { $ne: true },
      })
        .populate({ path: 'supplierId', select: 'name companyName mobile', match: { userId } })
        .lean();
      returnDocs.forEach((doc) => {
        returnDocsMap.set(doc._id.toString(), doc);
      });
    }

    // 3. For damage/adjustment records that lack supplier info, resolve from PurchaseItem relations
    const missingSupplierEntries = ledgerEntries.filter(
      (e) => !e.supplierId && e.transactionType !== 'PURCHASE_RETURN' && e.transactionType !== 'RETURN'
    );

    let batchSupplierMap = new Map();
    let batchNumSupplierMap = new Map();
    let prodSupplierMap = new Map();

    if (missingSupplierEntries.length > 0) {
      const batchIds = missingSupplierEntries.filter((e) => e.batchId).map((e) => e.batchId?._id || e.batchId);
      const batchNumbers = missingSupplierEntries.filter((e) => e.batchNumber).map((e) => e.batchNumber);
      const productIds = missingSupplierEntries.map((e) => e.productId?._id || e.productId).filter(Boolean);

      const orConditions = [];
      if (batchIds.length > 0) orConditions.push({ batchId: { $in: batchIds } });
      if (batchNumbers.length > 0) orConditions.push({ batchNumber: { $in: batchNumbers } });
      if (productIds.length > 0) orConditions.push({ productId: { $in: productIds } });

      const purchaseItems = orConditions.length > 0
        ? await PurchaseItem.find({
            userId,
            $or: orConditions,
          })
            .populate({
              path: 'purchaseId',
              match: { userId, isDeleted: { $ne: true } },
              populate: { path: 'supplierId', select: 'name companyName mobile' },
            })
            .sort({ createdAt: -1 })
            .lean()
        : [];

      for (const item of purchaseItems) {
        const supp = item.purchaseId?.supplierId;
        if (supp) {
          if (item.batchId && !batchSupplierMap.has(item.batchId.toString())) {
            batchSupplierMap.set(item.batchId.toString(), supp);
          }
          if (
            item.batchNumber &&
            item.productId &&
            !batchNumSupplierMap.has(`${item.productId.toString()}_${item.batchNumber}`)
          ) {
            batchNumSupplierMap.set(`${item.productId.toString()}_${item.batchNumber}`, supp);
          }
          if (item.productId && !prodSupplierMap.has(item.productId.toString())) {
            prodSupplierMap.set(item.productId.toString(), supp);
          }
        }
      }
    }

    // 4. Transform entries and compute summary
    let totalDamagedQty = 0;
    let totalDamagedValue = 0;
    let damagedCount = 0;

    let totalReturnedQty = 0;
    let totalReturnValue = 0;
    let returnCount = 0;

    const adjustments = ledgerEntries.map((entry) => {
      const isDamage = entry.transactionType === 'DAMAGE';
      const isReturn = entry.transactionType === 'PURCHASE_RETURN' || entry.transactionType === 'RETURN';
      const qty = Math.abs(Number(entry.quantity) || 0);
      const rate = Number(entry.purchaseRate || 0);
      const val = normalizeMoney(qty * rate);

      // Resolve supplier name reliably without guessing
      let resolvedSupplierId = entry.supplierId?._id || entry.supplierId || null;
      let resolvedSupplierName = entry.supplierId?.name || entry.supplierId?.companyName || '';

      if (isReturn && (!resolvedSupplierName || !resolvedSupplierId) && entry.referenceId) {
        const linkedReturn = returnDocsMap.get(entry.referenceId.toString());
        if (linkedReturn?.supplierId) {
          resolvedSupplierId = linkedReturn.supplierId._id || linkedReturn.supplierId;
          resolvedSupplierName = linkedReturn.supplierId.name || linkedReturn.supplierId.companyName || '';
        }
      }

      if (isDamage && (!resolvedSupplierName || !resolvedSupplierId)) {
        const bId = entry.batchId?._id || entry.batchId;
        const pId = entry.productId?._id || entry.productId;
        const bNum = entry.batchNumber || entry.batchId?.batchNumber;

        let resolvedSupp = null;
        if (bId && batchSupplierMap.has(bId.toString())) {
          resolvedSupp = batchSupplierMap.get(bId.toString());
        } else if (pId && bNum && batchNumSupplierMap.has(`${pId.toString()}_${bNum}`)) {
          resolvedSupp = batchNumSupplierMap.get(`${pId.toString()}_${bNum}`);
        } else if (pId && prodSupplierMap.has(pId.toString())) {
          resolvedSupp = prodSupplierMap.get(pId.toString());
        }

        if (resolvedSupp) {
          resolvedSupplierId = resolvedSupp._id || resolvedSupp;
          resolvedSupplierName = resolvedSupp.name || resolvedSupp.companyName || '';
        }
      }

      if (isDamage) {
        damagedCount++;
        totalDamagedQty += qty;
        totalDamagedValue = normalizeMoney(totalDamagedValue + val);
      } else if (isReturn) {
        returnCount++;
        totalReturnedQty += qty;
        totalReturnValue = normalizeMoney(totalReturnValue + val);
      }

      const prod = entry.productId || {};
      const batchNum = entry.batchNumber || entry.batchId?.batchNumber || (entry.batchId ? 'Assigned' : 'N/A');
      const refNum = entry.referenceNumber || (isDamage ? `DAM-${entry._id.toString().slice(-6).toUpperCase()}` : `RET-${entry._id.toString().slice(-6).toUpperCase()}`);
      const reasonText = entry.reason || (isDamage ? 'Damaged / defective write-off' : 'Supplier return');

      return {
        _id: entry._id,
        date: entry.timestamp || entry.createdAt,
        type: isDamage ? 'DAMAGE' : 'PURCHASE_RETURN',
        productId: prod._id || null,
        productName: prod.name || 'Unknown Product',
        category: prod.categoryId?.name || prod.category || '',
        brand: prod.brandId?.name || prod.company || '',
        unit: prod.defaultUnitId?.shortName || prod.unit || 'Bag',
        image: prod.image || '',
        supplierId: resolvedSupplierId,
        supplierName: resolvedSupplierName || (isReturn ? 'Supplier' : 'N/A'),
        quantity: qty,
        batchId: entry.batchId?._id || entry.batchId || null,
        batchNumber: batchNum,
        purchaseRate: rate,
        totalValue: val,
        reason: reasonText,
        notes: entry.notes || '',
        referenceNumber: refNum,
        previousStock: entry.previousStock ?? null,
        currentStock: entry.currentStock ?? null,
        createdBy: entry.createdBy || 'System',
        createdAt: entry.createdAt,
      };
    });

    const summary = {
      totalDamagedQty,
      totalDamagedValue,
      damagedCount,
      totalReturnedQty,
      totalReturnValue,
      returnCount,
      totalAdjustedQty: totalDamagedQty + totalReturnedQty,
      totalAdjustedValue: normalizeMoney(totalDamagedValue + totalReturnValue),
      totalCount: adjustments.length,
    };

    return {
      adjustments,
      summary,
    };
  },

  /**
   * Add Opening Stock for a product
   * Creates a dedicated opening stock batch and updates product totalStock without creating any Purchase or SupplierLedger entry.
   */
  async addOpeningStock(data, userId) {
    if (!userId) throw new AppError('User ID is required', HTTP_STATUS.UNAUTHORIZED);

    const {
      productId,
      quantity,
      purchaseRate = 0,
      costRate = 0,
      sellingPrice = 0,
      mrp = 0,
      batchNumber,
      mfgDate = null,
      expiryDate = null,
      supplierId = null,
      notes = '',
      openingDate = null,
    } = data;

    if (!productId || !mongoose.Types.ObjectId.isValid(productId)) {
      throw new AppError('Valid Product ID is required', HTTP_STATUS.BAD_REQUEST);
    }

    const qty = Number(quantity);
    if (isNaN(qty) || qty <= 0) {
      throw new AppError('Opening stock quantity must be greater than zero', HTTP_STATUS.BAD_REQUEST);
    }

    const product = await Product.findOne({ _id: productId, userId, isDeleted: { $ne: true } }).exec();
    if (!product) {
      throw new AppError('Product not found or inactive', HTTP_STATUS.NOT_FOUND);
    }

    let supplier = null;
    if (supplierId) {
      supplier = mongoose.isValidObjectId(supplierId) ? await Supplier.findOne({ _id: supplierId, userId }, '_id').lean() : null;
      if (!supplier) {
        throw new AppError('Selected Supplier not found or access denied', HTTP_STATUS.BAD_REQUEST);
      }
    }

    const rate = Number(
      purchaseRate ||
      costRate ||
      data.rate ||
      data.cost ||
      data.unitCost ||
      data.purchasePrice ||
      data.costPrice ||
      product.defaultPurchaseRate ||
      0
    );
    if (isNaN(rate) || rate < 0) {
      throw new AppError('Cost/Purchase rate cannot be negative', HTTP_STATUS.BAD_REQUEST);
    }

    // Generate or format Batch Number
    const datePart = openingDate
      ? new Date(openingDate).toISOString().slice(0, 10).replace(/-/g, '')
      : new Date().toISOString().slice(0, 10).replace(/-/g, '');

    let finalBatchNumber = normalizeBatchNumber(batchNumber);
    if (!finalBatchNumber) {
      const existingOpeningCount = await ProductBatch.countDocuments({
        userId,
        productId,
        isOpeningStock: true,
      }).exec();
      finalBatchNumber = `OPN-${datePart}-${String(existingOpeningCount + 1).padStart(3, '0')}`;
    }

    // Check for duplicate active batch number on this product
    const duplicateBatch = await findActiveBatchByNumber({ userId, productId, batchNumber: finalBatchNumber });

    if (duplicateBatch) {
      throw new AppError(`A batch with number "${finalBatchNumber}" already exists for this product.`, HTTP_STATUS.BAD_REQUEST);
    }

    const finalSellingPrice = Number(
      sellingPrice ||
      data.saleRate ||
      data.sellingRate ||
      data.price ||
      data.unitPrice ||
      product.defaultSellingPrice ||
      rate ||
      0
    );
    const finalMrp = Number(mrp || product.defaultMrp || finalSellingPrice || rate || 0);

    const prevProductStock = Number(product.totalStock || 0);
    const newProductStock = prevProductStock + qty;

    // Create Opening Stock ProductBatch (purchaseId is strictly null)
    const newBatch = await ProductBatch.create({
      userId,
      productId: product._id,
      productName: product.name,
      purchaseId: null,
      supplierId: supplier?._id || null,
      batchNumber: finalBatchNumber,
      mfgDate: mfgDate ? new Date(mfgDate) : null,
      expiryDate: expiryDate ? new Date(expiryDate) : null,
      purchaseRate: normalizeMoney(rate),
      mrp: normalizeMoney(finalMrp),
      sellingPrice: normalizeMoney(finalSellingPrice),
      initialQuantity: qty,
      currentStock: qty,
      isOpeningStock: true,
      isActive: true,
      createdAt: openingDate ? new Date(openingDate) : new Date(),
    });

    // Update product stock and fallback default rates if not set
    product.totalStock = newProductStock;
    if ((!product.defaultPurchaseRate || product.defaultPurchaseRate === 0) && rate > 0) {
      product.defaultPurchaseRate = normalizeMoney(rate);
    }
    if ((!product.defaultSellingPrice || product.defaultSellingPrice === 0) && finalSellingPrice > 0) {
      product.defaultSellingPrice = normalizeMoney(finalSellingPrice);
    }
    await product.save();

    // Insert StockLedger entry for full auditability
    await StockLedger.create({
      userId,
      transactionType: 'OPENING_STOCK',
      referenceId: newBatch._id,
      referenceNumber: finalBatchNumber,
      productId: product._id,
      batchId: newBatch._id,
      batchNumber: finalBatchNumber,
      quantity: qty,
      purchaseRate: normalizeMoney(rate),
      sellingPrice: normalizeMoney(finalSellingPrice),
      previousStock: prevProductStock,
      currentStock: newProductStock,
      reason: 'Opening Inventory Stock',
      notes: (notes || 'Initial opening stock entry').trim(),
      supplierId: newBatch.supplierId || null,
      timestamp: openingDate ? new Date(openingDate) : new Date(),
    });

    logger.info(`✅ Added Opening Stock: Product "${product.name}", Qty: ${qty}, Batch: ${finalBatchNumber}, Cost: ₹${rate}`);

    return {
      batch: newBatch,
      product: {
        _id: product._id,
        name: product.name,
        totalStock: product.totalStock,
      },
    };
  },

  /**
   * Get all Opening Stock batches
   */
  async getOpeningStockList(query = {}, userId) {
    if (!userId) throw new AppError('User ID is required', HTTP_STATUS.UNAUTHORIZED);

    const filter = {
      userId,
      isOpeningStock: true,
      isDeleted: { $ne: true },
    };

    if (query.productId && mongoose.Types.ObjectId.isValid(query.productId)) {
      filter.productId = new mongoose.Types.ObjectId(query.productId);
    }

    const batches = await ProductBatch.find(filter)
      .populate({
        path: 'productId',
        select: 'name code barcode image categoryId brandId defaultUnitId totalStock',
        populate: [
          { path: 'categoryId', select: 'name' },
          { path: 'brandId', select: 'name' },
          { path: 'defaultUnitId', select: 'name shortName' },
        ],
      })
      .populate({ path: 'supplierId', select: 'name mobile', match: { userId } })
      .sort({ createdAt: -1 })
      .lean()
      .exec();

    let totalOpeningQty = 0;
    let totalOpeningValue = 0;
    let totalRemainingQty = 0;
    let totalRemainingValue = 0;

    const formattedList = batches.map((b) => {
      const initQty = Number(b.initialQuantity || 0);
      const curStock = Number(b.currentStock || 0);
      const consumedQty = Math.max(0, initQty - curStock);
      const rate = Number(b.purchaseRate || 0);
      const initVal = normalizeMoney(initQty * rate);
      const remVal = normalizeMoney(curStock * rate);

      totalOpeningQty += initQty;
      totalOpeningValue = normalizeMoney(totalOpeningValue + initVal);
      totalRemainingQty += curStock;
      totalRemainingValue = normalizeMoney(totalRemainingValue + remVal);

      return {
        _id: b._id,
        batchNumber: b.batchNumber,
        productId: b.productId?._id || b.productId,
        productName: b.productId?.name || b.productName || 'Unknown Product',
        productIsActive: b.productId?.isActive !== false,
        productImage: b.productId?.image || '',
        category: b.productId?.categoryId?.name || 'General',
        brand: b.productId?.brandId?.name || '',
        unit: b.productId?.defaultUnitId?.shortName || 'Bag',
        initialQuantity: initQty,
        currentStock: curStock,
        consumedQuantity: consumedQty,
        purchaseRate: rate,
        sellingPrice: Number(b.sellingPrice || 0),
        mrp: Number(b.mrp || 0),
        initialValue: initVal,
        remainingValue: remVal,
        mfgDate: b.mfgDate,
        expiryDate: b.expiryDate,
        isFullyConsumed: curStock === 0,
        supplierName: b.supplierId?.name || 'N/A',
        createdAt: b.createdAt,
      };
    });

    return {
      openingStocks: formattedList,
      summary: {
        totalRecords: formattedList.length,
        totalOpeningQty,
        totalOpeningValue,
        totalRemainingQty,
        totalRemainingValue,
        totalConsumedQty: totalOpeningQty - totalRemainingQty,
      },
    };
  },

  /**
   * Update an existing Opening Stock batch
   */
  async updateOpeningStock(batchId, data, userId) {
    if (!userId) throw new AppError('User ID is required', HTTP_STATUS.UNAUTHORIZED);

    const batch = await ProductBatch.findOne({
      _id: batchId,
      userId,
      isOpeningStock: true,
      isDeleted: { $ne: true },
    }).exec();

    if (!batch) {
      throw new AppError('Opening stock record not found', HTTP_STATUS.NOT_FOUND);
    }

    const product = await Product.findOne({ _id: batch.productId, userId, isDeleted: { $ne: true } }).exec();
    if (!product) {
      throw new AppError('Associated product not found', HTTP_STATUS.NOT_FOUND);
    }

    // Update batchNumber if provided
    if (data.batchNumber !== undefined && data.batchNumber.trim()) {
      const newBatchNum = data.batchNumber.trim();
      if (newBatchNum !== batch.batchNumber) {
        const dup = await ProductBatch.findOne({
          userId,
          productId: batch.productId,
          batchNumber: newBatchNum,
          _id: { $ne: batch._id },
          isDeleted: { $ne: true },
        }).exec();
        if (dup) {
          throw new AppError(`A batch with number "${newBatchNum}" already exists for this product.`, HTTP_STATUS.BAD_REQUEST);
        }
        batch.batchNumber = newBatchNum;
      }
    }

    const consumedQty = Math.max(0, (batch.initialQuantity || 0) - (batch.currentStock || 0));

    // If updating quantity, validate new quantity
    if (data.quantity !== undefined && data.quantity !== null) {
      const newQty = Number(data.quantity);
      if (isNaN(newQty) || newQty <= 0) {
        throw new AppError('Quantity must be greater than zero', HTTP_STATUS.BAD_REQUEST);
      }

      const qtyDelta = newQty - batch.initialQuantity;
      batch.initialQuantity = newQty;
      batch.currentStock = Math.max(0, newQty - consumedQty);
      batch.isActive = batch.currentStock > 0;

      product.totalStock = Math.max(0, (product.totalStock || 0) + qtyDelta);
      await product.save();
    }

    if (data.purchaseRate !== undefined || data.costRate !== undefined || data.rate !== undefined || data.cost !== undefined || data.openingRate !== undefined) {
      const rate = Number(data.purchaseRate ?? data.costRate ?? data.rate ?? data.cost ?? data.openingRate ?? 0);
      if (rate >= 0) {
        batch.purchaseRate = normalizeMoney(rate);
        if ((!product.defaultPurchaseRate || product.defaultPurchaseRate === 0) && rate > 0) {
          product.defaultPurchaseRate = normalizeMoney(rate);
          await product.save();
        }
      }
    }

    if (data.sellingPrice !== undefined || data.saleRate !== undefined || data.sellingRate !== undefined || data.price !== undefined) {
      const sp = Number(data.sellingPrice ?? data.saleRate ?? data.sellingRate ?? data.price ?? 0);
      if (sp >= 0) {
        batch.sellingPrice = normalizeMoney(sp);
        if ((!product.defaultSellingPrice || product.defaultSellingPrice === 0) && sp > 0) {
          product.defaultSellingPrice = normalizeMoney(sp);
          await product.save();
        }
      }
    }

    if (data.mrp !== undefined) {
      const mrpVal = Number(data.mrp);
      if (mrpVal >= 0) batch.mrp = normalizeMoney(mrpVal);
    }

    if (data.mfgDate !== undefined) batch.mfgDate = data.mfgDate ? new Date(data.mfgDate) : null;
    if (data.expiryDate !== undefined) batch.expiryDate = data.expiryDate ? new Date(data.expiryDate) : null;

    await batch.save();

    logger.info(`✅ Updated Opening Stock Batch "${batch.batchNumber}" for Product "${product.name}"`);

    return {
      batch,
      product: {
        _id: product._id,
        name: product.name,
        totalStock: product.totalStock,
      },
    };
  },

  /**
   * Delete an Opening Stock batch
   */
  async deleteOpeningStock(batchId, userId) {
    if (!userId) throw new AppError('User ID is required', HTTP_STATUS.UNAUTHORIZED);

    const batch = await ProductBatch.findOne({
      _id: batchId,
      userId,
      isOpeningStock: true,
      isDeleted: { $ne: true },
    }).exec();

    if (!batch) {
      throw new AppError('Opening stock record not found', HTTP_STATUS.NOT_FOUND);
    }

    const product = await Product.findOne({ _id: batch.productId, userId }).exec();
    if (product) {
      product.totalStock = Math.max(0, (product.totalStock || 0) - (batch.initialQuantity || batch.currentStock || 0));
      await product.save();
    }

    batch.isDeleted = true;
    batch.deletedAt = new Date();
    batch.isActive = false;
    await batch.save();

    // Insert reversal in StockLedger
    if (product) {
      await StockLedger.create({
        userId,
        transactionType: 'ADJUSTMENT',
        referenceId: batch._id,
        referenceNumber: batch.batchNumber,
        productId: product._id,
        batchId: batch._id,
        batchNumber: batch.batchNumber,
        quantity: -batch.initialQuantity,
        purchaseRate: batch.purchaseRate,
        previousStock: (product.totalStock || 0) + batch.initialQuantity,
        currentStock: product.totalStock || 0,
        reason: 'Opening stock deleted/cancelled',
        notes: `Opening batch ${batch.batchNumber} removed`,
        timestamp: new Date(),
      });
    }

    logger.info(`🗑️ Deleted Opening Stock Batch "${batch.batchNumber}"`);

    return {
      success: true,
      message: `Opening stock batch "${batch.batchNumber}" deleted successfully`,
    };
  },
};
