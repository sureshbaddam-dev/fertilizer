import mongoose from 'mongoose';
import { purchaseRepository } from '../repositories/purchase.repository.js';
import { productRepository } from '../../products/repositories/product.repository.js';
import { SupplierLedger } from '../../suppliers/models/supplierLedger.model.js';
import { Supplier } from '../../suppliers/models/supplier.model.js';
import { Product } from '../../products/models/product.model.js';
import { ProductBatch } from '../../products/models/productBatch.model.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { logger } from '../../../config/logger.config.js';
import { isConfigured } from '../../../utils/pricingUtils.js';
import { roundPaise, formatAmount } from '../../../utils/money.js';
import { withRetriedTransaction } from '../../../utils/transaction.utils.js';
import { calculatePurchaseTotals, readPurchaseGstRate, allocatePurchasePayment } from '../purchaseCalculation.js';
import { supplierService } from '../../suppliers/services/supplier.service.js';
import { Purchase } from '../models/purchase.model.js';
import { InvoiceCounter } from '../../sales/models/invoiceCounter.model.js';
import { parseTransactionTimestamp } from '../../../utils/dateUtils.js';
import { generateNextBatchNumber, normalizeBatchNumber, findActiveBatchByNumber, MAX_BATCH_NUMBER_LENGTH } from '../../products/services/product.service.js';
import { createSafeSearchRegex } from '../../../utils/regex.utils.js';

/**
 * Next purchase number of a shop, PUR-<date>-<serial>. The serial is one gap-free series per shop.
 * Incrementing it inside the purchase's transaction makes simultaneous purchases of a shop wait for each other.
 */
export async function generateNextPurchaseNumber(userId, session = null) {
  const opt = session ? { session } : {};
  const key = { userId, prefix: 'PUR', period: 'ALL' };
  let counter = await InvoiceCounter.findOneAndUpdate(key, { $inc: { seq: 1 } }, { ...opt, returnDocument: 'after' });
  if (!counter) {
    // First purchase since numbering moved to the counter: continue after the highest existing serial
    const [highest] = await Purchase.aggregate([
      { $match: { userId: new mongoose.Types.ObjectId(String(userId)), purchaseNumber: { $regex: /^PUR-\d{8}-\d+$/ } } },
      { $project: { serial: { $toInt: { $arrayElemAt: [{ $split: ['$purchaseNumber', '-'] }, 2] } } } },
      { $group: { _id: null, max: { $max: '$serial' } } },
    ]).session(session);
    [counter] = await InvoiceCounter.create([{ ...key, seq: (highest?.max || 0) + 1 }], opt);
  }
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `PUR-${dateStr}-${String(counter.seq).padStart(5, '0')}`;
}

