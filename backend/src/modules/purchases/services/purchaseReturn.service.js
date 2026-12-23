import mongoose from 'mongoose';
import { PurchaseReturn } from '../models/purchaseReturn.model.js';
import { Purchase } from '../models/purchase.model.js';
import { PurchaseItem } from '../models/purchaseItem.model.js';
import { StockLedger } from '../models/stockLedger.model.js';
import { Product } from '../../products/models/product.model.js';
import { ProductBatch } from '../../products/models/productBatch.model.js';
import { Supplier } from '../../suppliers/models/supplier.model.js';
import { SupplierLedger } from '../../suppliers/models/supplierLedger.model.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { logger } from '../../../config/logger.config.js';
import { roundPaise, toPaise, fromPaise, sharePaise } from '../../../utils/money.js';
import { purchaseLineBasis, sumReturns, supplierReturnValue } from '../../../utils/supplierReturnValue.js';
import { compareBatchesFefo, isBatchExpired } from '../../products/batchSelection.js';
import { attachFifoDates } from '../../products/batchFifoDate.js';
import { supplierService, recalculatePurchasePaymentTotals } from '../../suppliers/services/supplier.service.js';
import { withRetriedTransaction } from '../../../utils/transaction.utils.js';
import { InvoiceCounter } from '../../sales/models/invoiceCounter.model.js';

// Supplier amounts are kept exact to the paisa
const normalizeMoney = roundPaise;
import { parseTransactionTimestamp } from '../../../utils/dateUtils.js';

/** Earlier returns of a purchase line (all of them, or all but one being edited). */
const earlierReturnsOf = (purchaseItemId, userId, session, exceptReturnId = null) => PurchaseReturn.find(
  { userId, purchaseItemId, ...(exceptReturnId ? { _id: { $ne: exceptReturnId } } : {}) },
  'quantity returnValue taxAmount',
  session ? { session } : {}
).lean();

/** Units of a purchase line that may still go back to the supplier. */
const returnableQuantity = async (purchaseItem, userId, session, exceptReturnId = null) => {
  const earlier = await PurchaseReturn.find(
    { userId, purchaseItemId: purchaseItem._id, ...(exceptReturnId ? { _id: { $ne: exceptReturnId } } : {}) },
    'quantity',
    session ? { session } : {}
  ).lean();
  return Number(purchaseItem.quantity) - earlier.reduce((sum, r) => sum + Number(r.quantity || 0), 0);
};

/**
 * Takes returned units out of stock. From the purchase's own batch when known; otherwise expired
 * batches first, then the batch that expires next. Refused if stock changed in the meantime.
 */
const takeOutOfStock = async ({ userId, productId, batchId, quantity, session }) => {
  const opt = session ? { session } : {};
  const product = await Product.findOneAndUpdate(
    { _id: productId, userId, totalStock: { $gte: quantity } },
    { $inc: { totalStock: -quantity } },
    { ...opt, returnDocument: 'after' }
  );
  if (!product) throw new AppError('Return quantity cannot exceed current available stock', HTTP_STATUS.BAD_REQUEST);

  const batches = batchId
    ? await ProductBatch.find({ _id: batchId, userId }, null, opt)
    : (await attachFifoDates(await ProductBatch.find({ userId, productId, isDeleted: { $ne: true }, currentStock: { $gt: 0 } }, null, opt), userId, session))
      .sort((a, b) => (isBatchExpired(b) - isBatchExpired(a)) || compareBatchesFefo(a, b));
  let remaining = quantity;
  for (const batch of batches) {
    if (remaining <= 0) break;
    const take = Math.min(Number(batch.currentStock || 0), remaining);
    if (take <= 0) continue;
    const updated = await ProductBatch.findOneAndUpdate(
      { _id: batch._id, userId, currentStock: { $gte: take } },
      { $inc: { currentStock: -take } },
      { ...opt, returnDocument: 'after' }
    );
    if (!updated) throw new AppError('Batch stock changed during the return. Please try again.', HTTP_STATUS.CONFLICT);
    if (updated.currentStock <= 0) await ProductBatch.updateOne({ _id: batch._id, userId }, { $set: { isActive: false } }, opt);
    remaining -= take;
  }
  if (remaining > 0 && (batchId || batches.length > 0)) {
    throw new AppError(
      batchId
        ? `Only ${quantity - remaining} units bought with this purchase are still in stock`
        : 'Return quantity cannot exceed the stock in batches',
      HTTP_STATUS.BAD_REQUEST
    );
  }
  return { previousStock: product.totalStock + quantity, currentStock: product.totalStock };
};

/** Puts units back when a return is reduced. */
const putBackInStock = async ({ userId, productId, batchId, quantity, session }) => {
  const opt = session ? { session } : {};
  const product = await Product.findOneAndUpdate({ _id: productId, userId }, { $inc: { totalStock: quantity } }, { ...opt, returnDocument: 'after' });
  if (batchId) {
    await ProductBatch.updateOne({ _id: batchId, userId }, { $inc: { currentStock: quantity }, $set: { isActive: true } }, opt);
  }
  return { previousStock: (product?.totalStock || 0) - quantity, currentStock: product?.totalStock || 0 };
};

/**
 * Next return number of a shop: RET-<date>-<serial>, one gap-free series per shop, incremented inside
 * the return's transaction. Return numbers must also be unique across all shops (database index),
 * so on the rare clash with another shop the shop's own code is added.
 */
const generateNextReturnNumber = async (userId, session, withShopCode = false) => {
  const opt = session ? { session } : {};
  const key = { userId, prefix: 'RET', period: 'ALL' };
  let counter = await InvoiceCounter.findOneAndUpdate(key, { $inc: { seq: 1 } }, { ...opt, returnDocument: 'after' });
  if (!counter) {
    const existing = await PurchaseReturn.countDocuments({ userId }).session(session);
    [counter] = await InvoiceCounter.create([{ ...key, seq: existing + 1 }], opt);
  }
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const serial = String(counter.seq).padStart(5, '0');
  return withShopCode ? `RET-${dateStr}-${serial}-${String(userId).slice(-4).toUpperCase()}` : `RET-${dateStr}-${serial}`;
};

export const purchaseReturnService = {
  /**
   * Get purchase history for a product to auto-determine supplier and invoice details.
   */
  async getPurchaseHistoryForReturn(productId, userId) {
    if (!userId) {
      throw new AppError('User ID is required', HTTP_STATUS.BAD_REQUEST);
    }
    if (!productId) {
      throw new AppError('Product ID is required', HTTP_STATUS.BAD_REQUEST);
    }

    const product = await Product.findOne({ _id: productId, userId }).lean();
    if (!product) {
      throw new AppError('Product not found or access denied', HTTP_STATUS.NOT_FOUND);
    }

    // Find all purchase items for this product belonging to this tenant
    const purchaseItems = await PurchaseItem.find({ productId, userId })
      .populate({
        path: 'purchaseId',
        match: { userId },
        populate: { path: 'supplierId', select: 'name companyName mobile outstandingBalance' },
      })
      .sort({ createdAt: -1 })
      .lean();

    if (!purchaseItems || purchaseItems.length === 0) {
      // Fallback: If product was created directly without a purchase invoice,
      // check latest batch supplier for this product before falling back to tenant's active supplier
      const batchWithSupplier = await ProductBatch.findOne({
        productId,
        userId,
        supplierId: { $ne: null },
      })
        .sort({ createdAt: -1 })
        .populate('supplierId', 'name companyName outstandingBalance')
        .lean();

      const defaultSupplier = batchWithSupplier?.supplierId
        || await Supplier.findOne({ userId, isActive: { $ne: false } }).sort({ createdAt: 1 }).lean();

      const fallbackInvoice = {
        purchaseId: null,
        purchaseItemId: null,
        purchaseNumber: 'DIRECT-STOCK',
        supplierInvoiceNumber: 'INIT-STOCK-001',
        purchaseDate: product.createdAt || new Date(),
        supplierId: defaultSupplier ? defaultSupplier._id : null,
        supplierName: defaultSupplier ? defaultSupplier.name : 'Primary Supplier',
        supplierCompany: defaultSupplier ? defaultSupplier.companyName : '',
        currentOutstanding: defaultSupplier ? Number(defaultSupplier.outstandingBalance || 0) : 0,
        purchaseQuantity: Number(product.totalStock || 0),
        returnedQuantity: 0,
        availableReturnQuantity: Number(product.totalStock || 0),
        purchasePrice: Number(product.defaultPurchaseRate || 0),
      };

      return {
        product: {
          _id: product._id,
          name: product.name,
          currentStock: Number(product.totalStock || 0),
          defaultPurchaseRate: Number(product.defaultPurchaseRate || 0),
        },
        hasSingleSupplier: true,
        matchingInvoices: [fallbackInvoice],
        selectedInvoice: fallbackInvoice,
      };
    }

    // Earlier returns per purchase line, counted the same way as when a return is saved
    const earlierReturns = await PurchaseReturn.find(
      { userId, productId, purchaseItemId: { $in: purchaseItems.map((i) => i._id) } },
      'purchaseItemId quantity returnValue taxAmount'
    ).lean();
    const returnsByLine = new Map();
    for (const r of earlierReturns) {
      const key = String(r.purchaseItemId);
      if (!returnsByLine.has(key)) returnsByLine.set(key, []);
      returnsByLine.get(key).push(r);
    }

    const invoiceOptions = [];
    const uniqueSuppliers = new Set();

    for (const item of purchaseItems) {
      const purchase = item.purchaseId;
      if (!purchase) continue;

      const supplier = purchase.supplierId;
      const supplierIdStr = supplier?._id?.toString() || '';
      if (supplierIdStr) uniqueSuppliers.add(supplierIdStr);

      // The screen values a return with these and the same calculation file as the server
      const lineBasis = purchaseLineBasis(item);
      const returned = sumReturns(returnsByLine.get(String(item._id)));
      const previousReturned = returned.quantity;
      const purchasedQty = lineBasis.quantity;
      const availableReturnQty = Math.max(0, purchasedQty - previousReturned);

      invoiceOptions.push({
        purchaseId: purchase._id,
        purchaseItemId: item._id,
        purchaseNumber: purchase.purchaseNumber,
        supplierInvoiceNumber: purchase.supplierInvoiceNumber,
        purchaseDate: purchase.purchaseDate || purchase.createdAt,
        supplierId: supplier?._id || null,
        supplierName: supplier?.name || 'Unknown Supplier',
        supplierCompany: supplier?.companyName || '',
        currentOutstanding: Number(supplier?.outstandingBalance || 0),
        purchaseQuantity: purchasedQty,
        returnedQuantity: previousReturned,
        availableReturnQuantity: availableReturnQty,
        // Cost per unit after the supplier's discount, before GST
        purchasePrice: supplierReturnValue(lineBasis, returned, 0).unitCost || Number(product.defaultPurchaseRate || 0),
        lineBasis,
        returned,
        batchId: item.batchId || null,
        batchNumber: item.batchNumber || null,
      });
    }

    const hasSingleSupplier = uniqueSuppliers.size <= 1 && invoiceOptions.length === 1;
    const selectedInvoice = invoiceOptions.length > 0 ? invoiceOptions[0] : null;

    return {
      product: {
        _id: product._id,
        name: product.name,
        currentStock: Number(product.totalStock || 0),
        defaultPurchaseRate: Number(product.defaultPurchaseRate || 0),
      },
      hasSingleSupplier,
      matchingInvoices: invoiceOptions,
      selectedInvoice,
    };
  },

  /**
   * Process Supplier Return: deduct stock, update supplier balance, create ledger entries.
   */
  async processSupplierReturn(data, authUserId = null) {
    const {
      productId,
      purchaseId,
      quantity,
      reason = 'Defective batch packaging',
      notes = '',
      createdBy = 'Ramesh Kumar',
      paymentMode = 'Cash',
      refundReference = '',
    } = data;

    const userId = authUserId;
    if (!userId) {
      throw new AppError('User ID is required', HTTP_STATUS.BAD_REQUEST);
    }

    const returnQtyNum = Number(quantity);
    if (!productId) {
      throw new AppError('Product ID is required', HTTP_STATUS.BAD_REQUEST);
    }
    if (!returnQtyNum || returnQtyNum <= 0) {
      throw new AppError('Return quantity must be greater than 0', HTTP_STATUS.BAD_REQUEST);
    }

    // 1. Verify Product & Stock strictly scoped to tenant
    const product = await Product.findOne({ _id: productId, userId });
    if (!product) {
      throw new AppError('Product not found or access denied', HTTP_STATUS.NOT_FOUND);
    }

    const currentProductStock = Number(product.totalStock || 0);
    if (returnQtyNum > currentProductStock) {
      throw new AppError(
        `Return quantity (${returnQtyNum}) cannot exceed current available stock (${currentProductStock})`,
        HTTP_STATUS.BAD_REQUEST
      );
    }

    // 2. Determine Purchase & PurchaseItem (or fallback)
    let purchase = null;
    let purchaseItem = null;
    let purchasePrice = Number(product.defaultPurchaseRate || 0);
    let supplierId = null;

    if (purchaseId) {
      purchase = await Purchase.findOne({ _id: purchaseId, userId }).populate('supplierId');
      if (!purchase) {
        throw new AppError('Purchase invoice not found or does not belong to your account', HTTP_STATUS.NOT_FOUND);
      }
      supplierId = purchase.supplierId?._id || purchase.supplierId;
      // The line chosen on the screen; otherwise this product's line on the purchase
      if (data.purchaseItemId && mongoose.isValidObjectId(data.purchaseItemId)) {
        purchaseItem = await PurchaseItem.findOne({ _id: data.purchaseItemId, purchaseId, productId, userId });
      }
      if (!purchaseItem) purchaseItem = await PurchaseItem.findOne({ purchaseId, productId, userId });
    }

    // If purchase not specified, try to locate latest purchase item for this product belonging to this tenant
    if (!purchaseItem && !supplierId) {
      purchaseItem = await PurchaseItem.findOne({ productId, userId })
        .populate({ path: 'purchaseId', match: { userId }, populate: { path: 'supplierId' } })
        .sort({ createdAt: -1 });

      if (purchaseItem && purchaseItem.purchaseId) {
        purchase = purchaseItem.purchaseId;
        supplierId = purchase?.supplierId?._id || purchase?.supplierId;
      }
    }

    // Validate supplierId if explicitly provided in request body
    if (data.supplierId) {
      const explicitSupplier = await Supplier.findOne({ _id: data.supplierId, userId });
      if (!explicitSupplier) {
        throw new AppError('Supplier not found or does not belong to your account', HTTP_STATUS.NOT_FOUND);
      }
      supplierId = explicitSupplier._id;
    }

    // Fallback supplier if still null (resolve from product batches, then tenant's supplier)
    if (!supplierId) {
      const batchWithSupplier = await ProductBatch.findOne({
        productId: data.productId,
        userId,
        supplierId: { $ne: null },
      })
        .sort({ createdAt: -1 })
        .select('supplierId')
        .lean();

      if (batchWithSupplier?.supplierId) {
        supplierId = batchWithSupplier.supplierId;
      } else {
        const defaultSupplier = await Supplier.findOne({ userId, isActive: { $ne: false } }).sort({ createdAt: 1 });
        supplierId = defaultSupplier?._id;
      }
    }

    if (!supplierId) {
      throw new AppError('No supplier found for this return', HTTP_STATUS.BAD_REQUEST);
    }

    const supplier = await Supplier.findOne({ _id: supplierId, userId });
    if (!supplier) {
      throw new AppError('Supplier not found or access denied', HTTP_STATUS.NOT_FOUND);
    }

    if (purchaseItem) {
      const available = await returnableQuantity(purchaseItem, userId, null);
      if (returnQtyNum > available) {
        throw new AppError(
          `Return quantity (${returnQtyNum}) exceeds available return quantity (${Math.max(0, available)}) from invoice ${purchase?.supplierInvoiceNumber || ''}`,
          HTTP_STATUS.BAD_REQUEST
        );
      }
    }

    // Return value: the line's cost after discount plus its GST, shared by quantity
    // (same calculation as the return screen). Without a purchase line: the product's purchase rate.
    let taxAmount = 0;
    let returnValue = normalizeMoney(returnQtyNum * purchasePrice);
    if (purchaseItem) {
      const value = supplierReturnValue(
        purchaseLineBasis(purchaseItem),
        sumReturns(await earlierReturnsOf(purchaseItem._id, userId, null)),
        returnQtyNum
      );
      purchasePrice = value.unitCost || purchasePrice;
      taxAmount = value.taxAmount;
      returnValue = value.returnValue;
    }

    // Settlement Breakdown: Full Credit vs Full Refund vs Partial Refund
    const rawRefundAmount = Number(data.refundAmount) || 0;
    if (rawRefundAmount < 0) {
      throw new AppError('Refund amount cannot be negative', HTTP_STATUS.BAD_REQUEST);
    }
    if (rawRefundAmount > returnValue) {
      throw new AppError('Refund amount cannot exceed total return value', HTTP_STATUS.BAD_REQUEST);
    }

    const refundAmount = normalizeMoney(rawRefundAmount);
    let settlementType = data.settlementType;
    if (!settlementType) {
      if (refundAmount === 0) settlementType = 'CREDIT';
      else if (refundAmount >= returnValue) settlementType = 'REFUND';
      else settlementType = 'PARTIAL_REFUND';
    }

    const refundedAmount = refundAmount;
    const refundStatus = refundAmount === 0
      ? 'PENDING_REFUND'
      : (refundAmount >= returnValue ? 'REFUNDED' : 'PARTIALLY_REFUNDED');

    const creditAmount = normalizeMoney(Math.max(0, returnValue - refundAmount));

    // Determine effective return and refund dates
    const effectiveReturnDate = parseTransactionTimestamp(data.returnDate || data.date);
    const effectiveRefundDate = data.refundDate ? parseTransactionTimestamp(data.refundDate) : effectiveReturnDate;

    // Helper to identify duplicate-key error specifically on the returnNumber unique index
    const isReturnNumberDupError = (err) => {
      if (!err) return false;
      const isDupKey = err.code === 11000 || err.code === 11001 || (typeof err.message === 'string' && err.message.includes('E11000'));
      if (!isDupKey) return false;
      if (err.keyPattern && err.keyPattern.returnNumber) return true;
      if (err.keyValue && err.keyValue.returnNumber) return true;
      if (typeof err.message === 'string' && (err.message.includes('returnNumber_1') || err.message.includes('returnNumber'))) {
        return true;
      }
      return false;
    };

    // Execute atomic save operations
    const executeSave = async (session, returnNumber, initialRefundNumber, initialRefundsList) => {
      // (A) Create Purchase Return Record
      const returnDoc = new PurchaseReturn({
        userId,
        returnNumber,
        supplierId,
        purchaseId: purchase?._id || null,
        purchaseItemId: purchaseItem?._id || null,
        productId,
        batchId: purchaseItem?.batchId || null,
        quantity: returnQtyNum,
        purchasePrice,
        taxAmount,
        returnValue,
        settlementType,
        refundAmount,
        refundedAmount,
        refundStatus,
        refunds: initialRefundsList,
        paymentMode,
        refundReference,
        reason,
        notes,
        returnDate: effectiveReturnDate,
        createdBy,
      });

      if (session) await returnDoc.save({ session });
      else await returnDoc.save();

      logger.info(`✅ Created Purchase Return Record ${returnNumber} (Total: ₹${returnValue}, Refunded: ₹${refundedAmount}, Status: ${refundStatus})`);

      // (B) Re-check the limit and take the units out of stock, all inside this transaction
      if (purchaseItem) {
        const available = await returnableQuantity(purchaseItem, userId, session);
        // The return created just above already counts, so the rest must not be negative
        if (available < 0) {
          throw new AppError(`Return quantity (${returnQtyNum}) exceeds available return quantity (${Math.max(0, available + returnQtyNum)})`, HTTP_STATUS.BAD_REQUEST);
        }
      }
      const { previousStock: prevStock, currentStock: newStock } = await takeOutOfStock({
        userId, productId, batchId: purchaseItem?.batchId || null, quantity: returnQtyNum, session,
      });
      logger.info(`✅ Deducted Product Stock for '${product.name}': ${prevStock} -> ${newStock}`);

      // (C) If linked to a purchase, update purchase.returnAmount and purchase.dueAmount
      if (purchase?._id) {
        await Purchase.updateOne({ _id: purchase._id, userId }, { $inc: { returnAmount: returnValue } }, session ? { session } : {});
        await recalculatePurchasePaymentTotals(purchase._id, userId, session);
      }

      // (D) Create Supplier Ledger Entry (RETURN)
      const returnLedgerData = {
        userId,
        supplierId,
        purchaseId: purchase?._id || null,
        returnId: returnDoc._id,
        transactionType: 'RETURN',
        purchaseAmount: 0,
        paidAmount: 0,
        dueAmount: 0,
        returnAmount: returnValue,
        refundAmount: 0,
        settlementType,
        paymentMode,
        runningBalance: 0,
        referenceNumber: returnNumber,
        notes: `Supplier Return (${returnNumber}) for '${product.name}' [Qty: ${returnQtyNum} @ ₹${purchasePrice}]${notes ? ' | ' + notes : ''}`,
        date: effectiveReturnDate,
      };

      await SupplierLedger.create([returnLedgerData], session ? { session } : {});
      logger.info(`✅ Created Supplier Ledger RETURN Entry for ${returnNumber} (Credit: ₹${returnValue})`);

      // (D2) If immediate refund received, create separate REFUND transaction
      if (refundAmount > 0) {
        const refundLedgerData = {
          userId,
          supplierId,
          purchaseId: purchase?._id || null,
          returnId: returnDoc._id,
          transactionType: 'REFUND',
          purchaseAmount: 0,
          paidAmount: 0,
          dueAmount: 0,
          returnAmount: 0,
          refundAmount,
          settlementType,
          paymentMode,
          runningBalance: 0,
          referenceNumber: initialRefundNumber,
          notes: `Supplier Refund of ₹${refundAmount.toLocaleString('en-IN')} received via ${paymentMode}${refundReference ? ' (Ref: ' + refundReference + ')' : ''} for Return #${returnNumber}`,
          date: effectiveRefundDate,
        };

        await SupplierLedger.create([refundLedgerData], session ? { session } : {});
        logger.info(`✅ Created Supplier Ledger REFUND Entry for ${initialRefundNumber} (Refund: ₹${refundAmount})`);
      }

      // (E) Recalculate Supplier Balance accurately
      const newSupplierOutstanding = await supplierService.calculateSupplierBalance(supplierId, userId, session);

      // (F) Create Inventory Stock Ledger Entry (RETURN audit)
      const stockLedgerData = {
        userId,
        transactionType: 'PURCHASE_RETURN',
        referenceId: returnDoc._id,
        referenceNumber: returnNumber,
        productId,
        supplierId: supplier._id,
        batchId: purchaseItem?.batchId || null,
        batchNumber: purchaseItem?.batchNumber || '',
        quantity: -returnQtyNum,
        purchaseRate: purchasePrice,
        previousStock: prevStock,
        currentStock: newStock,
        reason: reason || 'Supplier return',
        notes: notes || '',
        createdBy,
        timestamp: new Date(),
      };

      await StockLedger.create([stockLedgerData], session ? { session } : {});
      logger.info(`✅ Created Inventory Stock Ledger Audit Entry`);

      return {
        returnRecord: returnDoc,
        returnNumber,
        returnValue,
        refundAmount,
        refundedAmount,
        refundStatus,
        creditAmount,
        settlementType,
        paymentMode,
        previousStock: prevStock,
        currentStock: newStock,
        newOutstanding: newSupplierOutstanding,
        supplierName: supplier.name,
        productName: product.name,
      };
    };

    const MAX_RETRIES = 3;
    let lastError = null;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
      let session = null;
      try {
        const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
        return await withRetriedTransaction(async (txn) => {
          const returnNumber = await generateNextReturnNumber(userId, txn, attempt > 1);
          const initialRefundNumber = refundAmount > 0 ? `REF-${returnNumber.slice(4)}` : '';
          const initialRefundsList = refundAmount > 0 ? [{
            refundNumber: initialRefundNumber,
            amount: refundAmount,
            paymentMode,
            referenceNumber: refundReference,
            notes: notes ? `Initial Refund: ${notes}` : 'Refund at return creation',
            date: effectiveRefundDate,
            createdAt: new Date(),
          }] : [];
          return executeSave(txn, returnNumber, initialRefundNumber, initialRefundsList);
        });
      } catch (err) {
        lastError = err;
        if (session) {
          try { await session.abortTransaction(); } catch (abortErr) { logger.debug(`Session abort failed: ${abortErr.message}`); }
          try { session.endSession(); } catch (endErr) { logger.debug(`Session end failed: ${endErr.message}`); }
          session = null;
        }
        if (isReturnNumberDupError(err) && attempt < MAX_RETRIES) {
          logger.warn(`⚠️ Duplicate returnNumber collision detected on attempt ${attempt}. Retrying with new sequence number...`);
          continue;
        }
        throw err;
      }
    }

    throw lastError;
  },

  /**
   * Record a Supplier Refund for an existing Return record (full or partial).
   */
  async recordSupplierRefund(returnId, refundData, userId) {
    if (!userId) throw new AppError('User ID is required', HTTP_STATUS.BAD_REQUEST);
    if (!returnId || !mongoose.Types.ObjectId.isValid(returnId)) {
      throw new AppError('Invalid Return ID format', HTTP_STATUS.BAD_REQUEST);
    }

    const returnDoc = await PurchaseReturn.findOne({ _id: returnId, userId }).populate('supplierId').populate('productId');
    if (!returnDoc) {
      throw new AppError('Purchase Return record not found', HTTP_STATUS.NOT_FOUND);
    }

    const amount = roundPaise(Number(refundData.amount));
    if (!(amount > 0)) {
      throw new AppError('Refund amount must be greater than zero', HTTP_STATUS.BAD_REQUEST);
    }

    // Check if supplier credit from this return was already utilized in subsequent purchases
    const supplierId = returnDoc.supplierId?._id || returnDoc.supplierId;
    const [allSupplierReturns, allSupplierPurchases] = await Promise.all([
      PurchaseReturn.find({ supplierId, userId }).sort({ returnDate: 1, createdAt: 1 }).lean(),
      Purchase.find({ supplierId, userId, advanceUsed: { $gt: 0 } }).sort({ purchaseDate: 1, createdAt: 1 }).lean(),
    ]);

    let totalAdvanceConsumed = allSupplierPurchases.reduce((acc, p) => acc + (Number(p.advanceUsed) || 0), 0);

    let creditUsedForThisReturn = 0;
    for (const ret of allSupplierReturns) {
      const unrefundedOnRet = Math.max(0, (Number(ret.returnValue) || 0) - (Number(ret.refundedAmount) || 0));
      const used = Math.min(unrefundedOnRet, totalAdvanceConsumed);
      totalAdvanceConsumed = Math.max(0, totalAdvanceConsumed - used);

      if (ret._id.toString() === returnDoc._id.toString()) {
        creditUsedForThisReturn = used;
        break;
      }
    }

    const unrefundedCredit = normalizeMoney(Math.max(0, returnDoc.returnValue - Number(returnDoc.refundedAmount || 0) - creditUsedForThisReturn));

    if (unrefundedCredit <= 0) {
      if (creditUsedForThisReturn > 0) {
        throw new AppError('Supplier credit already used — refund not available', HTTP_STATUS.BAD_REQUEST);
      }
      throw new AppError('This return has already been fully refunded', HTTP_STATUS.BAD_REQUEST);
    }

    if (amount > unrefundedCredit) {
      throw new AppError(
        `Refund amount (₹${amount}) exceeds remaining available return credit (₹${unrefundedCredit})`,
        HTTP_STATUS.BAD_REQUEST
      );
    }

    const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
    const refundCount = (returnDoc.refunds || []).length + 1;
    const refundNumber = `REF-${dateStr}-${returnDoc.returnNumber.slice(-5)}-${refundCount}`;

    const newRefundedTotal = normalizeMoney(Number(returnDoc.refundedAmount || 0) + amount);
    const newRefundStatus = newRefundedTotal >= returnDoc.returnValue ? 'REFUNDED' : 'PARTIALLY_REFUNDED';

    const effectiveRefundDate = parseTransactionTimestamp(refundData.date);

    const refundEntry = {
      refundNumber,
      amount,
      paymentMode: refundData.paymentMode || 'Cash',
      referenceNumber: refundData.referenceNumber || '',
      notes: refundData.notes || '',
      date: effectiveRefundDate,
      createdAt: new Date(),
    };
    const supplierRef = returnDoc.supplierId?._id || returnDoc.supplierId;
    const updatedBalance = await withRetriedTransaction(async (session) => {
      const opt = session ? { session } : {};
      const heldBySupplier = Math.max(0, -(await supplierService.calculateSupplierBalance(supplierRef, userId, session)));
      if (amount > heldBySupplier) {
        throw new AppError(
          heldBySupplier > 0
            ? `Refund amount (₹${amount}) exceeds the ₹${heldBySupplier} the supplier holds for you`
            : 'The return already reduced what you owe this supplier; there is nothing to refund',
          HTTP_STATUS.BAD_REQUEST
        );
      }
      const updated = await PurchaseReturn.findOneAndUpdate(
        { _id: returnDoc._id, userId, refundedAmount: Number(returnDoc.refundedAmount || 0) },
        {
          $set: { refundedAmount: newRefundedTotal, refundAmount: newRefundedTotal, refundStatus: newRefundStatus },
          $push: { refunds: refundEntry },
        },
        { ...opt, returnDocument: 'after' }
      );
      if (!updated) {
        throw new AppError('This return was changed at the same time. Please check and try again.', HTTP_STATUS.CONFLICT);
      }
      await SupplierLedger.create([{
        userId,
        supplierId: supplierRef,
        purchaseId: returnDoc.purchaseId || null,
        returnId: returnDoc._id,
        transactionType: 'REFUND',
        purchaseAmount: 0,
        paidAmount: 0,
        dueAmount: 0,
        returnAmount: 0,
        refundAmount: amount,
        settlementType: returnDoc.settlementType,
        paymentMode: refundData.paymentMode || 'Cash',
        runningBalance: 0,
        referenceNumber: refundNumber,
        notes: `Supplier Refund of ₹${amount.toLocaleString('en-IN')} received via ${refundData.paymentMode || 'Cash'}${refundData.referenceNumber ? ' (Ref: ' + refundData.referenceNumber + ')' : ''} for Return #${returnDoc.returnNumber}`,
        date: effectiveRefundDate,
      }], opt);
      return await supplierService.calculateSupplierBalance(supplierRef, userId, session);
    });
    logger.info(`✅ Recorded Supplier Refund #${refundNumber} for Return #${returnDoc.returnNumber}: ₹${amount}`);

    return {
      success: true,
      message: `Supplier refund of ₹${amount.toLocaleString('en-IN')} recorded successfully`,
      refundNumber,
      refundedAmount: newRefundedTotal,
      unrefundedCredit: normalizeMoney(returnDoc.returnValue - newRefundedTotal),
      refundStatus: newRefundStatus,
      updatedSupplierBalance: updatedBalance,
      returnDoc,
    };
  },

  /**
   * Update / Edit a Supplier Return record safely and recalculate stock and ledger.
   */
  async updateSupplierReturn(returnId, updateData, userId) {
    if (!userId) throw new AppError('User ID is required', HTTP_STATUS.BAD_REQUEST);
    if (!returnId || !mongoose.Types.ObjectId.isValid(returnId)) {
      throw new AppError('Invalid Return ID format', HTTP_STATUS.BAD_REQUEST);
    }

    const returnDoc = await PurchaseReturn.findOne({ _id: returnId, userId }).populate('productId');
    if (!returnDoc) {
      throw new AppError('Purchase Return record not found', HTTP_STATUS.NOT_FOUND);
    }

    const oldQty = Number(returnDoc.quantity) || 0;
    const newQty = updateData.quantity !== undefined ? Number(updateData.quantity) : oldQty;
    const oldPrice = Number(returnDoc.purchasePrice) || 0;
    const newPrice = updateData.purchasePrice !== undefined ? Number(updateData.purchasePrice) : oldPrice;

    if (newQty <= 0) {
      throw new AppError('Return quantity must be greater than zero', HTTP_STATUS.BAD_REQUEST);
    }

    if (!Number.isFinite(newQty) || !Number.isFinite(newPrice) || newPrice < 0) {
      throw new AppError('Return quantity and price must be valid numbers', HTTP_STATUS.BAD_REQUEST);
    }
    // A return of a purchase line is valued like a new one (same calculation as the screen),
    // unless the price is changed by hand; then GST keeps the same amount per unit.
    const linkedItem = returnDoc.purchaseItemId && newPrice === oldPrice
      ? await PurchaseItem.findOne({ _id: returnDoc.purchaseItemId, userId }).lean()
      : null;
    let newTax;
    let newReturnValue;
    if (linkedItem) {
      const value = supplierReturnValue(
        purchaseLineBasis(linkedItem),
        sumReturns(await earlierReturnsOf(linkedItem._id, userId, null, returnDoc._id)),
        newQty
      );
      newTax = value.taxAmount;
      newReturnValue = value.returnValue;
    } else {
      const oldTax = Number(returnDoc.taxAmount) || 0;
      newTax = oldQty > 0 && oldTax > 0 ? fromPaise(sharePaise(toPaise(oldTax), newQty, oldQty)) : 0;
      newReturnValue = normalizeMoney(newQty * newPrice + newTax);
    }
    const refundedAlready = Number(returnDoc.refundedAmount || 0);

    if (newReturnValue < refundedAlready) {
      throw new AppError(
        `Cannot reduce return value to ₹${newReturnValue} because ₹${refundedAlready} has already been refunded to bank/cash. Reverse refunds first.`,
        HTTP_STATUS.BAD_REQUEST
      );
    }

    // Check credit usage in purchases
    const supplierId = returnDoc.supplierId?._id || returnDoc.supplierId;
    const [allSupplierReturns, allSupplierPurchases] = await Promise.all([
      PurchaseReturn.find({ supplierId, userId }).sort({ returnDate: 1, createdAt: 1 }).lean(),
      Purchase.find({ supplierId, userId, advanceUsed: { $gt: 0 } }).sort({ purchaseDate: 1, createdAt: 1 }).lean(),
    ]);

    let totalAdvanceConsumed = allSupplierPurchases.reduce((acc, p) => acc + (Number(p.advanceUsed) || 0), 0);
    let creditUsedForThisReturn = 0;
    for (const ret of allSupplierReturns) {
      const unrefundedOnRet = Math.max(0, (Number(ret.returnValue) || 0) - (Number(ret.refundedAmount) || 0));
      const used = Math.min(unrefundedOnRet, totalAdvanceConsumed);
      totalAdvanceConsumed = Math.max(0, totalAdvanceConsumed - used);

      if (ret._id.toString() === returnDoc._id.toString()) {
        creditUsedForThisReturn = used;
        break;
      }
    }

    if (newReturnValue < creditUsedForThisReturn) {
      throw new AppError(
        `Cannot reduce return value to ₹${newReturnValue} because ₹${creditUsedForThisReturn} has already been utilized as advance in subsequent purchases.`,
        HTTP_STATUS.BAD_REQUEST
      );
    }

    const productRef = returnDoc.productId?._id || returnDoc.productId;
    const updatedBalance = await withRetriedTransaction(async (session) => {
      const opt = session ? { session } : {};
      const fresh = await PurchaseReturn.findOne({ _id: returnDoc._id, userId }, null, opt);
      const deltaQty = newQty - Number(fresh.quantity || 0);
      if (fresh.purchaseItemId && deltaQty > 0) {
        const purchaseItem = await PurchaseItem.findOne({ _id: fresh.purchaseItemId, userId }, null, opt);
        const available = purchaseItem ? await returnableQuantity(purchaseItem, userId, session, fresh._id) : Infinity;
        if (newQty > available) {
          throw new AppError(`Return quantity (${newQty}) exceeds available return quantity (${Math.max(0, available)}) from the purchase`, HTTP_STATUS.BAD_REQUEST);
        }
      }
      if (deltaQty > 0) {
        await takeOutOfStock({ userId, productId: productRef, batchId: fresh.batchId || null, quantity: deltaQty, session });
      } else if (deltaQty < 0) {
        await putBackInStock({ userId, productId: productRef, batchId: fresh.batchId || null, quantity: -deltaQty, session });
      }
      if (deltaQty !== 0) {
        await StockLedger.create([{
          userId,
          transactionType: 'PURCHASE_RETURN',
          referenceId: fresh._id,
          referenceNumber: fresh.returnNumber,
          productId: productRef,
          supplierId: fresh.supplierId,
          batchId: fresh.batchId || null,
          quantity: -deltaQty,
          purchaseRate: newPrice,
          reason: `Return ${fresh.returnNumber} edited: quantity ${fresh.quantity} → ${newQty}`,
          createdBy: 'System (Return Edit)',
          timestamp: new Date(),
        }], opt);
      }

      fresh.quantity = newQty;
      fresh.purchasePrice = newPrice;
      fresh.taxAmount = newTax;
      fresh.returnValue = newReturnValue;
      if (updateData.reason) fresh.reason = updateData.reason;
      if (updateData.notes !== undefined) fresh.notes = updateData.notes;
      fresh.refundStatus = refundedAlready === 0
        ? 'PENDING_REFUND'
        : (refundedAlready >= newReturnValue ? 'REFUNDED' : 'PARTIALLY_REFUNDED');
      await fresh.save(opt);
      Object.assign(returnDoc, { quantity: newQty, purchasePrice: newPrice, taxAmount: newTax, returnValue: newReturnValue, refundStatus: fresh.refundStatus, reason: fresh.reason, notes: fresh.notes });

      await SupplierLedger.updateOne(
        { userId, returnId: fresh._id, transactionType: 'RETURN' },
        {
          returnAmount: newReturnValue,
          notes: `Supplier Return (${fresh.returnNumber}) for '${returnDoc.productId?.name || 'Product'}' [Qty: ${newQty} @ ₹${newPrice}]${fresh.notes ? ' | ' + fresh.notes : ''}`,
        },
        opt
      );

      if (fresh.purchaseId) {
        const allReturnsForPurchase = await PurchaseReturn.find({ userId, purchaseId: fresh.purchaseId }, 'returnValue', opt).lean();
        const totalPurchaseReturns = allReturnsForPurchase.reduce((sum, ret) => sum + Number(ret.returnValue || 0), 0);
        await Purchase.updateOne({ _id: fresh.purchaseId, userId }, { $set: { returnAmount: normalizeMoney(totalPurchaseReturns) } }, opt);
        await recalculatePurchasePaymentTotals(fresh.purchaseId, userId, session);
      }
      return await supplierService.calculateSupplierBalance(fresh.supplierId, userId, session);
    });

    return {
      success: true,
      message: 'Supplier return updated successfully',
      returnDoc,
      updatedBalance,
    };
  },

  /**
   * Get single Return details by ID
   */
  async getReturnById(id, userId) {
    if (!userId) throw new AppError('User ID is required', HTTP_STATUS.BAD_REQUEST);
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError('Invalid Return ID format', HTTP_STATUS.BAD_REQUEST);
    }

    const returnDoc = await PurchaseReturn.findOne({ _id: id, userId })
      .populate('productId', 'name brandId categoryId defaultPurchaseRate totalStock')
      .populate('supplierId', 'name companyName mobile outstandingBalance address gstin')
      .populate('purchaseId', 'purchaseNumber supplierInvoiceNumber purchaseDate totalInvoiceAmount paidAmount dueAmount')
      .lean();

    if (!returnDoc) {
      throw new AppError('Purchase Return record not found', HTTP_STATUS.NOT_FOUND);
    }

    return returnDoc;
  },

  /**
   * Get all supplier returns audit history
   */
  async getAllReturns(userId) {
    if (!userId) {
      throw new AppError('User ID is required', HTTP_STATUS.BAD_REQUEST);
    }
    const returns = await PurchaseReturn.find({ userId })
      .populate('productId', 'name brandId categoryId')
      .populate('supplierId', 'name companyName mobile outstandingBalance')
      .populate('purchaseId', 'purchaseNumber supplierInvoiceNumber purchaseDate')
      .sort({ returnDate: -1, createdAt: -1 })
      .lean();

    return returns;
  },
};