export const purchaseService = {
  async getAllPurchases(query = {}, userId) {
    if (!userId) throw new Error('userId is required');
    const filter = { userId };
    if (query.search) {
      const searchRegex = createSafeSearchRegex(query.search, 'i', 100, 'Search query');
      if (searchRegex) {
        filter.$or = [
          { purchaseNumber: searchRegex },
          { supplierInvoiceNumber: searchRegex },
        ];
      }
    }
    if (query.supplierId) filter.supplierId = query.supplierId;

    // Paged: at most 200 purchases per request (the list used to return every purchase of the shop)
    const page = Math.max(1, parseInt(query.page || 1, 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(query.limit || 50, 10) || 50));
    const sort = { createdAt: -1 };
    const [purchases, total] = await Promise.all([
      purchaseRepository.findAll(filter, { sort, skip: (page - 1) * limit, limit }),
      purchaseRepository.count(filter),
    ]);

    return { purchases, total, page, limit, totalPages: Math.ceil(total / limit) || 1 };
  },

  async getPurchaseById(id, userId) {
    if (!userId) throw new Error('userId is required');
    const data = await purchaseRepository.findByIdPopulated(id, userId);
    if (!data) {
      throw new AppError('Purchase record not found', HTTP_STATUS.NOT_FOUND);
    }
    return data;
  },

  async createPurchase(data, userId) {
    if (!userId) throw new Error('userId is required');
    const {
      supplierId,
      supplierInvoiceNumber,
      purchaseDate,
      dueDate,
      notes,
      items = [],
      createdBy = 'Shop',
      gstType = 'CGST_SGST',
      ratesIncludeGst = false,
    } = data;
    if (!['CGST_SGST', 'IGST'].includes(gstType)) {
      throw new AppError('GST type must be CGST_SGST or IGST', HTTP_STATUS.BAD_REQUEST);
    }

    if (!supplierId || !mongoose.isValidObjectId(supplierId)) {
      throw new AppError('Supplier is required', HTTP_STATUS.BAD_REQUEST);
    }
    if (!(await Supplier.exists({ _id: supplierId, userId }))) {
      throw new AppError('Selected Supplier not found or access denied', HTTP_STATUS.BAD_REQUEST);
    }
    if (!Array.isArray(items) || items.length === 0) {
      throw new AppError('Purchase must contain at least one product item', HTTP_STATUS.BAD_REQUEST);
    }
    const paidAmount = data.paidAmount === undefined || data.paidAmount === null || data.paidAmount === '' ? 0 : Number(data.paidAmount);
    if (!Number.isFinite(paidAmount) || paidAmount < 0) {
      throw new AppError('Paid amount must be zero or more', HTTP_STATUS.BAD_REQUEST);
    }

    // Every line must name one of this shop's products, with a real quantity and price
    const productsById = new Map();
    const lineBatchNumbers = []; // supplier / manufacturer batch number per line, '' = generate one
    const lineDates = [];
    const batchesInBill = new Map();
    for (const item of items) {
      if (!item?.productId || !mongoose.isValidObjectId(item.productId)) {
        throw new AppError('Each purchase line needs a product', HTTP_STATUS.BAD_REQUEST);
      }
      const product = productsById.get(String(item.productId))
        || await Product.findOne({ _id: item.productId, userId }).populate('defaultUnitId', 'allowDecimals shortName').lean();
      if (!product) {
        throw new AppError(`Product not found or access denied: '${item.productName || item.productId}'`, HTTP_STATUS.BAD_REQUEST);
      }
      productsById.set(String(item.productId), product);
      const quantity = Number(item.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0) {
        throw new AppError(`Quantity for "${product.name}" must be more than zero`, HTTP_STATUS.BAD_REQUEST);
      }
      if (!Number.isInteger(quantity) && !product.defaultUnitId?.allowDecimals) {
        throw new AppError(`"${product.name}" is counted in whole ${product.defaultUnitId?.shortName || 'units'}`, HTTP_STATUS.BAD_REQUEST);
      }
      const rate = Number(item.purchaseRate ?? item.unitPrice ?? 0);
      if (!Number.isFinite(rate) || rate < 0) {
        throw new AppError(`Purchase rate for "${product.name}" cannot be negative`, HTTP_STATUS.BAD_REQUEST);
      }
      const discount = Number(item.discount ?? 0);
      const isAmount = ['amount', '₹'].includes(String(item.discountType || '').toLowerCase());
      if (!Number.isFinite(discount) || discount < 0 || (!isAmount && discount > 100)) {
        throw new AppError(`Discount for "${product.name}" must be between 0 and ${isAmount ? 'the line amount' : '100%'}`, HTTP_STATUS.BAD_REQUEST);
      }
      if (Number.isNaN(readPurchaseGstRate(item))) {
        throw new AppError(`Purchase GST rate for "${product.name}" is not a valid GST rate`, HTTP_STATUS.BAD_REQUEST);
      }

      // Each line becomes its own batch. A batch number may appear only once per product in a bill.
      const batchNumber = normalizeBatchNumber(item.batchNumber);
      if (batchNumber.length > MAX_BATCH_NUMBER_LENGTH) {
        throw new AppError(`Batch number for "${product.name}" is too long (at most ${MAX_BATCH_NUMBER_LENGTH} characters)`, HTTP_STATUS.BAD_REQUEST);
      }
      if (batchNumber) {
        const key = `${item.productId}|${batchNumber.toUpperCase()}`;
        if (batchesInBill.has(key)) {
          throw new AppError(
            `Batch "${batchNumber}" of "${product.name}" is entered on two lines. Put the whole quantity of one batch on one line.`,
            HTTP_STATUS.BAD_REQUEST
          );
        }
        batchesInBill.set(key, true);
      }
      lineBatchNumbers.push(batchNumber);

      const parseDate = (value, label) => {
        if (value === undefined || value === null || value === '') return undefined;
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) {
          throw new AppError(`${label} for "${product.name}" is not a valid date`, HTTP_STATUS.BAD_REQUEST);
        }
        return date;
      };
      const mfgDate = parseDate(item.mfgDate, 'Manufacturing date');
      const expiryDate = parseDate(item.expiryDate, 'Expiry date');
      if (mfgDate && expiryDate && expiryDate < mfgDate) {
        throw new AppError(`Expiry date for "${product.name}" is before its manufacturing date`, HTTP_STATUS.BAD_REQUEST);
      }
      lineDates.push({ mfgDate, expiryDate });
    }

    const totals = calculatePurchaseTotals(items, { gstType, ratesIncludeGst: ratesIncludeGst === true || ratesIncludeGst === 'true' });
    const { totalInvoiceAmount } = totals;
    const paid = roundPaise(paidAmount);

    // Number, stock, ledger and balance are saved together. A purchase saved at the same time by
    // someone else makes MongoDB undo and repeat this one, so every value below is read fresh.
    return await withRetriedTransaction(async (session) => {
      const opt = session ? { session } : {};
      const purchaseNumber = await generateNextPurchaseNumber(userId, session);
      const effectiveInvoiceNumber = (supplierInvoiceNumber || '').toString().trim() || purchaseNumber;

      const prevSupplierBalance = roundPaise(await supplierService.calculateSupplierBalance(supplierId, userId, session));
      // The same rule as the purchase screen: an advance held by the supplier is used first;
      // money paid now settles older dues first, then this bill. Read fresh inside the transaction.
      const allocation = allocatePurchasePayment({ totalInvoiceAmount, supplierBalance: prevSupplierBalance, paidAmount: paid });
      if (allocation.isOverpaid) {
        const owedParts = allocation.previousDue > 0
          ? `this bill ₹${formatAmount(allocation.payableNow)} + earlier dues ₹${formatAmount(allocation.previousDue)}`
          : `this bill ₹${formatAmount(allocation.payableNow)}`;
        throw new AppError(
          `Paid amount ₹${formatAmount(paid)} is more than the ₹${formatAmount(allocation.maxPayable)} owed to this supplier (${owedParts}). `
            + 'To give the supplier an advance, record a separate supplier payment.',
          HTTP_STATUS.BAD_REQUEST
        );
      }
      const { advanceUsed, towardBill: paidTowardPurchase, billDue: dueAmount } = allocation;
      const purchaseDateValue = parseTransactionTimestamp(purchaseDate);

      const newPurchase = await purchaseRepository.createPurchase({
        userId,
        purchaseNumber,
        supplierId,
        supplierInvoiceNumber: effectiveInvoiceNumber,
        purchaseDate: purchaseDateValue,
        dueDate: dueDate ? new Date(dueDate) : undefined,
        subtotal: totals.subtotal,
        discountAmount: totals.discountAmount,
        taxAmount: totals.taxAmount,
        taxableAmount: totals.taxableAmount,
        cgstAmount: totals.cgstAmount,
        sgstAmount: totals.sgstAmount,
        igstAmount: totals.igstAmount,
        gstType: totals.gstType,
        ratesIncludeGst: totals.ratesIncludeGst,
        gstBreakdown: totals.gstBreakdown,
        totalInvoiceAmount,
        advanceUsed,
        paidAmount: paid,
        initialPaidTowardPurchase: paidTowardPurchase,
        dueAmount,
        notes,
        createdBy,
      }, session);

      const createdItems = [];
      for (const [index, item] of items.entries()) {
        const line = totals.lines[index];
        const product = productsById.get(String(item.productId));
        const itemMrp = roundPaise(item.mrp || 0);
        const itemSellingPrice = roundPaise(item.sellingPrice || 0);

        let batchNumber = lineBatchNumbers[index];
        if (batchNumber) {
          // A supplier batch number that this product already has would make two batches look like one
          const existing = await findActiveBatchByNumber({ userId, productId: item.productId, batchNumber, session });
          if (existing) {
            throw new AppError(
              `"${product.name}" already has a batch "${existing.batchNumber}". Every delivery is kept as its own batch: `
                + 'enter the batch number printed for this delivery, or leave it blank to get a new number.',
              HTTP_STATUS.CONFLICT
            );
          }
        } else {
          // Next number of the shop's series (e.g. AB26121), unique across all its products
          batchNumber = await generateNextBatchNumber(userId, session);
        }
        const { mfgDate, expiryDate } = lineDates[index];

        // The batch keeps the real cost per unit after the supplier's discount. Its selling GST and
        // discount come from the product unless the line states them explicitly.
        const [batchRecord] = await ProductBatch.create([{
          userId,
          productId: item.productId,
          productName: product.name,
          purchaseId: newPurchase._id,
          supplierId,
          batchNumber,
          mfgDate,
          expiryDate,
          purchaseRate: line.netUnitCost,
          mrp: itemMrp,
          sellingPrice: itemSellingPrice,
          gstRate: isConfigured(item.gstRate) ? Number(item.gstRate) : (isConfigured(item.gstPercent) ? Number(item.gstPercent) : null),
          discount: isConfigured(item.sellingDiscount) ? Number(item.sellingDiscount) : null,
          discountType: isConfigured(item.sellingDiscount) ? (item.sellingDiscountType || 'Percentage') : null,
          initialQuantity: line.quantity,
          currentStock: line.quantity,
          isActive: true,
          isDeleted: false,
        }], opt);

        createdItems.push(await purchaseRepository.createPurchaseItem({
          userId,
          purchaseId: newPurchase._id,
          productId: item.productId,
          productCode: item.productCode || product.code || '',
          productName: item.productName || product.name || '',
          brandName: item.brandName || '',
          categoryName: item.categoryName || '',
          unitName: item.unitName || product.defaultUnitId?.shortName || 'Unit',
          hsnCode: item.hsnCode || product.hsnCode || '',
          batchId: batchRecord._id,
          batchNumber: batchRecord.batchNumber,
          mfgDate,
          expiryDate,
          quantity: line.quantity,
          purchaseRate: line.purchaseRate,
          mrp: itemMrp,
          sellingPrice: itemSellingPrice,
          discountPercent: line.discountPercent,
          discountAmount: line.discountAmount,
          // The GST rate on the supplier's bill (0 when the line only states a GST amount)
          gstPercent: line.gstPercent,
          cgstAmount: line.cgstAmount,
          sgstAmount: line.sgstAmount,
          igstAmount: line.igstAmount,
          taxAmount: line.taxAmount,
          taxableAmount: line.taxableAmount,
          lineTotal: line.lineTotal,
          totalAmount: line.totalAmount,
          isDeleted: false,
        }, session));

        const extraUpdates = {};
        if (!product.defaultPurchaseRate) {
          extraUpdates.defaultPurchaseRate = line.purchaseRate;
          extraUpdates.purchasePrice = line.purchaseRate;
        }
        if (!product.defaultSellingPrice && itemSellingPrice > 0) {
          extraUpdates.defaultSellingPrice = itemSellingPrice;
          extraUpdates.sellingPrice = itemSellingPrice;
        }
        if (!product.defaultMrp && itemMrp > 0) {
          extraUpdates.defaultMrp = itemMrp;
          extraUpdates.mrp = itemMrp;
        }
        const updatedProduct = await productRepository.incrementStock(item.productId, line.quantity, session, userId, extraUpdates);
        await purchaseRepository.createStockLedger({
          userId,
          transactionType: 'PURCHASE',
          referenceId: newPurchase._id,
          referenceNumber: purchaseNumber,
          productId: item.productId,
          batchId: batchRecord._id,
          batchNumber: batchRecord.batchNumber,
          quantity: line.quantity,
          purchaseRate: line.netUnitCost,
          sellingPrice: itemSellingPrice,
          previousStock: roundPaise(Number(updatedProduct.totalStock) - line.quantity),
          currentStock: updatedProduct.totalStock,
          createdBy,
          timestamp: purchaseDateValue,
          isDeleted: false,
        }, session);
      }

      const [purchaseLedgerEntry] = await SupplierLedger.create([{
        userId,
        supplierId,
        purchaseId: newPurchase._id,
        transactionType: 'PURCHASE',
        purchaseAmount: totalInvoiceAmount,
        advanceUsed,
        paidAmount: paid,
        dueAmount,
        runningBalance: 0,
        referenceNumber: purchaseNumber,
        notes: advanceUsed > 0
          ? `Purchase Invoice #${effectiveInvoiceNumber} (Advance Adjusted: ₹${advanceUsed.toLocaleString('en-IN')})`
          : `Purchase Invoice #${effectiveInvoiceNumber}`,
        date: purchaseDateValue,
        isDeleted: false,
      }], opt);
      await supplierService.calculateSupplierBalance(supplierId, userId, session);

      return { purchase: newPurchase, items: createdItems, ledgerEntries: [purchaseLedgerEntry] };
    });
  },

  /**
   * Deletes a purchase that has not been used yet: every unit it brought in must still be in stock.
   * Stock history is kept; reversal entries are added. Payments made against the purchase stay
   * recorded and become money the supplier holds for the shop.
   */
  async deletePurchase(id, userId, confirmation) {
    return await this.softDeletePurchase(id, userId, confirmation);
  },

  async softDeletePurchase(id, userId, confirmation = '') {
    if (!userId) throw new Error('userId is required');
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError('Invalid Purchase ID format', HTTP_STATUS.BAD_REQUEST);
    }
    if (String(confirmation ?? '').trim() !== 'DELETE') {
      throw new AppError('Invalid confirmation text. Must type DELETE exactly.', HTTP_STATUS.BAD_REQUEST);
    }
    const { PurchaseItem } = await import('../models/purchaseItem.model.js');
    const { PurchaseReturn } = await import('../models/purchaseReturn.model.js');
    const { StockLedger } = await import('../models/stockLedger.model.js');
    const { SalesInvoice } = await import('../../sales/models/salesInvoice.model.js');

    const purchase = await withRetriedTransaction(async (session) => {
      const opt = session ? { session } : {};
      const found = await Purchase.findOne({ _id: id, userId, isDeleted: { $ne: true } }, null, opt);
      if (!found) {
        throw new AppError('Purchase record not found or already deleted', HTTP_STATUS.NOT_FOUND);
      }
      if (await PurchaseReturn.exists({ userId, purchaseId: found._id }).session(session)) {
        throw new AppError('Cannot delete a purchase that has supplier returns. Reverse the returns first.', HTTP_STATUS.BAD_REQUEST);
      }

      const batches = await ProductBatch.find({ userId, purchaseId: found._id, isDeleted: { $ne: true } }, null, opt);
      for (const batch of batches) {
        const sold = Number(batch.initialQuantity || 0) - Number(batch.currentStock || 0);
        if (sold > 0) {
          throw new AppError(
            `Cannot delete purchase invoice. Product batch '${batch.batchNumber}' created by this purchase has already participated in sales/consumption (${sold} units sold). Reverse sales invoices first.`,
            HTTP_STATUS.BAD_REQUEST
          );
        }
        const activeSale = await SalesInvoice.findOne(
          { userId, 'items.batchAllocations.batchId': batch._id, status: { $ne: 'Cancelled' }, isDeleted: { $ne: true } },
          'invoiceNumber',
          opt
        ).lean();
        if (activeSale) {
          throw new AppError(
            `Cannot delete purchase invoice. Product batch '${batch.batchNumber}' is referenced in Sales Invoice #${activeSale.invoiceNumber}. Reverse sales invoices first.`,
            HTTP_STATUS.BAD_REQUEST
          );
        }
      }

      const now = new Date();
      for (const batch of batches) {
        const quantity = Number(batch.currentStock || 0);
        const product = await Product.findOneAndUpdate(
          { _id: batch.productId, userId, totalStock: { $gte: quantity } },
          { $inc: { totalStock: -quantity } },
          { ...opt, returnDocument: 'after' }
        );
        if (!product) {
          throw new AppError(`Stock of the product in batch '${batch.batchNumber}' is lower than this purchase. Check the product's stock first.`, HTTP_STATUS.CONFLICT);
        }
        await ProductBatch.updateOne(
          { _id: batch._id, userId },
          { $set: { isActive: false, isDeleted: true, currentStock: 0, deletedAt: now } },
          opt
        );
        await StockLedger.create([{
          userId,
          transactionType: 'PURCHASE_DELETE_REVERSAL',
          referenceId: found._id,
          referenceNumber: found.purchaseNumber,
          productId: batch.productId,
          batchId: batch._id,
          batchNumber: batch.batchNumber,
          quantity: -quantity,
          purchaseRate: batch.purchaseRate,
          previousStock: roundPaise(product.totalStock + quantity),
          currentStock: product.totalStock,
          reason: `Purchase ${found.purchaseNumber} deleted`,
          createdBy: 'System (Purchase Delete)',
          timestamp: now,
        }], opt);
      }

      found.isDeleted = true;
      found.isActive = false;
      found.deletedAt = now;
      found.deletedBy = userId;
      await found.save(opt);
      await PurchaseItem.updateMany({ userId, purchaseId: found._id }, { $set: { isDeleted: true, deletedAt: now } }, opt);
      await SupplierLedger.updateMany(
        { userId, purchaseId: found._id, transactionType: 'PURCHASE' },
        { $set: { isDeleted: true, deletedAt: now } },
        opt
      );
      await SupplierLedger.updateMany(
        { userId, purchaseId: found._id, transactionType: 'PAYMENT', isDeleted: { $ne: true } },
        { $set: { purchaseId: null, notes: `Payment kept as supplier credit after purchase ${found.purchaseNumber} was deleted` } },
        opt
      );
      await supplierService.calculateSupplierBalance(found.supplierId, userId, session);
      return found;
    });

    logger.info(`🔒 Soft-deleted Purchase Invoice #${purchase.purchaseNumber || purchase.supplierInvoiceNumber} [${id}]`);
    return {
      success: true,
      message: `Purchase invoice #${purchase.purchaseNumber || purchase.supplierInvoiceNumber} soft-deleted successfully`,
      deletedPurchaseId: purchase._id,
    };
  },

  /** Undoes a purchase deletion: its stock and its bill in the supplier ledger come back. */
  async restorePurchase(id, userId) {
    if (!userId) throw new Error('userId is required');
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError('Invalid Purchase ID format', HTTP_STATUS.BAD_REQUEST);
    }
    const { PurchaseItem } = await import('../models/purchaseItem.model.js');
    const { StockLedger } = await import('../models/stockLedger.model.js');

    const purchase = await withRetriedTransaction(async (session) => {
      const opt = session ? { session } : {};
      const found = await Purchase.findOne({ _id: id, userId, isDeleted: true }, null, opt);
      if (!found) {
        throw new AppError('Soft-deleted purchase invoice not found', HTTP_STATUS.NOT_FOUND);
      }
      const now = new Date();
      const batches = await ProductBatch.find({ userId, purchaseId: found._id, isDeleted: true }, null, opt);
      // A batch number reused while this purchase was deleted would give the product two batches with one number
      for (const batch of batches) {
        const taken = await findActiveBatchByNumber({ userId, productId: batch.productId, batchNumber: batch.batchNumber, session, excludeIds: [batch._id] });
        if (taken) {
          throw new AppError(
            `Cannot restore purchase ${found.purchaseNumber}: "${batch.productName || 'a product'}" now has another batch numbered "${taken.batchNumber}".`,
            HTTP_STATUS.CONFLICT
          );
        }
      }
      for (const batch of batches) {
        const quantity = Number(batch.initialQuantity || 0);
        await ProductBatch.updateOne(
          { _id: batch._id, userId, isDeleted: true },
          { $set: { isActive: quantity > 0, isDeleted: false, currentStock: quantity, deletedAt: null } },
          opt
        );
        const product = await Product.findOneAndUpdate({ _id: batch.productId, userId }, { $inc: { totalStock: quantity } }, { ...opt, returnDocument: 'after' });
        await StockLedger.create([{
          userId,
          transactionType: 'PURCHASE_RESTORE',
          referenceId: found._id,
          referenceNumber: found.purchaseNumber,
          productId: batch.productId,
          batchId: batch._id,
          batchNumber: batch.batchNumber,
          quantity,
          purchaseRate: batch.purchaseRate,
          previousStock: roundPaise(Number(product?.totalStock || 0) - quantity),
          currentStock: Number(product?.totalStock || 0),
          reason: `Purchase ${found.purchaseNumber} restored`,
          createdBy: 'System (Purchase Restore)',
          timestamp: now,
        }], opt);
      }

      found.isDeleted = false;
      found.isActive = true;
      found.deletedAt = null;
      found.deletedBy = null;
      found.restoredAt = now;
      found.restoredBy = userId;
      await found.save(opt);
      await PurchaseItem.updateMany({ userId, purchaseId: found._id }, { $set: { isDeleted: false, deletedAt: null } }, opt);
      await SupplierLedger.updateMany(
        { userId, purchaseId: found._id, transactionType: 'PURCHASE' },
        { $set: { isDeleted: false, deletedAt: null } },
        opt
      );
      const { recalculatePurchasePaymentTotals } = await import('../../suppliers/services/supplier.service.js');
      await recalculatePurchasePaymentTotals(found._id, userId, session);
      await supplierService.calculateSupplierBalance(found.supplierId, userId, session);
      return found;
    });

    return {
      success: true,
      message: `Purchase invoice #${purchase.purchaseNumber || purchase.supplierInvoiceNumber} restored successfully`,
      restoredPurchaseId: purchase._id,
    };
  },

  async getDeletedPurchases(query = {}, userId) {
    if (!userId) throw new Error('userId is required');
    const { Purchase } = await import('../models/purchase.model.js');
    const filter = { userId, isDeleted: true };

    if (query.search) {
      const searchRegex = createSafeSearchRegex(query.search, 'i', 100, 'Search query');
      if (searchRegex) {
        filter.$or = [
          { purchaseNumber: searchRegex },
          { supplierInvoiceNumber: searchRegex },
        ];
      }
    }

    const page = Math.max(1, parseInt(query.page || 1, 10) || 1);
    // At most 200 purchases per page: one request can no longer load a shop's whole history
    const limit = Math.min(200, Math.max(1, parseInt(query.limit || 50, 10) || 50));
    const skip = (page - 1) * limit;

    const [purchases, total] = await Promise.all([
      Purchase.find(filter)
        .populate('supplierId', 'name companyName mobile gstin')
        .sort({ deletedAt: -1, createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean()
        .exec(),
      Purchase.countDocuments(filter),
    ]);

    return { purchases, total, page, limit, totalPages: Math.ceil(total / limit) || 1 };
  },
};
