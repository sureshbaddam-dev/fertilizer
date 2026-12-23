import crypto from 'crypto';
import mongoose from 'mongoose';
import { SalesInvoice } from '../models/salesInvoice.model.js';
import { InvoiceCounter } from '../models/invoiceCounter.model.js';
import { Customer } from '../../customers/models/customer.model.js';
import { CustomerPayment } from '../../customers/models/customerPayment.model.js';
import { customerService, generateNextPaymentReference } from '../../customers/services/customer.service.js';
import { Product } from '../../products/models/product.model.js';
import { ProductBatch } from '../../products/models/productBatch.model.js';
import { StockLedger } from '../../purchases/models/stockLedger.model.js';
import { logger } from '../../../config/logger.config.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { calculateInvoicePaymentStatus, normalizeMoney, isConfigured, resolveEffectiveDiscount, resolveLineDiscount, resolveEffectiveGstRate } from '../../../utils/pricingUtils.js';

import { getShopPrefixLetter, getCachedShopSettings } from '../../../utils/shopSettingsCache.utils.js';
import { calculateBill, calculateBillWithShopDiscount, isShopDiscountActive } from '../../../utils/billCalculation.js';
import { shopDiscountService } from '../../settings/services/shopDiscount.service.js';
import { roundPaise } from '../../../utils/money.js';
import { createSafeSearchRegex, createSafeExactRegex, escapeRegex, sanitizeSearchInput } from '../../../utils/regex.utils.js';
import { isTransactionConflictError, isTransactionUnsupportedError, withRetriedTransaction } from '../../../utils/transaction.utils.js';
import { runExclusive } from '../../../utils/exclusive.utils.js';
import { INVOICE_PAYMENT_MODES, receiptModeForBill } from '../../../common/paymentModes.js';
import { splitBatchesForSale } from '../../products/batchSelection.js';
import { attachFifoDates } from '../../products/batchFifoDate.js';
import { creditLimitOf } from '../../customers/customerLedger.js';
import { parseIstDay } from '../../../utils/istDates.js';

/**
 * Formats a composite customer address from any customer source (Customer doc, payload object, or string).
 * Handles address, village, mandal, district cleanly without duplicates.
 */
export function formatCustomerAddress(cust) {
  if (!cust) return '';
  if (typeof cust === 'string') {
    const trimmed = cust.trim();
    return trimmed && trimmed !== 'N/A' && trimmed !== '-' ? trimmed : '';
  }

  const rawAddr = (cust.address || cust.customerAddress || '').trim();
  const village = (cust.village || cust.customerVillage || cust.area || '').trim();
  const mandal = (cust.mandal || '').trim();
  const district = (cust.district || '').trim();

  const parts = [];
  if (rawAddr && rawAddr !== 'N/A' && rawAddr !== '-') parts.push(rawAddr);
  if (village && village !== 'N/A' && village !== '-' && !rawAddr.toLowerCase().includes(village.toLowerCase())) {
    if (!parts.some((p) => p.toLowerCase() === village.toLowerCase())) {
      parts.push(village);
    }
  }
  if (mandal && mandal !== 'N/A' && mandal !== '-' && !rawAddr.toLowerCase().includes(mandal.toLowerCase())) {
    if (!parts.some((p) => p.toLowerCase() === mandal.toLowerCase())) {
      parts.push(mandal);
    }
  }
  if (district && district !== 'N/A' && district !== '-' && !rawAddr.toLowerCase().includes(district.toLowerCase())) {
    if (!parts.some((p) => p.toLowerCase() === district.toLowerCase())) {
      parts.push(district);
    }
  }

  return parts.join(', ');
}

/**
 * A GST rate sent with a line must be a number. A value such as "abc" used to be treated as "not sent"
 * and quietly replaced by the product's rate; now it is refused.
 */
export function assertNumericGstFields(items) {
  for (const i of items || []) {
    for (const key of ['gstRate', 'gstPercent']) {
      const v = i?.[key];
      if (v === undefined || v === null || v === '') continue;
      if (typeof v === 'boolean' || (typeof v === 'string' && v.trim() === '') || !Number.isFinite(Number(v))) {
        throw new AppError(`GST rate for "${i.name || i.productName || 'product'}" must be a number`, HTTP_STATUS.BAD_REQUEST);
      }
    }
  }
}

/**
 * Finds the shop's product for every bill line, whether the line names it by id, product code or name,
 * and points the line at the product's id. A product that does not exist is refused, and so is one that
 * was deactivated (also when the bill comes from a browser tab opened before it was deactivated).
 * Returns a map of product id -> product.
 */
export async function resolveBillProducts(items, userId, { forPreview = false } = {}) {
  const refOf = (i) => String(i?.productId || i?.id || i?._id || '').trim();
  const ids = [...new Set((items || []).map(refOf).filter((r) => mongoose.Types.ObjectId.isValid(r) && /^[a-f\d]{24}$/i.test(r)))];
  const found = ids.length === 0 ? [] : await Product.find({ _id: { $in: ids }, userId }).populate('brandId categoryId defaultUnitId').lean().exec();
  const productMap = new Map(found.map((p) => [String(p._id), p]));

  for (const i of items || []) {
    const ref = refOf(i);
    if (!ref) {
      if (forPreview) continue;
      throw new AppError(`Product for "${i?.name || i?.productName || 'bill line'}" is missing. Please pick the product again.`, HTTP_STATUS.BAD_REQUEST);
    }
    let prod = productMap.get(ref);
    if (!prod) {
      // A line may name the product by its code or exact name; an active product wins over a deactivated one
      const matches = await Product.find({
        userId,
        $or: [{ code: ref }, { name: new RegExp(`^${escapeRegex(ref)}$`, 'i') }],
      }).populate('brandId categoryId defaultUnitId').lean().exec();
      prod = matches.find((p) => p.isActive !== false) || matches[0] || null;
      if (prod) productMap.set(String(prod._id), prod);
    }
    if (!prod) {
      if (forPreview) continue;
      throw new AppError(`Product with ID '${ref}' not found`, HTTP_STATUS.BAD_REQUEST);
    }
    if (prod.isActive === false) {
      if (forPreview) { i.productId = String(prod._id); continue; }
      throw new AppError(
        `"${prod.name || 'This product'}" has been deactivated and cannot be billed. Refresh the page and remove it from the bill.`,
        HTTP_STATUS.BAD_REQUEST
      );
    }
    i.productId = String(prod._id);
  }
  return productMap;
}

/**
 * GST on a bill comes from the shop's own setup, never from the request alone:
 * - when the shop has GST switched off, every line is charged 0 % GST;
 * - otherwise a GST rate sent with a line must be one the shop set up for that product: the product's
 *   rate, the rate of one of its batches, or the shop's default GST rate. Any other rate is refused.
 * A line sent without a rate keeps using the product or batch rate, as before. Changes the lines in place.
 */
export async function enforceBillGstRates(items, productMap, userId) {
  const settings = await getCachedShopSettings(userId).catch(() => null);
  const gstEnabled = settings?.isGstEnabled !== false;
  const sentRate = (i) => (isConfigured(i.gstRate) ? i.gstRate : isConfigured(i.gstPercent) ? i.gstPercent : null);

  if (!gstEnabled) {
    for (const i of items) {
      i.gstRate = 0;
      if (i.gstPercent !== undefined) i.gstPercent = 0;
    }
    return { gstEnabled };
  }

  const linesWithRate = items.filter((i) => sentRate(i) !== null);
  if (linesWithRate.length === 0) return { gstEnabled };

  const productIds = [...new Set(linesWithRate
    .map((i) => productMap.get(String(i.productId || i.id || i._id))?._id)
    .filter(Boolean)
    .map(String))];
  // Every batch of the product counts, so a batch that sold out while the bill was open is still accepted
  const batches = productIds.length === 0 ? [] : await ProductBatch.find(
    { userId, productId: { $in: productIds }, isDeleted: { $ne: true } },
    'productId gstRate isExplicitGstZero isExplicitZero'
  ).lean().exec();
  const defaultGst = Number(settings?.defaultGst);

  for (const i of linesWithRate) {
    const rate = Number(sentRate(i));
    const prod = productMap.get(String(i.productId || i.id || i._id));
    if (!prod) continue; // unknown products are refused by the stock check
    if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
      throw new AppError(`GST rate for "${prod.name || 'product'}" must be between 0 and 100`, HTTP_STATUS.BAD_REQUEST);
    }
    const allowed = new Set();
    const add = (v) => { if (isConfigured(v) && Number.isFinite(Number(v))) allowed.add(roundPaise(Number(v))); };
    if (isConfigured(prod.gstRate)) add(prod.gstRate);
    add(resolveEffectiveGstRate(null, prod));
    for (const b of batches) {
      if (String(b.productId) !== String(prod._id)) continue;
      add(b.gstRate);
      add(resolveEffectiveGstRate(b, prod));
    }
    if (defaultGst > 0) add(defaultGst);
    if (!allowed.has(roundPaise(rate))) {
      const list = [...allowed].sort((a, b) => a - b).map((r) => `${r}%`).join(', ');
      throw new AppError(
        `GST rate ${rate}% is not set up for "${prod.name || 'product'}". Allowed: ${list}. Update the product's GST rate first.`,
        HTTP_STATUS.BAD_REQUEST
      );
    }
  }
  return { gstEnabled };
}

/**
 * Stock history rows for a bill: one per batch each line took stock from (with that batch's number and
 * purchase cost), and one per line for stock from before batches existed (costed at the product's rate).
 * previousStock/currentStock step through the rows of each product, starting from the product's stock
 * figure read now. stockIsAfterMovement says whether that figure already includes this movement.
 * direction: -1 when stock leaves (sale, restore), +1 when it comes back (cancel).
 */
export async function buildStockMovementRows({
  userId, session = null, transactionType, direction, invoice, lines, productMap = new Map(),
  stockIsAfterMovement = true, createdBy = 'POS System', notes, reason, timestamp,
}) {
  const opt = session ? { session } : {};
  const movements = [];
  for (const line of lines || []) {
    const pid = String(line.productId?._id || line.productId || '');
    if (!pid || !mongoose.Types.ObjectId.isValid(pid)) continue;
    const prod = productMap.get(pid);
    const allocations = Array.isArray(line.batchAllocations) ? line.batchAllocations.filter((a) => Number(a.quantity) > 0) : [];
    if (allocations.length > 0) {
      for (const a of allocations) {
        movements.push({
          productId: pid,
          batchId: a.batchId || null,
          batchNumber: a.batchNumber || line.batchNumber || '',
          quantity: Number(a.quantity),
          purchaseRate: Number(a.purchaseRate) || Number(line.purchaseCostRate) || Number(prod?.defaultPurchaseRate || 0),
          sellingPrice: Number(a.sellingPrice) || Number(line.unitPrice) || 0,
        });
      }
    } else if (Number(line.quantity) > 0) {
      movements.push({
        productId: pid,
        batchId: null,
        batchNumber: line.batchNumber || '',
        quantity: Number(line.quantity),
        purchaseRate: Number(line.purchaseCostRate) || Number(prod?.defaultPurchaseRate || 0),
        sellingPrice: Number(line.unitPrice) || 0,
      });
    }
  }
  if (movements.length === 0) return [];

  const productIds = [...new Set(movements.map((m) => m.productId))];
  const stockNow = new Map((await Product.find({ _id: { $in: productIds }, userId }, 'totalStock', opt).lean().exec())
    .map((p) => [String(p._id), Math.max(0, Number(p.totalStock) || 0)]));
  const known = movements.filter((m) => stockNow.has(m.productId)); // a product removed since is skipped
  const running = new Map();
  for (const pid of productIds) {
    const total = known.filter((m) => m.productId === pid).reduce((sum, m) => sum + m.quantity, 0);
    const now = stockNow.get(pid) ?? 0;
    running.set(pid, stockIsAfterMovement ? Math.max(0, now - direction * total) : now);
  }

  return known.map((m) => {
    const previousStock = running.get(m.productId);
    const currentStock = Math.max(0, previousStock + direction * m.quantity);
    running.set(m.productId, currentStock);
    return {
      userId,
      transactionType,
      referenceId: invoice._id,
      referenceNumber: invoice.invoiceNumber,
      productId: m.productId,
      batchId: m.batchId,
      batchNumber: m.batchNumber,
      quantity: direction * m.quantity,
      purchaseRate: m.purchaseRate,
      sellingPrice: m.sellingPrice,
      previousStock,
      currentStock,
      createdBy,
      ...(notes ? { notes } : {}),
      ...(reason ? { reason } : {}),
      timestamp: timestamp || invoice.date,
    };
  });
}

/**
 * Derives 2-digit Year (YY) and 2-digit Month (MM) strictly in Asia/Kolkata timezone.
 * Guarantees that cloud environments running UTC produce the correct Indian calendar period.
 */
export function getIstYearMonth(date = new Date()) {
  const d = date instanceof Date && !isNaN(date.getTime()) ? date : new Date();
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    year: '2-digit',
    month: '2-digit',
  });
  const parts = formatter.formatToParts(d);
  const yy = parts.find((p) => p.type === 'year')?.value || '26';
  const mm = parts.find((p) => p.type === 'month')?.value || '01';
  return { yy, mm, period: `${yy}${mm}` };
}

/**
 * Generates the next sequential invoice number atomically via InvoiceCounter.
 * Format: {ShopLetter}{YY}{MM}{PaddedSequence} (e.g. V261101, S261115).
 * Completely eliminates regex collection scanning and the January collision defect.
 */
export async function generateNextInvoiceNumber(userId, options = {}) {
  if (!userId) throw new Error('userId is required');

  // Support options as sequenceOffset number (legacy signature) or options object
  let session = null;
  let sequenceOffset = 0;
  if (typeof options === 'number') {
    sequenceOffset = options;
  } else if (options && typeof options === 'object') {
    session = options.session || null;
    sequenceOffset = Number(options.sequenceOffset || 0);
  }

  const shopLetter = await getShopPrefixLetter(userId, 'V');

  // 2. Strict IST Calculation (Asia/Kolkata) using current timestamp (independent of backdated data.date)
  const { period } = getIstYearMonth(new Date());
  const prefix = `${shopLetter}${period}`;

  // 3. Atomic Sequence Counter increment with lazy initialization
  const incVal = 1 + (sequenceOffset > 0 ? sequenceOffset : 0);
  const counterUpdateOpts = session ? { session, returnDocument: 'after' } : { returnDocument: 'after' };

  let counter = await InvoiceCounter.findOneAndUpdate(
    { userId, prefix: shopLetter, period },
    { $inc: { seq: incVal } },
    counterUpdateOpts
  ).exec();

  if (!counter) {
    // First time this month for this tenant: Initialize counter by checking existing invoices once
    let initialSeq = 0;
    try {
      const latestInvoice = await SalesInvoice.findOne({
        userId,
        invoiceNumber: { $regex: new RegExp(`^${prefix}\\d+$`) },
      })
        .sort({ invoiceNumber: -1 })
        .collation({ locale: 'en', numericOrdering: true })
        .select('invoiceNumber')
        .lean()
        .exec();

      if (latestInvoice?.invoiceNumber) {
        const rawSeqStr = latestInvoice.invoiceNumber.slice(prefix.length);
        const parsed = parseInt(rawSeqStr, 10);
        if (!isNaN(parsed) && parsed > 0) {
          initialSeq = parsed;
        }
      }
    } catch (_err) {
      // safe fallback
    }

    const nextSeq = initialSeq + incVal;

    try {
      const createdDocs = await InvoiceCounter.create(
        [
          {
            userId,
            prefix: shopLetter,
            period,
            seq: nextSeq,
          },
        ],
        session ? { session } : {}
      );
      counter = createdDocs[0];
    } catch (dupKeyErr) {
      // A failed write ends the whole transaction: start again, the counter exists then
      if (session) throw dupKeyErr;
      // Concurrent first-time creation collision: another thread created the counter document
      counter = await InvoiceCounter.findOneAndUpdate(
        { userId, prefix: shopLetter, period },
        { $inc: { seq: incVal } },
        counterUpdateOpts
      ).exec();
    }
  }

  const assignedSeq = counter ? counter.seq : (1 + sequenceOffset);
  const formattedSeq = String(assignedSeq).padStart(2, '0');
  return `${prefix}${formattedSeq}`;
}

/**
 * One submission key of a shop always leads to the same invoice ID. MongoDB never stores an ID twice,
 * so a bill that is sent again can not be saved again, even when both requests arrive together.
 */
export const invoiceIdForKey = (userId, idempotencyKey) =>
  new mongoose.Types.ObjectId(
    crypto.createHash('sha256').update(`${userId}:${idempotencyKey}`).digest('hex').slice(0, 24)
  );

export const isInvoiceNumberDupError = (err) => {
  if (!err) return false;
  const isDupKey = err.code === 11000 || err.code === 11001 || (typeof err.message === 'string' && err.message.includes('E11000'));
  if (!isDupKey) return false;
  if (err.keyPattern && err.keyPattern.invoiceNumber) return true;
  if (err.keyValue && err.keyValue.invoiceNumber) return true;
  if (typeof err.message === 'string' && (err.message.includes('invoiceNumber_1') || err.message.includes('invoiceNumber'))) {
    return true;
  }
  return false;
};

const MAX_BILLING_ATTEMPTS = 12;
// If fresh data does not help after a few attempts, the stored stock itself is inconsistent
const MAX_STALE_ATTEMPTS = 4;

/** Marks an attempt whose stock or balance was changed by someone else while the bill was calculated. */
const staleDataError = (message) => Object.assign(new AppError(message, HTTP_STATUS.CONFLICT), { isStaleData: true });

const isBillingConflict = (err) =>
  Boolean(err?.isStaleData) ||
  isTransactionConflictError(err) ||
  isInvoiceNumberDupError(err) ||
  (err?.code === 11000 && Boolean(err.keyPattern?.period));

export const salesInvoiceService = {
  async seedDefaultInvoices() {
    return;
  },

  async getAllInvoices(query = {}, userId) {
    if (!userId) throw new Error('userId is required');

    const filter = { userId };

    if (query.status && query.status !== 'all') {
      const statusRegex = createSafeExactRegex(query.status, 'i', 50, 'Status filter');
      if (statusRegex) filter.status = statusRegex;
    } else if (query.includeCancelled !== 'true') {
      filter.status = { $ne: 'Cancelled' };
    }

    if (query.search) {
      const searchRegex = createSafeSearchRegex(query.search, 'i', 100, 'Search query');
      if (searchRegex) {
        filter.$or = [
          { invoiceNumber: searchRegex },
          { customerName: searchRegex },
          { customerMobile: searchRegex },
        ];
      }
    }

    if (query.dateFrom || query.dateTo) {
      filter.date = {};
      if (query.dateFrom) filter.date.$gte = new Date(query.dateFrom);
      if (query.dateTo) {
        const toDate = new Date(query.dateTo);
        toDate.setHours(23, 59, 59, 999);
        filter.date.$lte = toDate;
      }
    }

    if (query.customer) {
      const customerRegex = createSafeSearchRegex(query.customer, 'i', 100, 'Customer filter');
      if (customerRegex) {
        filter.customerName = customerRegex;
      }
    }

    if (query.paymentStatus && query.paymentStatus !== 'all') {
      const paymentStatusRegex = createSafeExactRegex(query.paymentStatus, 'i', 50, 'Payment status filter');
      if (paymentStatusRegex) filter.status = paymentStatusRegex;
    }

    if (query.dueStatus && query.dueStatus !== 'all') {
      if (query.dueStatus === 'nodue') filter.dueStatus = 'No Due';
      if (query.dueStatus === 'duein30') filter.dueStatus = 'Due In 30 Days';
      if (query.dueStatus === 'overdue') filter.dueStatus = 'Overdue';
    }

    if (query.paymentMode && query.paymentMode !== 'all') {
      filter.paymentMode = query.paymentMode;
    }

    const page = Math.max(1, parseInt(query.page || 1, 10) || 1);
    // At most 200 bills per page: one request can no longer load a shop's whole history
    const limit = Math.min(200, Math.max(1, parseInt(query.limit || 10, 10) || 10));
    const skip = (page - 1) * limit;

    const userObjId = mongoose.Types.ObjectId.isValid(userId) ? new mongoose.Types.ObjectId(userId) : userId;
    const aggFilter = { ...filter };
    if (aggFilter.userId && typeof aggFilter.userId === 'string') {
      aggFilter.userId = userObjId;
    }

    const [invoices, summaryResult, statusCountResult] = await Promise.all([
      SalesInvoice.find(filter)
        .sort({ date: -1, createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean()
        .exec(),
      SalesInvoice.aggregate([
        { $match: aggFilter },
        {
          $group: {
            _id: null,
            totalAmount: { $sum: '$totalAmount' },
            totalPaid: { $sum: '$paidAmount' },
            totalDue: { $sum: '$dueAmount' },
            totalCount: { $sum: 1 },
          },
        },
      ]),
      SalesInvoice.aggregate([
        { $match: { userId: userObjId } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
    ]);

    const summaryObj = summaryResult[0] || {};
    const totalRecords = summaryObj.totalCount || 0;
    const totalAmount = summaryObj.totalAmount || 0;
    const totalPaid = summaryObj.totalPaid || 0;
    const totalDue = summaryObj.totalDue || 0;
    const totalBills = totalRecords;

    const duePercentage = totalAmount > 0 ? Number(((totalDue / totalAmount) * 100).toFixed(2)) : 0;

    const statusMap = new Map((statusCountResult || []).map((s) => [s._id, s.count]));
    const activeCount = (statusMap.get('Paid') || 0) + (statusMap.get('Partial') || 0) + (statusMap.get('Due') || 0);

    const counters = {
      all: activeCount,
      paid: statusMap.get('Paid') || 0,
      partial: statusMap.get('Partial') || 0,
      due: statusMap.get('Due') || 0,
      cancelled: statusMap.get('Cancelled') || 0,
    };

    const summaryData = {
      totalBills,
      totalAmount,
      totalPaid,
      totalDue,
      duePercentage,
    };

    const normalizedInvoices = (invoices || []).map((doc) => {
      if (doc.status === 'Cancelled' || (doc.status !== undefined && doc.dueAmount !== undefined && doc.dueStatus !== undefined)) {
        return doc;
      }
      const normTotal = Math.max(0, normalizeMoney(doc.totalAmount || 0));
      const normPaid = Math.max(0, normalizeMoney(doc.paidAmount || 0));
      const effectiveDue = doc.dueAmount !== undefined ? doc.dueAmount : Math.max(0, normalizeMoney(normTotal - normPaid));
      const authStatus = calculateInvoicePaymentStatus(normTotal, normPaid, effectiveDue, doc.status);
      const dueStatus = doc.dueStatus || (effectiveDue <= 0.01 ? 'No Due' : 'Due In 30 Days');
      return { ...doc, status: authStatus, dueAmount: effectiveDue, dueStatus };
    });

    return {
      invoices: normalizedInvoices,
      total: totalRecords,
      page,
      limit,
      totalPages: Math.ceil(totalRecords / limit) || 1,
      metrics: summaryData,
      summary: summaryData,
      counters,
    };
  },

  async getInvoiceById(id, userId) {
    if (!userId) throw new Error('userId is required');
    let invoice = null;
    if (mongoose.Types.ObjectId.isValid(id)) {
      invoice = await SalesInvoice.findOne({ _id: id, userId }).lean().exec();
    }
    if (!invoice && id) {
      invoice = await SalesInvoice.findOne({ invoiceNumber: id, userId }).lean().exec();
    }
    if (!invoice) {
      throw new AppError('Invoice not found', HTTP_STATUS.NOT_FOUND);
    }

    const normTotal = Math.max(0, normalizeMoney(invoice.totalAmount || 0));
    const normPaid = Math.max(0, normalizeMoney(invoice.paidAmount || 0));
    const effectiveDue = Math.max(0, normalizeMoney(normTotal - normPaid));
    const authStatus = calculateInvoicePaymentStatus(normTotal, normPaid, effectiveDue, invoice.status);

    const invoiceObj = { ...invoice };
    if (invoiceObj.status !== 'Cancelled') {
      invoiceObj.status = authStatus;
      invoiceObj.dueAmount = effectiveDue;
    }

    // Fetch all valid payment records linked to this invoice
    const thisInvoicePayments = await CustomerPayment.find({
      userId,
      $or: [{ invoiceId: invoiceObj._id }, { invoiceNumber: invoiceObj.invoiceNumber }],
      isDeleted: { $ne: true },
    })
      .sort({ date: 1, createdAt: 1 })
      .lean()
      .exec();

    const paymentRecordsTotal = thisInvoicePayments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
    const invoiceTotal = Math.max(0, Number(invoiceObj.totalAmount || 0));
    const currentPaid = paymentRecordsTotal > 0 ? paymentRecordsTotal : Math.max(0, Number(invoiceObj.paidAmount || 0));
    const currentDue = Math.max(0, invoiceTotal - currentPaid);
    const currentStatus = invoiceObj.status === 'Cancelled' ? 'Cancelled' : calculateInvoicePaymentStatus(invoiceTotal, currentPaid, currentDue, invoiceObj.status);

    invoiceObj.currentPaid = currentPaid;
    invoiceObj.currentDue = currentDue;
    invoiceObj.currentStatus = currentStatus;
    invoiceObj.payments = thisInvoicePayments;

    // Populate Customer info and guarantee resolved customerAddress for Print/PDF
    let customerDoc = null;
    try {
      if (invoiceObj.customerId && mongoose.Types.ObjectId.isValid(invoiceObj.customerId)) {
        const query = Customer.findOne({ _id: invoiceObj.customerId, userId });
        const res = typeof query?.select === 'function' && typeof query?.lean === 'function'
          ? await query.select('_id name mobile village mandal district state address customerType gstin').lean().exec()
          : await query.exec();
        customerDoc = res?.toObject ? res.toObject() : res;
      } else if (invoiceObj.customerMobile && invoiceObj.customerType === 'ADDED') {
        const query = Customer.findOne({ userId, mobile: invoiceObj.customerMobile, customerType: 'ADDED', isActive: true });
        const res = typeof query?.select === 'function' && typeof query?.lean === 'function'
          ? await query.select('_id name mobile village mandal district state address customerType gstin').lean().exec()
          : await query.exec();
        customerDoc = res?.toObject ? res.toObject() : res;
      }
    } catch (custErr) {
      logger.warn('Could not load customer for invoice detail address resolution:', custErr);
    }

    if (customerDoc) {
      invoiceObj.customer = customerDoc;
      if (!invoiceObj.customerAddress || !invoiceObj.customerAddress.trim() || invoiceObj.customerAddress === 'N/A' || invoiceObj.customerAddress === '-') {
        invoiceObj.customerAddress = formatCustomerAddress(customerDoc);
      }
    }

    return invoiceObj;
  },

  /**
   * Saves a bill. All bills of a shop share one gap-free number series, so they are saved one after
   * another. If another server was faster, the attempt is undone and repeated with fresh stock and balances.
   */
  async createInvoice(data, userId) {
    if (!userId) throw new Error('userId is required');

    // With a key, a repeated attempt can never save the bill a second time
    const request = { ...data, idempotencyKey: String(data?.idempotencyKey || `AUTO-${crypto.randomUUID()}`).slice(0, 200) };

    return await runExclusive(userId, async () => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await this.saveInvoiceOnce(request, userId);
        } catch (err) {
          const maxAttempts = err?.isStaleData ? MAX_STALE_ATTEMPTS : MAX_BILLING_ATTEMPTS;
          if (!isBillingConflict(err) || attempt >= maxAttempts) throw err;
          logger.warn(`Billing conflict on attempt ${attempt}, retrying: ${err.message}`);
          await new Promise((resolve) => { setTimeout(resolve, Math.random() * Math.min(500, 20 * 2 ** attempt)); });
        }
      }
    });
  },

  /**
   * Whether the bill sent with this submission key was saved (also when it was cancelled since).
   * The billing screen asks before saving a recovered bill, so it can never become a second bill.
   */
  async findSaveAttempt(idempotencyKey, userId) {
    if (!userId) throw new Error('userId is required');
    const invoice = await SalesInvoice.findOne(
      { userId, idempotencyKey: String(idempotencyKey || '').slice(0, 200) },
      'invoiceNumber totalAmount customerName createdAt'
    ).lean().exec();
    return { saved: Boolean(invoice), invoice: invoice || null };
  },

  async saveInvoiceOnce(data, userId) {
    const findAlreadySaved = async () => {
      const invoice = await SalesInvoice.findOne({ userId, idempotencyKey: data.idempotencyKey }).exec();
      if (!invoice) return null;
      const customer = invoice.customerId ? await Customer.findOne({ _id: invoice.customerId, userId }).exec() : null;
      return { invoice, customer, advanceUsed: 0, newBillDue: invoice.dueAmount, clearedPrevDue: 0 };
    };
    const alreadySaved = await findAlreadySaved();
    if (alreadySaved) return alreadySaved;

    let result;
    const session = await mongoose.startSession();
    try {
      session.startTransaction();
      // Reserving the number comes first: until this bill is finished, no other server can bill for this shop.
      // Stock and balances read afterwards therefore include every earlier bill.
      const invoiceNumber = await generateNextInvoiceNumber(userId, { session });
      result = await this.calculateAndSaveInvoice(data, userId, { session, getInvoiceNumber: async () => invoiceNumber });
      await session.commitTransaction();
    } catch (err) {
      try {
        if (session.inTransaction()) await session.abortTransaction();
      } catch (abortErr) {
        logger.debug(`Session abort failed: ${abortErr.message}`);
      }
      if (isTransactionUnsupportedError(err)) {
        result = await this.calculateAndSaveInvoice(data, userId, {
          session: null,
          getInvoiceNumber: () => generateNextInvoiceNumber(userId),
        });
      } else {
        // The same bill was saved by a parallel request in the meantime
        const savedMeanwhile = await findAlreadySaved();
        if (savedMeanwhile) return savedMeanwhile;
        throw err;
      }
    } finally {
      await session.endSession();
    }

    // The bill is saved at this point. The balance is recalculated whenever the ledger is opened,
    // so a failure here must not tell the user that billing failed.
    if (result.customer) {
      try {
        await customerService.calculateCustomerBalance(result.customer._id, userId);
      } catch (err) {
        logger.error(`Customer balance refresh after billing failed: ${err.message}`);
      }
    }
    return result;
  },

  async calculateAndSaveInvoice(data, userId, { session: billSession, getInvoiceNumber }) {

    const {
      customer: customerObj,
      customerName: inputCustomerName,
      customerMobile: inputCustomerMobile,
      items = [],
      subtotal = 0,
      discountAmount = 0,
      taxAmount = 0,
      totalAmount = 0,
      paidAmount: inputPaidAmount,
      paymentMode = 'Cash',
      notes = '',
    } = data;

    if (!items || !Array.isArray(items) || items.length === 0) {
      throw new AppError('Invoice must contain at least one item', HTTP_STATUS.BAD_REQUEST);
    }

    if (!INVOICE_PAYMENT_MODES.includes(paymentMode)) {
      throw new AppError(`Invalid payment mode. Use one of: ${INVOICE_PAYMENT_MODES.join(', ')}`, HTTP_STATUS.BAD_REQUEST);
    }

    for (const item of items) {
      const pId = item.productId || item.id || item._id;
      if (!pId) {
        throw new AppError('Each invoice item must have a valid productId', HTTP_STATUS.BAD_REQUEST);
      }
      const qty = Number(item.qty ?? item.quantity);
      if (isNaN(qty) || qty <= 0 || !Number.isFinite(qty)) {
        throw new AppError('Item quantity must be a positive number', HTTP_STATUS.BAD_REQUEST);
      }
      const price = Number(item.price ?? item.unitPrice ?? 0);
      if (isNaN(price) || price < 0 || !Number.isFinite(price)) {
        throw new AppError('Item price cannot be negative', HTTP_STATUS.BAD_REQUEST);
      }
      if (item.discount !== undefined || item.discountPct !== undefined || item.discVal !== undefined) {
        const disc = Number(item.discount ?? item.discountPct ?? item.discVal ?? 0);
        if (isNaN(disc) || disc < 0 || !Number.isFinite(disc)) {
          throw new AppError('Item discount cannot be negative', HTTP_STATUS.BAD_REQUEST);
        }
        const discType = (item.discountType || item.discType || 'Percentage').toLowerCase();
        if ((discType === 'percentage' || discType === '%') && disc > 100) {
          throw new AppError('Item discount percentage cannot exceed 100%', HTTP_STATUS.BAD_REQUEST);
        }
      }
    }

    if (inputPaidAmount !== undefined && inputPaidAmount !== null && inputPaidAmount !== '') {
      const parsedPaid = Number(inputPaidAmount);
      if (isNaN(parsedPaid) || parsedPaid < 0 || !Number.isFinite(parsedPaid)) {
        throw new AppError('Paid amount must be a non-negative number', HTTP_STATUS.BAD_REQUEST);
      }
    }

    const customerName = (customerObj?.name || inputCustomerName || 'General Customer').trim();
    const customerMobile = (customerObj?.mobile || inputCustomerMobile || '').trim();

    let customerDoc = null;
    let customerTypeVal = 'GENERAL';

    const reqCustId = customerObj?._id || data.customerId;
    if (reqCustId) {
      if (!mongoose.Types.ObjectId.isValid(reqCustId)) {
        throw new AppError('Invalid customer ID format', HTTP_STATUS.BAD_REQUEST);
      }
      const foundCust = await Customer.findOne({ _id: reqCustId, userId }).exec();
      if (!foundCust) {
        throw new AppError('Customer not found or does not belong to your account', HTTP_STATUS.NOT_FOUND);
      }
      customerDoc = foundCust;
      customerTypeVal = foundCust.customerType || 'ADDED';
    } else if (data.customerType === 'ADDED' && customerMobile) {
      const foundCust = await Customer.findOne({ userId, mobile: customerMobile, customerType: 'ADDED', isActive: true }).exec();
      if (foundCust) {
        customerDoc = foundCust;
        customerTypeVal = 'ADDED';
      }
    }


    const { idempotencyKey } = data;

    // 1. Every line is matched to an active product of this shop (by id, code or name), then its batches are read
    const tProdReadStart = Date.now();
    assertNumericGstFields(items);
    const productMap = await resolveBillProducts(items, userId);
    const validProdIds = [...productMap.keys()].map((id) => new mongoose.Types.ObjectId(id));

    const batchDocs = await attachFifoDates(await ProductBatch.find({
      userId,
      productId: { $in: validProdIds },
      isDeleted: { $ne: true },
      isActive: { $ne: false },
      currentStock: { $gt: 0 },
    }).sort({ createdAt: 1 }).lean().exec(), userId);

    const batchMap = new Map();
    for (const b of batchDocs) {
      const key = b.productId.toString();
      if (!batchMap.has(key)) batchMap.set(key, []);
      batchMap.get(key).push(b);
    }
    const batchStockByProduct = new Map();
    for (const [key, list] of batchMap) {
      const split = splitBatchesForSale(list);
      batchStockByProduct.set(key, split);
      batchMap.set(key, split.sellable);
    }


    // 2. Stock Validation (Grouped per Product to Prevent Multi-Line Overselling)
    const tValidateStart = Date.now();
    const requestedQtyByProduct = new Map();
    for (const item of items) {
      const pIdStr = (item.productId || item.id || item._id)?.toString();
      const qty = Number(item.qty || item.quantity || 0);
      if (pIdStr && qty > 0) {
        requestedQtyByProduct.set(pIdStr, (requestedQtyByProduct.get(pIdStr) || 0) + qty);
      }
    }

    for (const [prodIdStr, totalRequestedQty] of requestedQtyByProduct.entries()) {
      const prod = productMap.get(prodIdStr);
      if (!prod) {
        throw new AppError(`Product with ID '${prodIdStr}' not found`, HTTP_STATUS.BAD_REQUEST);
      }

      const prodName = prod.name || 'Product';
      if (!Number.isInteger(totalRequestedQty) && !prod.defaultUnitId?.allowDecimals) {
        throw new AppError(`"${prodName}" is sold in whole ${prod.defaultUnitId?.shortName || 'units'}`, HTTP_STATUS.BAD_REQUEST);
      }
      const unitName = prod.defaultUnitId?.shortName || 'Bag';
      const batchStock = batchStockByProduct.get(prod._id.toString());

      // Products from before batches existed are sold from their stock figure alone
      const availableStock = batchStock?.hasBatchStock
        ? batchStock.sellableQty
        : Math.max(0, Number(prod.totalStock ?? prod.currentStock ?? 0));

      if (availableStock < totalRequestedQty) {
        const expiredNote = batchStock?.expiredQty > 0 ? ` (${batchStock.expiredQty} more expired, cannot be sold)` : '';
        throw new AppError(
          `Insufficient stock for "${prodName}". Available stock: ${availableStock} ${unitName}s${expiredNote}, Total requested: ${totalRequestedQty}.`,
          HTTP_STATUS.BAD_REQUEST
        );
      }
    }

    const { gstEnabled } = await enforceBillGstRates(items, productMap, userId);

    const tSnapshotStart = Date.now();
    const itemSnapshots = [];
    const batchDeductionsToApply = [];
    const productDeductionMap = new Map();

    for (const i of items) {
      const pId = i.productId || i.id || i._id;
      const qty = Number(i.qty || i.quantity || 1);
      const inputUnitPrice = Number(i.price || i.unitPrice || 0);
      const hasTypedPrice = i.priceEdited === true && Number.isFinite(Number(i.price ?? i.unitPrice));
      const typedPrice = hasTypedPrice ? Math.max(0, Number(i.price ?? i.unitPrice)) : null;

      let prod = productMap.get(pId?.toString());
      const pCode = i.productCode || prod?.code || '';
      const pName = i.name || i.productName || prod?.name || 'Agri Product';
      const bName = i.brandName || prod?.brandId?.name || prod?.company || '';
      const categoryId = prod?.categoryId?._id || prod?.categoryId || i.categoryId || null;
      const cName = i.categoryName || prod?.categoryId?.name || 'General';
      const uName = i.unitName || prod?.defaultUnitId?.shortName || i.unit || 'Unit';
      const hsn = i.hsnCode || prod?.hsnCode || '';
      const gst = Number(i.gstRate ?? i.gstPercent ?? prod?.gstRate ?? 0);

      let remainingToAllocate = qty;
      let totalLineCost = 0;
      let totalBatchSellingRevenue = 0;
      let primaryBatchNumber = i.batchNumber || '';
      const itemBatchAllocations = [];
      const allocationBatches = []; // the batch each allocation came from, for its GST rate

      if (prod) {
        const activeBatches = batchMap.get(prod._id.toString()) || [];

        for (const batch of activeBatches) {
          if (remainingToAllocate <= 0) break;

          const currentAvailable = Number(batch.currentStock || 0);
          if (currentAvailable <= 0) continue;

          const allocatedQty = Math.min(currentAvailable, remainingToAllocate);
          batch.currentStock -= allocatedQty;

          let bPurchaseRate = Number(batch.purchaseRate || 0);
          if (bPurchaseRate <= 0) {
            bPurchaseRate = Number(prod?.defaultPurchaseRate || i.purchaseCostRate || i.purchaseRate || 0);
          }
          const bSellingPrice = hasTypedPrice ? typedPrice : Number(inputUnitPrice || batch.sellingPrice || prod?.defaultSellingPrice || 0);

          batchDeductionsToApply.push({
            batchId: batch._id,
            batchNumber: batch.batchNumber,
            allocatedQty,
            purchaseRate: bPurchaseRate,
            sellingPrice: bSellingPrice,
            productId: prod._id,
          });

          itemBatchAllocations.push({
            batchId: batch._id,
            batchNumber: batch.batchNumber,
            quantity: allocatedQty,
            purchaseRate: bPurchaseRate,
            sellingPrice: bSellingPrice,
            discount: batch.discount !== undefined && batch.discount !== null && batch.discount !== '' ? batch.discount : undefined,
            discountType: batch.discountType || undefined,
            gstRate: batch.gstRate !== undefined && batch.gstRate !== null && batch.gstRate !== '' ? batch.gstRate : undefined,
          });
          allocationBatches.push(batch);

          totalLineCost += allocatedQty * bPurchaseRate;
          totalBatchSellingRevenue += allocatedQty * bSellingPrice;
          remainingToAllocate -= allocatedQty;
          if (!primaryBatchNumber) primaryBatchNumber = batch.batchNumber;
        }

        const prevDeduction = productDeductionMap.get(prod._id.toString()) || { totalQty: 0, sellingPrice: inputUnitPrice };
        productDeductionMap.set(prod._id.toString(), {
          totalQty: prevDeduction.totalQty + qty,
          sellingPrice: inputUnitPrice || prod.defaultSellingPrice || 0,
        });
      }

      if (remainingToAllocate > 0 && (!prod || batchStockByProduct.get(prod._id.toString())?.hasBatchStock)) {
        throw new AppError(
          `Insufficient batch stock for "${pName}". Cannot allocate ${remainingToAllocate} ${uName}s.`,
          HTTP_STATUS.BAD_REQUEST
        );
      }

      // Stock from before batches existed has no batch cost: it is costed at the product's purchase rate
      if (prod && itemBatchAllocations.length === 0 && qty > 0) {
        totalLineCost = qty * Number(prod.defaultPurchaseRate || prod.purchaseRate || prod.purchasePrice || 0);
      }

      const distinctSellingPrices = new Set(itemBatchAllocations.map((a) => a.sellingPrice));
      // Each batch carries its own GST rate. When one line takes stock from batches with different rates,
      // the line is split per batch and every part is taxed at its own batch's rate.
      const batchGstRates = allocationBatches.map((b) => roundPaise(resolveEffectiveGstRate(b, prod)));
      const hasMixedGst = gstEnabled && new Set(batchGstRates).size > 1;

      if (itemBatchAllocations.length > 1 && (distinctSellingPrices.size > 1 || hasMixedGst)) {
        // The line's discount (a percentage, or rupees off each unit) applies to every part alike
        const lineDisc = resolveLineDiscount(i);

        for (const [allocIdx, alloc] of itemBatchAllocations.entries()) {
          const allocQty = alloc.quantity;
          const allocSellingPrice = alloc.sellingPrice;
          const allocCostRate = alloc.purchaseRate;

          const allocDiscObj = lineDisc || resolveEffectiveDiscount(alloc, prod);

          const allocDiscVal = allocDiscObj.discount;
          const allocDiscType = allocDiscObj.discountType;
          const isAllocAmountDisc = allocDiscType.toLowerCase() === 'amount' || allocDiscType === '₹';

          const allocGrossTotal = allocQty * allocSellingPrice;
          let allocDiscountAmount = 0;
          let allocDiscountPct = 0;

          if (isAllocAmountDisc && allocDiscVal > 0) {
            const unitDisc = allocDiscVal;
            allocDiscountAmount = normalizeMoney(Math.min(allocGrossTotal, unitDisc <= allocSellingPrice ? allocQty * unitDisc : unitDisc));
            allocDiscountPct = allocGrossTotal > 0 ? normalizeMoney((allocDiscountAmount / allocGrossTotal) * 100) : 0;
          } else if (allocDiscVal > 0) {
            allocDiscountPct = allocDiscVal;
            allocDiscountAmount = normalizeMoney(Math.min(allocGrossTotal, (allocGrossTotal * allocDiscVal) / 100));
          } else if (isConfigured(i.discountAmount) && Number(i.discountAmount) > 0) {
            allocDiscountAmount = normalizeMoney(Math.min(allocGrossTotal, Number(i.discountAmount)));
            allocDiscountPct = allocGrossTotal > 0 ? normalizeMoney((allocDiscountAmount / allocGrossTotal) * 100) : 0;
          }

          const allocTaxableAmount = Math.max(0, normalizeMoney(allocGrossTotal - allocDiscountAmount));
          const allocGstRate = hasMixedGst
            ? batchGstRates[allocIdx]
            : isConfigured(i.gstRate) || isConfigured(i.gstPercent)
            ? Number(i.gstRate ?? i.gstPercent)
            : resolveEffectiveGstRate(allocationBatches[allocIdx] || alloc, prod);
          const allocGstAmount = allocGstRate > 0 ? normalizeMoney((allocTaxableAmount * allocGstRate) / 100) : 0;
          const allocLineTotal = normalizeMoney(allocTaxableAmount + allocGstAmount);
          const allocLineCost = allocQty * allocCostRate;
          const allocLineProfit = normalizeMoney(allocTaxableAmount - allocLineCost);

          itemSnapshots.push({
            productId: prod?._id || pId,
            productCode: pCode,
            productName: pName,
            brandName: bName,
            categoryId,
            categoryName: cName,
            unitName: uName,
            unit: uName,
            hsnCode: hsn,
            image: prod?.image || i.image || '',
            batchNumber: alloc.batchNumber,
            batchAllocations: [alloc],
            quantity: allocQty,
            unitPrice: allocSellingPrice,
            purchaseCostRate: allocCostRate,
            discount: allocDiscVal,
            discountType: allocDiscType,
            discountPct: allocDiscountPct,
            discountAmount: allocDiscountAmount,
            discVal: allocDiscVal,
            discType: allocDiscType,
            gstRate: allocGstRate,
            gstAmount: allocGstAmount,
            taxAmount: allocGstAmount,
            taxableAmount: allocTaxableAmount,
            lineTotal: allocLineTotal,
            lineProfit: allocLineProfit,
            totalAmount: allocLineTotal,
          });
        }
      } else {
        const effectiveSellingUnitPrice = hasTypedPrice
          ? typedPrice
          : inputUnitPrice > 0
          ? inputUnitPrice
          : (itemBatchAllocations.length > 0 && Number(itemBatchAllocations[0].sellingPrice) > 0
              ? Number(itemBatchAllocations[0].sellingPrice)
              : Number(prod?.defaultSellingPrice || 0));

        const effectiveAverageCostRate = qty > 0 ? totalLineCost / qty : 0;
        const lineGrossTotal = qty * effectiveSellingUnitPrice;

        const primaryAlloc = itemBatchAllocations[0];
        const effDiscObj = resolveLineDiscount(i) || resolveEffectiveDiscount(primaryAlloc, prod);

        const discVal = effDiscObj.discount;
        const discType = effDiscObj.discountType;
        const isAmountDisc = discType.toLowerCase() === 'amount' || discType === '₹';

        let lineDiscountAmount = 0;
        let discountPct = 0;

        if (isAmountDisc && discVal > 0) {
          const unitDisc = discVal;
          lineDiscountAmount = normalizeMoney(Math.min(lineGrossTotal, unitDisc <= effectiveSellingUnitPrice ? qty * unitDisc : unitDisc));
          discountPct = lineGrossTotal > 0 ? normalizeMoney((lineDiscountAmount / lineGrossTotal) * 100) : 0;
        } else if (discVal > 0) {
          discountPct = discVal;
          lineDiscountAmount = normalizeMoney(Math.min(lineGrossTotal, (lineGrossTotal * discVal) / 100));
        } else if (isConfigured(i.discountAmount) && Number(i.discountAmount) > 0) {
          lineDiscountAmount = normalizeMoney(Math.min(lineGrossTotal, Number(i.discountAmount)));
          discountPct = lineGrossTotal > 0 ? normalizeMoney((lineDiscountAmount / lineGrossTotal) * 100) : 0;
        }

        const lineTaxableAmount = Math.max(0, normalizeMoney(lineGrossTotal - lineDiscountAmount));
        const effectiveGstRate = isConfigured(i.gstRate) || isConfigured(i.gstPercent)
          ? Number(i.gstRate ?? i.gstPercent)
          : resolveEffectiveGstRate(allocationBatches[0] || primaryAlloc, prod);
        const lineGstAmount = effectiveGstRate > 0 ? normalizeMoney((lineTaxableAmount * effectiveGstRate) / 100) : 0;
        const itemLineTotal = normalizeMoney(lineTaxableAmount + lineGstAmount);
        const lineProfit = normalizeMoney(lineTaxableAmount - totalLineCost);

        itemSnapshots.push({
          productId: prod?._id || pId,
          productCode: pCode,
          productName: pName,
          brandName: bName,
          categoryId,
          categoryName: cName,
          unitName: uName,
          unit: uName,
          hsnCode: hsn,
          image: prod?.image || i.image || '',
          batchNumber: primaryBatchNumber,
          batchAllocations: itemBatchAllocations,
          quantity: qty,
          unitPrice: effectiveSellingUnitPrice,
          purchaseCostRate: effectiveAverageCostRate,
          discount: discVal,
          discountType: discType,
          discountPct,
          discountAmount: lineDiscountAmount,
          discVal,
          discType,
          gstRate: effectiveGstRate,
          gstAmount: lineGstAmount,
          taxAmount: lineGstAmount,
          taxableAmount: lineTaxableAmount,
          lineTotal: itemLineTotal,
          lineProfit,
          totalAmount: itemLineTotal,
        });
      }
  }

  // Every amount comes from the shared bill calculation, identical to the billing screen
  const invoiceDate = data.date ? new Date(data.date) : new Date();
  if (Number.isNaN(invoiceDate.getTime())) {
    throw new AppError('Invalid invoice date', HTTP_STATUS.BAD_REQUEST);
  }

  for (const [label, rawVal] of [
    ['billDiscountAmount', data.billDiscountAmount],
    ['billDiscount', data.billDiscount],
    ['manualDiscountValue', data.manualDiscountValue],
    ['discountAmount', data.discountAmount],
  ]) {
    if (isConfigured(rawVal) && Number(rawVal) < 0) {
      throw new AppError(`${label} cannot be negative`, HTTP_STATUS.BAD_REQUEST);
    }
  }

  const [shopSettingsForGst, shopDiscountConfig] = await Promise.all([
    getCachedShopSettings(userId).catch(() => null),
    shopDiscountService.getShopDiscount(userId).catch(() => null),
  ]);
  const gstType = shopSettingsForGst?.gstType === 'IGST' ? 'IGST' : 'CGST_SGST';
  // Off unless the shop switched it on: prices then already contain GST.
  const pricesIncludeGst = shopSettingsForGst?.pricesIncludeGst === true;
  const billLines = itemSnapshots.map((s) => ({
    quantity: s.quantity,
    unitPrice: s.unitPrice,
    discountType: s.discType,
    discountValue: s.discVal,
    gstRate: s.gstRate,
    categoryId: s.categoryId,
  }));

  const requestedSource = data.billDiscountSource;
  const manualBillValRaw = isConfigured(data.manualDiscountValue)
    ? Number(data.manualDiscountValue)
    : (requestedSource === 'manual' && isConfigured(data.billDiscount) ? Number(data.billDiscount) : null);
  const manualBillTypeRaw = data.manualDiscountType || data.billDiscountType || 'amount';

  if (manualBillValRaw !== null && ['percentage', '%'].includes(String(manualBillTypeRaw).toLowerCase()) && manualBillValRaw > 100) {
    throw new AppError('Manual bill discount percentage cannot exceed 100%', HTTP_STATUS.BAD_REQUEST);
  }

  const isExplicitManual =
    requestedSource === 'manual' ||
    (manualBillValRaw !== null && manualBillValRaw > 0 && requestedSource !== 'shop');
  const shopActiveNow = isShopDiscountActive(shopDiscountConfig, invoiceDate);

  // Preserve backward compatibility for callers sending billDiscountAmount directly when no shop discount is active
  const isLegacyDirectBillAmount =
    requestedSource === undefined &&
    !isExplicitManual &&
    !shopActiveNow &&
    (isConfigured(data.billDiscountAmount) || isConfigured(data.discountAmount));

  let bill;
  let resolvedBillDiscountValue = 0;
  let resolvedBillDiscountType = 'amount';
  let resolvedBillDiscountSource = 'none';
  let resolvedShopDiscountAmount = 0;
  let resolvedShopDiscountSnapshot = undefined;

  if (isExplicitManual) {
    const manualAmount = manualBillValRaw !== null
      ? manualBillValRaw
      : Math.max(0, Number(data.billDiscountAmount || 0));
    bill = calculateBillWithShopDiscount({
      lines: billLines,
      manualDiscount: { type: manualBillTypeRaw, value: manualAmount },
      gstType,
      pricesIncludeGst,
      referenceDate: invoiceDate,
    });
    resolvedBillDiscountValue = bill.billDiscountValue;
    resolvedBillDiscountType = bill.billDiscountType;
    resolvedBillDiscountSource = bill.billDiscountSource;
  } else if (isLegacyDirectBillAmount) {
    const lineOnlyBill = calculateBill({ lines: billLines, gstType, pricesIncludeGst });
    const requestedBillDiscount = isConfigured(data.billDiscountAmount)
      ? Math.max(0, Number(data.billDiscountAmount))
      : Math.max(0, roundPaise(Number(discountAmount || 0) - lineOnlyBill.productDiscountAmount));
    bill = calculateBill({ lines: billLines, billDiscount: requestedBillDiscount, gstType, pricesIncludeGst });
    bill.lineEligibility = billLines.map(() => bill.billDiscountAmount > 0);
    resolvedBillDiscountValue = bill.billDiscountAmount;
    resolvedBillDiscountType = 'amount';
    resolvedBillDiscountSource = bill.billDiscountAmount > 0 ? 'manual' : 'none';
  } else if (requestedSource === 'none') {
    bill = calculateBill({ lines: billLines, billDiscount: 0, gstType, pricesIncludeGst });
    bill.lineEligibility = billLines.map(() => false);
  } else {
    // Independently compute Shop Discount from DB config, date validity, and applicability rules
    bill = calculateBillWithShopDiscount({
      lines: billLines,
      shopDiscount: shopDiscountConfig,
      manualDiscount: null,
      gstType,
      pricesIncludeGst,
      referenceDate: invoiceDate,
    });
    resolvedBillDiscountValue = bill.billDiscountValue;
    resolvedBillDiscountType = bill.billDiscountType;
    resolvedBillDiscountSource = bill.billDiscountSource;
    resolvedShopDiscountAmount = bill.shopDiscountAmount;
    if (bill.shopDiscountAmount > 0 && shopDiscountConfig) {
      resolvedShopDiscountSnapshot = {
        discountType: shopDiscountConfig.discountType || 'percentage',
        discountValue: Number(shopDiscountConfig.discountValue || 0),
        applicabilityMode: shopDiscountConfig.applicabilityMode || 'ALL_PRODUCTS',
        notes: shopDiscountConfig.notes || '',
      };
    }
  }

  itemSnapshots.forEach((s, i) => {
    const out = bill.lines[i];
    Object.assign(s, {
      discountPct: out.discountPct,
      discountAmount: out.discountAmount,
      billDiscountAmount: out.billDiscountAmount,
      shopDiscountEligible: bill.lineEligibility ? Boolean(bill.lineEligibility[i]) : true,
      taxableAmount: out.taxableAmount,
      gstAmount: out.gstAmount,
      taxAmount: out.gstAmount,
      cgstAmount: out.cgstAmount,
      sgstAmount: out.sgstAmount,
      igstAmount: out.igstAmount,
      lineTotal: out.lineTotal,
      totalAmount: out.lineTotal,
      lineProfit: roundPaise(out.taxableAmount - Number(s.quantity) * Number(s.purchaseCostRate || 0)),
    });
  });

  const authoritativeSubtotal = bill.subtotal;
  const totalProductDiscounts = bill.productDiscountAmount;
  const billDiscount = bill.billDiscountAmount;
  const authoritativeTaxAmount = bill.gstAmount;
  const authoritativeDiscountAmount = bill.discountAmount;
  const grandTotal = bill.grandTotal;

  // Normalize inputPaidAmount safely to numeric
  let paidAmount = 0;
  if (inputPaidAmount !== undefined && inputPaidAmount !== null && inputPaidAmount !== '') {
    const parsedPaid = Number(inputPaidAmount);
    paidAmount = isNaN(parsedPaid) || parsedPaid < 0 ? 0 : roundPaise(parsedPaid);
  }

  let prevOutstanding = roundPaise(Number(customerDoc?.outstandingBalance || 0));
  let prevAdvance = roundPaise(Number(customerDoc?.advanceBalance || 0));

  const advanceUsed = Math.min(prevAdvance, grandTotal);
  const netBillToPay = Math.max(0, roundPaise(grandTotal - advanceUsed));
  let remainingAdvance = roundPaise(prevAdvance - advanceUsed);

  let newBillDue = 0;
  let extraPaid = 0;
  let clearedPrevDue = 0;
  let newTotalOutstanding = prevOutstanding;
  let newCustomerAdvance = remainingAdvance;

  const roundedNetBill = Math.round(netBillToPay);
  const roundedPaid = Math.round(paidAmount);

  if (paidAmount > netBillToPay && Math.abs(paidAmount - netBillToPay) <= 0.05) {
    paidAmount = netBillToPay;
  } else if (roundedPaid > roundedNetBill && paidAmount > netBillToPay + 0.01) {
    throw new AppError(
      'Payment cannot exceed the invoice amount. Please record extra payment from Customer Ledger.',
      HTTP_STATUS.BAD_REQUEST
    );
  }

    if (paidAmount < netBillToPay) {
      newBillDue = roundPaise(netBillToPay - paidAmount);
      newTotalOutstanding = roundPaise(prevOutstanding + newBillDue);
    } else {
      newBillDue = 0;
      newTotalOutstanding = prevOutstanding;
    }

    // Credit limit of a saved customer: 0 means no credit; fully paid bills are always allowed
    if (customerDoc && customerTypeVal === 'ADDED' && newBillDue > 0) {
      const limit = creditLimitOf(customerDoc);
      if (newTotalOutstanding > limit) {
        throw new AppError(
          limit === 0
            ? `${customerDoc.name} has no credit allowed. Collect the full amount or raise the credit limit.`
            : `Credit limit of ₹${limit.toLocaleString('en-IN')} exceeded: ${customerDoc.name} would owe ₹${newTotalOutstanding.toLocaleString('en-IN')}.`,
          HTTP_STATUS.BAD_REQUEST
        );
      }
    }

    const status = calculateInvoicePaymentStatus(grandTotal, paidAmount, newBillDue, data.status);
    let dueStatus = newBillDue <= 0 ? 'No Due' : 'Due In 30 Days';


    const authoritativeTaxableAmount = bill.taxableAmount;

    const executeSave = async (session, autoInvoiceNumber) => {
      // 4. Save Invoice DB Document
      const resolvedCustomerAddress =
        (typeof data.customerAddress === 'string' && data.customerAddress.trim() && data.customerAddress.trim() !== 'N/A' && data.customerAddress.trim() !== '-')
          ? data.customerAddress.trim()
          : (formatCustomerAddress(customerDoc) || formatCustomerAddress(customerObj) || '');

      const newInvoice = new SalesInvoice({
        _id: invoiceIdForKey(userId, idempotencyKey),
        userId,
        invoiceNumber: autoInvoiceNumber,
        date: data.date ? new Date(data.date) : new Date(),
        customerId: customerDoc ? customerDoc._id : null,
        customerType: customerTypeVal,
        customerName,
        customerMobile,
        customerAddress: resolvedCustomerAddress,
        items: itemSnapshots,
        subtotal: authoritativeSubtotal,
        productDiscountAmount: totalProductDiscounts,
        billDiscount: resolvedBillDiscountValue,
        billDiscountType: resolvedBillDiscountType,
        billDiscountAmount: billDiscount,
        billDiscountSource: resolvedBillDiscountSource,
        shopDiscountAmount: resolvedShopDiscountAmount,
        ...(resolvedShopDiscountSnapshot ? { shopDiscountSnapshot: resolvedShopDiscountSnapshot } : {}),
        taxableAmount: authoritativeTaxableAmount,
        taxAmount: authoritativeTaxAmount,
        gstType,
        sellerGstin: String(shopSettingsForGst?.gstNumber || '').trim().toUpperCase(),
        sellerState: String(shopSettingsForGst?.state || '').trim(),
        customerGstin: String(customerDoc?.gstin || '').trim().toUpperCase(),
        customerState: String(customerDoc?.state || '').trim(),
        pricesIncludeGst,
        cgstAmount: bill.cgstAmount,
        sgstAmount: bill.sgstAmount,
        igstAmount: bill.igstAmount,
        roundOff: bill.roundOff,
        discountAmount: authoritativeDiscountAmount,
        totalAmount: grandTotal,
        grandTotal,
        paidAmount,
        advanceAdjusted: advanceUsed,
        paymentsTracked: Boolean(customerDoc),
        dueAmount: newBillDue,
        status,
        dueStatus,
        paymentMode,
        notes,
        idempotencyKey,
      });

      if (session) await newInvoice.save({ session });
      else await newInvoice.save();

      // 5. Batched Stock Deductions & Stock Ledger Entries
      if (batchDeductionsToApply.length > 0) {
        const batchBulkOps = batchDeductionsToApply.map((bDeduction) => ({
          updateOne: {
            filter: { _id: bDeduction.batchId, userId, currentStock: { $gte: bDeduction.allocatedQty } },
            update: { $inc: { currentStock: -bDeduction.allocatedQty } },
          },
        }));
        const batchWriteRes = await ProductBatch.bulkWrite(batchBulkOps, session ? { session } : {});
        if (batchWriteRes.matchedCount < batchBulkOps.length) {
          throw staleDataError('Insufficient batch stock due to concurrent sales. Please retry.');
        }

        const affectedBatchIds = batchDeductionsToApply.map((b) => b.batchId);
        await ProductBatch.updateMany(
          { _id: { $in: affectedBatchIds }, currentStock: { $lte: 0 }, userId },
          { $set: { isActive: false, currentStock: 0 } },
          session ? { session } : {}
        );
      }

      const productBulkOps = [];

      for (const [pIdStr, deduction] of productDeductionMap.entries()) {
        const prod = productMap.get(pIdStr);
        if (prod) {
          productBulkOps.push({
            updateOne: {
              // A product deactivated while the bill was being saved is not sold
              filter: { _id: prod._id, userId, isActive: { $ne: false }, totalStock: { $gte: deduction.totalQty } },
              update: { $inc: { totalStock: -deduction.totalQty } },
            },
          });
        }
      }

      if (productBulkOps.length > 0) {
        const prodWriteRes = await Product.bulkWrite(productBulkOps, session ? { session } : {});
        if (prodWriteRes.matchedCount < productBulkOps.length) {
          throw staleDataError('Insufficient product stock due to concurrent sales. Please retry.');
        }
      }

      // Stock history: one row for every batch the bill took stock from, with that batch's number and cost
      const stockLedgerEntries = await buildStockMovementRows({
        userId,
        session,
        transactionType: 'SALE',
        direction: -1,
        invoice: newInvoice,
        lines: itemSnapshots,
        productMap,
        stockIsAfterMovement: true,
        createdBy: 'POS System',
      });
      if (stockLedgerEntries.length > 0) {
        await StockLedger.insertMany(stockLedgerEntries, session ? { session } : {});
      }

      // 6. Customer Ledger & Payment Processing
      if (customerDoc) {
        const freshCust = await Customer.findOne({ _id: customerDoc._id, userId }, null, session ? { session } : {});
        if (freshCust) {
          if (
            roundPaise(Number(freshCust.advanceBalance || 0)) !== prevAdvance ||
            roundPaise(Number(freshCust.outstandingBalance || 0)) !== prevOutstanding
          ) {
            throw staleDataError('Customer balance changed while billing. Please retry.');
          }
          freshCust.totalPurchases = (freshCust.totalPurchases || 0) + grandTotal;
          freshCust.totalPaid = (freshCust.totalPaid || 0) + paidAmount + advanceUsed;
          freshCust.outstandingBalance = newTotalOutstanding;
          freshCust.advanceBalance = newCustomerAdvance;
          if (session) await freshCust.save({ session });
          else await freshCust.save();
        }

        if (paidAmount > 0) {
          let existingPayment = await CustomerPayment.findOne({
            userId,
            invoiceId: newInvoice._id,
          }, null, session ? { session } : {}).exec();

          if (!existingPayment) {
            const payRef = await generateNextPaymentReference(userId, session);
            const payDoc = new CustomerPayment({
              userId,
              customer: customerDoc._id,
              customerName: customerDoc.name,
              customerMobile: customerDoc.mobile,
              invoiceId: newInvoice._id,
              invoiceNumber: newInvoice.invoiceNumber,
              amount: paidAmount,
              paymentMode: receiptModeForBill(paymentMode),
              refNo: payRef,
              paymentType: 'INVOICE_PAYMENT',
              notes: `Direct payment on Sales Bill #${newInvoice.invoiceNumber}`,
              date: newInvoice.date,
            });
            if (session) await payDoc.save({ session });
            else await payDoc.save();
          }
        }
      }

      return {
        invoice: newInvoice,
        customer: customerDoc,
        advanceUsed,
        newBillDue,
        clearedPrevDue,
      };
    };

    return await executeSave(billSession, await getInvoiceNumber());
  },

  async previewInvoice(data, userId) {
    if (!userId) throw new Error('userId is required');
    const { items = [] } = data;
    if (!items || items.length === 0) {
      return { items: [], subtotal: 0, totalAmount: 0 };
    }

    const previewItems = [];
    let calculatedSubtotal = 0;
    const virtualBatchStockMap = new Map();

    assertNumericGstFields(items);
    // Lines that name a product by code or name are pointed at its id; a deactivated product is flagged below
    const resolvedProducts = await resolveBillProducts(items, userId, { forPreview: true });
    const previewSettings = await getCachedShopSettings(userId).catch(() => null);
    const previewGstEnabled = previewSettings?.isGstEnabled !== false;

    // Batch-fetch all products & active FIFO batches upfront (eliminates per-item N+1 queries)
    const uniqueValidProdIds = [];
    const seenProdIds = new Set();
    for (const i of items) {
      const pId = i.productId || i.id || i._id;
      const qty = Number(i.qty || i.quantity || 1);
      if (!pId || qty <= 0) continue;
      if (mongoose.Types.ObjectId.isValid(pId)) {
        const key = String(pId);
        if (!seenProdIds.has(key)) {
          seenProdIds.add(key);
          uniqueValidProdIds.push(new mongoose.Types.ObjectId(key));
        }
      }
    }

    const previewProductMap = new Map();
    const previewBatchesByProdMap = new Map();
    const previewSplitByProd = new Map();
    if (uniqueValidProdIds.length > 0) {
      const prodDocs = uniqueValidProdIds.map((id) => resolvedProducts.get(String(id))).filter(Boolean);
      const batchDocs = await attachFifoDates(await ProductBatch.find({
        userId,
        productId: { $in: uniqueValidProdIds },
        isDeleted: { $ne: true },
        isActive: { $ne: false },
        currentStock: { $gt: 0 },
      }).sort({ createdAt: 1 }).lean().exec(), userId);
      for (const p of prodDocs) {
        previewProductMap.set(String(p._id), p);
      }
      for (const b of batchDocs) {
        const k = String(b.productId);
        if (!previewBatchesByProdMap.has(k)) previewBatchesByProdMap.set(k, []);
        previewBatchesByProdMap.get(k).push(b);
      }
      for (const [k, list] of previewBatchesByProdMap) {
        const split = splitBatchesForSale(list);
        previewSplitByProd.set(k, split);
        previewBatchesByProdMap.set(k, split.sellable);
      }
    }

    for (const i of items) {
      const pId = i.productId || i.id || i._id;
      const qty = Number(i.qty || i.quantity || 1);
      const inputUnitPrice = Number(i.price || i.unitPrice || 0);
      const hasTypedPrice = i.priceEdited === true && Number.isFinite(Number(i.price ?? i.unitPrice));
      const typedPrice = hasTypedPrice ? Math.max(0, Number(i.price ?? i.unitPrice)) : null;

      if (!pId || qty <= 0) continue;

      const prod = mongoose.Types.ObjectId.isValid(pId) ? (previewProductMap.get(String(pId)) || null) : null;

      const pCode = i.productCode || prod?.code || '';
      const pName = i.name || i.productName || prod?.name || 'Agri Product';
      const bName = i.brandName || prod?.brandId?.name || prod?.company || '';
      const previewCategoryId = prod?.categoryId?._id || prod?.categoryId || i.categoryId || null;
      const cName = i.categoryName || prod?.categoryId?.name || 'General';
      const uName = i.unitName || prod?.defaultUnitId?.shortName || i.unit || 'Bag';
      const hsn = i.hsnCode || prod?.hsnCode || prod?.hsn || '';

      const isInactiveProduct = prod?.isActive === false;
      const activeBatches = mongoose.Types.ObjectId.isValid(pId) && !isInactiveProduct ? (previewBatchesByProdMap.get(String(pId)) || []) : [];

      let totalStockAvailable = 0;
      if (isInactiveProduct) {
        totalStockAvailable = 0; // a deactivated product cannot be billed
      } else if (previewSplitByProd.get(String(pId))?.hasBatchStock) {
        totalStockAvailable = previewSplitByProd.get(String(pId)).sellableQty;
      } else if (prod) {
        totalStockAvailable = Math.max(0, Number(prod.totalStock ?? prod.currentStock ?? 0));
      }

      const isInsufficient = qty > totalStockAvailable;

      let remainingToAllocate = qty;
      const itemBatchAllocations = [];
      const previewAllocBatches = [];

      for (const batch of activeBatches) {
        if (remainingToAllocate <= 0) break;
        const bIdStr = batch._id.toString();
        const currentAvailable = virtualBatchStockMap.has(bIdStr)
          ? virtualBatchStockMap.get(bIdStr)
          : Number(batch.currentStock || 0);

        if (currentAvailable <= 0) continue;

        const allocatedQty = Math.min(currentAvailable, remainingToAllocate);
        virtualBatchStockMap.set(bIdStr, currentAvailable - allocatedQty);

        const bPurchaseRate = Number(batch.purchaseRate || 0);
        const bSellingPrice = hasTypedPrice ? typedPrice : Number(batch.sellingPrice || prod?.defaultSellingPrice || inputUnitPrice || 0);
        const bGstRate = isConfigured(batch.gstRate) ? Number(batch.gstRate) : undefined;
        const bDisc = isConfigured(batch.discount) ? Number(batch.discount) : undefined;

        itemBatchAllocations.push({
          batchId: batch._id,
          batchNumber: batch.batchNumber,
          quantity: allocatedQty,
          purchaseRate: bPurchaseRate,
          sellingPrice: bSellingPrice,
          gstRate: bGstRate,
          discount: bDisc,
          discountType: batch.discountType || undefined,
          hsnCode: batch.hsnCode || undefined,
        });
        previewAllocBatches.push(batch);

        remainingToAllocate -= allocatedQty;
      }

      if (remainingToAllocate > 0 && itemBatchAllocations.length === 0) {
        const fallbackSellingPrice = inputUnitPrice || Number(prod?.defaultSellingPrice || 0);
        itemBatchAllocations.push({
          batchId: null,
          batchNumber: '',
          quantity: qty,
          purchaseRate: Number(prod?.defaultPurchaseRate || 0),
          sellingPrice: fallbackSellingPrice,
          gstRate: isConfigured(prod?.gstRate) ? Number(prod.gstRate) : undefined,
          discount: isConfigured(prod?.discount) ? Number(prod.discount) : undefined,
          discountType: prod?.discountType || undefined,
        });
      }

      const distinctSellingPrices = new Set(itemBatchAllocations.map((a) => a.sellingPrice));
      // Same rule as saving: batches with different GST rates become separate lines, each at its batch's rate
      const previewBatchGst = previewAllocBatches.map((b) => roundPaise(resolveEffectiveGstRate(b, prod)));
      const previewMixedGst = previewGstEnabled && new Set(previewBatchGst).size > 1;

      if (itemBatchAllocations.length > 1 && (distinctSellingPrices.size > 1 || previewMixedGst)) {
        itemBatchAllocations.forEach((alloc, idx) => {
          const allocQty = alloc.quantity;
          const allocSellingPrice = alloc.sellingPrice;
          const allocLineTotal = allocQty * allocSellingPrice;
          calculatedSubtotal += allocLineTotal;

          const allocGst = !previewGstEnabled
            ? 0
            : previewMixedGst
            ? previewBatchGst[idx]
            : isConfigured(i.gstRate) || isConfigured(i.gstPercent)
            ? Number(i.gstRate ?? i.gstPercent)
            : resolveEffectiveGstRate(previewAllocBatches[idx] || alloc, prod);

          const allocDiscObj = resolveLineDiscount(i) || resolveEffectiveDiscount(alloc, prod);

          const allocDisc = allocDiscObj.discount;
          const allocDiscType = allocDiscObj.discountType;

          previewItems.push({
            productId: pId,
            originalProductId: pId,
            productCode: pCode,
            productName: pName,
            brandName: bName,
            categoryId: previewCategoryId,
            categoryName: cName,
            unitName: uName,
            hsnCode: hsn,
            gstRate: allocGst,
            discount: allocDisc,
            discountType: allocDiscType,
            discVal: allocDisc,
            discType: allocDiscType,
            image: prod?.image || i.image || '',
            batchNumber: alloc.batchNumber,
            batchAllocations: [alloc],
            quantity: allocQty,
            qty: allocQty,
            unitPrice: allocSellingPrice,
            price: allocSellingPrice,
            totalAmount: allocLineTotal,
            lineTotal: allocLineTotal,
            totalStockAvailable,
            insufficientStock: isInsufficient,
            isFifoSplit: true,
            fifoSplitNotice: idx > 0
              ? (distinctSellingPrices.size > 1
                ? `Taken from next batch at ₹${alloc.sellingPrice} (Previous batch contained ${itemBatchAllocations[0].quantity} ${uName}s @ ₹${itemBatchAllocations[0].sellingPrice})`
                : `Next batch: ${allocGst}% GST`)
              : undefined,
          });
        });
      } else {
        const effectiveSellingUnitPrice = itemBatchAllocations.length > 0
          ? Number(itemBatchAllocations[0].sellingPrice)
          : inputUnitPrice;

        const lineTotal = qty * effectiveSellingUnitPrice;
        calculatedSubtotal += lineTotal;

        const primaryAlloc = itemBatchAllocations[0];
        const itemGst = isConfigured(i.gstRate) || isConfigured(i.gstPercent)
          ? Number(i.gstRate ?? i.gstPercent)
          : resolveEffectiveGstRate(previewAllocBatches[0] || primaryAlloc, prod);

        const itemDiscObj = resolveLineDiscount(i) || resolveEffectiveDiscount(primaryAlloc, prod);

        const itemDisc = itemDiscObj.discount;
        const itemDiscType = itemDiscObj.discountType;

        previewItems.push({
          productId: pId,
          originalProductId: pId,
          productCode: pCode,
          productName: pName,
          brandName: bName,
          categoryId: previewCategoryId,
          categoryName: cName,
          unitName: uName,
          hsnCode: hsn,
          gstRate: itemGst,
          discount: itemDisc,
          discountType: itemDiscType,
          discVal: itemDisc,
          discType: itemDiscType,
          image: prod?.image || i.image || '',
          batchNumber: itemBatchAllocations[0]?.batchNumber || '',
          batchAllocations: itemBatchAllocations,
          quantity: qty,
          qty,
          unitPrice: effectiveSellingUnitPrice,
          price: effectiveSellingUnitPrice,
          totalAmount: lineTotal,
          lineTotal,
          totalStockAvailable,
          insufficientStock: isInsufficient,
          ...(isInactiveProduct ? { productInactive: true } : {}),
        });
      }
    }

    return {
      items: previewItems,
      subtotal: calculatedSubtotal,
      totalAmount: calculatedSubtotal,
    };
  },

  async cancelInvoice(id, userId, reason) {
    if (!userId) throw new Error('userId is required');
    if (!id || (!mongoose.Types.ObjectId.isValid(id) && typeof id !== 'string')) {
      throw new AppError('Invalid invoice ID format', HTTP_STATUS.BAD_REQUEST);
    }

    const cleanReason = (reason || '').trim();
    if (!cleanReason) {
      throw new AppError('Cancellation reason is required', HTTP_STATUS.BAD_REQUEST);
    }

    const query = mongoose.Types.ObjectId.isValid(id) ? { _id: id, userId } : { invoiceNumber: id, userId };

    const executeCancel = async (session) => {
      const withReturns = await SalesInvoice.findOne({ ...query, returnedAmount: { $gt: 0 } }, '_id', session ? { session } : {}).lean();
      if (withReturns) {
        throw new AppError('This invoice has goods returned on credit notes and cannot be cancelled. Return the remaining items instead.', HTTP_STATUS.BAD_REQUEST);
      }
      // Find and atomically mark status: 'Cancelled' and isDeleted: true to prevent double-cancellation
      const invoice = await SalesInvoice.findOneAndUpdate(
        { ...query, status: { $ne: 'Cancelled' }, isDeleted: { $ne: true } },
        {
          $set: {
            status: 'Cancelled',
            isDeleted: true,
            cancelledAt: new Date(),
            cancellationReason: cleanReason,
            cancelledBy: userId,
            dueAmount: 0,
            dueStatus: 'No Due',
            isStockDeducted: false,
          },
        },
        session ? { session, returnDocument: 'before' } : { returnDocument: 'before' }
      ).exec();

      if (!invoice) {
        const exist = await SalesInvoice.findOne(query).lean().exec();
        if (!exist) {
          throw new AppError('Invoice not found', HTTP_STATUS.NOT_FOUND);
        }
        if (exist.status === 'Cancelled' || exist.isDeleted) {
          throw new AppError('Invoice is already cancelled', HTTP_STATUS.BAD_REQUEST);
        }
        throw new AppError('Invoice not found or cannot be cancelled', HTTP_STATUS.NOT_FOUND);
      }

      // 1. Check whether stock was actually deducted & restore stock
      const shouldRestoreStock = invoice.isStockDeducted !== false;
      const reversalStockLedgerEntries = [];

      if (shouldRestoreStock && Array.isArray(invoice.items)) {
        for (const item of invoice.items) {
          if (item.productId && item.quantity > 0) {
            const prod = await Product.findOneAndUpdate(
              { _id: item.productId, userId },
              { $inc: { totalStock: item.quantity } },
              session ? { session, returnDocument: 'after' } : { returnDocument: 'after' }
            ).exec();

            if (prod) reversalStockLedgerEntries.push(item);
          }

          if (item.batchAllocations && item.batchAllocations.length > 0) {
            for (const alloc of item.batchAllocations) {
              if (alloc.batchId && alloc.quantity > 0) {
                await ProductBatch.updateOne(
                  { _id: alloc.batchId, userId },
                  { $inc: { currentStock: alloc.quantity }, $set: { isActive: true } },
                  session ? { session } : {}
                ).exec();
              }
            }
          } else if (item.batchId) {
            await ProductBatch.updateOne(
              { _id: item.batchId, userId },
              { $inc: { currentStock: item.quantity }, $set: { isActive: true } },
              session ? { session } : {}
            ).exec();
          } else if (item.batchNumber && item.productId) {
            await ProductBatch.updateOne(
              { productId: item.productId, batchNumber: item.batchNumber, userId },
              { $inc: { currentStock: item.quantity }, $set: { isActive: true } },
              session ? { session } : {}
            ).exec();
          }
        }

        // 2. Stock history: one reversal row for every batch the stock went back to
        const reversalRows = await buildStockMovementRows({
          userId,
          session,
          transactionType: 'INVOICE_CANCEL_REVERSAL',
          direction: 1,
          invoice,
          lines: reversalStockLedgerEntries,
          stockIsAfterMovement: true,
          createdBy: 'System (Invoice Cancellation)',
          timestamp: new Date(),
        });
        if (reversalRows.length > 0) {
          await StockLedger.insertMany(reversalRows, session ? { session } : {});
        }

        // The original SALE entries stay: history must show the sale and its reversal
      }

      // 3. Preserve customer payment history and convert collected payments to customer advance credit
      const payRef = `PAY-BILL-${invoice.invoiceNumber}`;
      const sessOpt = session ? { session } : {};
      const linkedPayments = await CustomerPayment.find(
        {
          userId,
          $or: [
            { invoiceId: invoice._id },
            { refNo: payRef },
            { invoiceNumber: invoice.invoiceNumber },
          ],
          isDeleted: { $ne: true },
        },
        null,
        sessOpt
      ).exec();

      for (const pay of (linkedPayments || [])) {
        const prevNotes = pay.notes || '';
        const cancellationNote = `[Invoice ${invoice.invoiceNumber} Cancelled: Payment of ₹${pay.amount} retained as customer advance credit]`;
        const updatedNotes = prevNotes ? `${prevNotes} | ${cancellationNote}` : cancellationNote;

        await CustomerPayment.updateOne(
          { _id: pay._id, userId },
          {
            $set: {
              paymentType: 'ADVANCE',
              invoiceId: null,
              notes: updatedNotes,
              updatedAt: new Date(),
            },
          },
          sessOpt
        ).exec();
      }

      // 4. Traceable audit note on Customer document
      if (invoice.customerId) {
        const auditText = (linkedPayments && linkedPayments.length > 0)
          ? `Invoice ${invoice.invoiceNumber} (₹${invoice.totalAmount}) cancelled. Reason: ${reason.trim()}. Collected payment(s) of ₹${invoice.paidAmount || 0} retained as customer advance credit.`
          : `Invoice ${invoice.invoiceNumber} (₹${invoice.totalAmount}) cancelled. Reason: ${reason.trim()}. No payments were collected.`;

        await Customer.updateOne(
          { _id: invoice.customerId, userId },
          {
            $push: {
              notes: {
                text: auditText,
                author: 'System',
                createdAt: new Date(),
              },
            },
          },
          sessOpt
        ).exec();
      }

      // Original invoice document is permanently preserved with status: 'Cancelled'
      return invoice;
    };

    // Bills of a shop are changed one after another, like saving them (see createInvoice)
    const cancelledDoc = await runExclusive(userId, () => withRetriedTransaction(executeCancel));

    // 4. Recalculate affected customer balance
    if (cancelledDoc?.customerId) {
      await customerService.calculateCustomerBalance(cancelledDoc.customerId, userId);
    } else if (cancelledDoc?.customerMobile && cancelledDoc?.customerType !== 'WALK_IN') {
      const custDoc = await Customer.findOne({ userId, mobile: cancelledDoc.customerMobile }).exec();
      if (custDoc) {
        await customerService.calculateCustomerBalance(custDoc._id, userId);
      }
    }

    logger.info(`🚫 Invoice #${cancelledDoc.invoiceNumber} cancelled successfully by user ${userId}. Reason: ${cleanReason}`);

    return {
      success: true,
      message: `Invoice #${cancelledDoc.invoiceNumber} deleted successfully, inventory restored, and payments cleaned`,
      invoice: cancelledDoc,
    };
  },

  async deleteInvoice(id, userId, reason = 'Invoice deleted/cancelled by user') {
    try {
      return await this.cancelInvoice(id, userId, reason);
    } catch (err) {
      if (err.statusCode === HTTP_STATUS.BAD_REQUEST && err.message?.includes('already cancelled')) {
        throw new AppError('Invoice not found or already deleted', HTTP_STATUS.NOT_FOUND);
      }
      throw err;
    }
  },

  async updateInvoice(id, data, userId) {
    if (!userId) throw new Error('userId is required');
    if (!id || (!mongoose.Types.ObjectId.isValid(id) && typeof id !== 'string')) {
      throw new AppError('Invalid Invoice ID format', HTTP_STATUS.BAD_REQUEST);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new AppError('Invalid update payload', HTTP_STATUS.BAD_REQUEST);
    }

    const query = mongoose.Types.ObjectId.isValid(id) ? { _id: id, userId } : { invoiceNumber: id, userId };
    const existing = await SalesInvoice.findOne(query).exec();
    if (!existing) {
      throw new AppError('Invoice not found', HTTP_STATUS.NOT_FOUND);
    }
    if (existing.status === 'Cancelled' || existing.isDeleted) {
      throw new AppError('Cannot edit a cancelled invoice. Cancelled invoices are immutable accounting records.', HTTP_STATUS.BAD_REQUEST);
    }

    const ALLOWED_FIELDS = ['customerName', 'customerMobile', 'customerAddress', 'notes'];
    const disallowed = Object.keys(data).filter((k) => !ALLOWED_FIELDS.includes(k));
    if (disallowed.length > 0) {
      throw new AppError(`Disallowed field(s) in invoice update: ${disallowed.join(', ')}. Invoices are immutable accounting records; only metadata can be modified.`, HTTP_STATUS.BAD_REQUEST);
    }

    const payload = {};
    for (const key of ALLOWED_FIELDS) {
      if (data[key] !== undefined) {
        payload[key] = typeof data[key] === 'string' ? data[key].trim() : data[key];
      }
    }

    if (Object.keys(payload).length === 0) {
      throw new AppError('No valid fields provided for update', HTTP_STATUS.BAD_REQUEST);
    }

    const updatedInvoice = await SalesInvoice.findOneAndUpdate(
      query,
      { $set: payload },
      { returnDocument: 'after', runValidators: true }
    ).exec();

    if (!updatedInvoice) {
      throw new AppError('Invoice not found', HTTP_STATUS.NOT_FOUND);
    }

    return updatedInvoice;
  },

  async getGstDocumentSummary(userId, filters = {}) {
    if (!userId) throw new Error('userId is required');

    const query = { userId };
    if (filters.dateFrom || filters.dateTo) {
      // Whole Indian calendar days, whatever the server's timezone
      query.date = {};
      if (filters.dateFrom) {
        const fromDate = parseIstDay(String(filters.dateFrom));
        if (!fromDate) throw new AppError('Please choose a valid start date.', HTTP_STATUS.BAD_REQUEST);
        query.date.$gte = fromDate;
      }
      if (filters.dateTo) {
        const toDate = parseIstDay(String(filters.dateTo), { end: true });
        if (!toDate) throw new AppError('Please choose a valid end date.', HTTP_STATUS.BAD_REQUEST);
        query.date.$lte = toDate;
      }
    }

    if (filters.period) {
      const safePeriod = sanitizeSearchInput(filters.period, 20, 'Period');
      if (safePeriod) {
        query.invoiceNumber = { $regex: new RegExp(`^[A-Za-z]${escapeRegex(safePeriod)}\\d+$`) };
      }
    }

    // Invoice numbers are compared as numbers inside the text (INV9 before INV10)
    const numericOrder = { locale: 'en', numericOrdering: true };
    const firstLast = (dir) => SalesInvoice.findOne(query).select('invoiceNumber').sort({ invoiceNumber: dir }).collation(numericOrder).lean().exec();
    const cancelledQuery = { ...query, status: 'Cancelled' };
    const [totalIssued, cancelledCount, first, last, cancelledList] = await Promise.all([
      SalesInvoice.countDocuments(query),
      SalesInvoice.countDocuments(cancelledQuery),
      firstLast(1),
      firstLast(-1),
      SalesInvoice.find(cancelledQuery)
        .select('invoiceNumber date totalAmount status cancelledAt cancellationReason customerName customerMobile')
        .sort({ invoiceNumber: 1 })
        .collation(numericOrder)
        .limit(500)
        .lean()
        .exec(),
    ]);
    const netIssued = Math.max(0, totalIssued - cancelledCount);

    const fromSerialNo = first?.invoiceNumber ?? null;
    const toSerialNo = last?.invoiceNumber ?? null;

    return {
      natureOfDocument: 'Invoices for outward supply (Sales Invoices)',
      fromSerialNo,
      toSerialNo,
      totalIssued,
      cancelledCount,
      netIssued,
      cancelledInvoices: cancelledList.map((i) => ({
        invoiceNumber: i.invoiceNumber,
        date: i.date,
        customerName: i.customerName,
        customerMobile: i.customerMobile,
        totalAmount: i.totalAmount,
        cancelledAt: i.cancelledAt,
        cancellationReason: i.cancellationReason,
      })),
    };
  },

  async restoreInvoice(id, userId, docOverride = null) {
    if (!userId) throw new Error('userId is required');

    if (docOverride && docOverride.userId && String(docOverride.userId) !== String(userId)) {
      throw new AppError('Invoice tenant ownership mismatch during restoration', HTTP_STATUS.FORBIDDEN);
    }

    if (!docOverride && (!id || (!mongoose.Types.ObjectId.isValid(id) && typeof id !== 'string'))) {
      throw new AppError('Invalid invoice ID format', HTTP_STATUS.BAD_REQUEST);
    }

    // 1. Locate existing invoice or use docOverride (strictly scoped by userId)
    let invoice = docOverride;
    if (!invoice) {
      if (mongoose.Types.ObjectId.isValid(id)) {
        invoice = await SalesInvoice.findOne({ _id: id, userId }).exec();
      }
      if (!invoice) {
        invoice = await SalesInvoice.findOne({ invoiceNumber: id, userId }).exec();
      }
    }

    if (!invoice) {
      throw new AppError('Invoice not found for restoration', HTTP_STATUS.NOT_FOUND);
    }

    // Check if invoice exists in DB and is already active with stock deducted
    const existDoc = await SalesInvoice.findOne({ _id: invoice._id, userId }).exec();
    if (
      existDoc &&
      existDoc.isDeleted !== true &&
      existDoc.status !== 'Cancelled' &&
      existDoc.isStockDeducted === true
    ) {
      return {
        success: true,
        message: `Invoice #${existDoc.invoiceNumber} is already active and stock is already deducted.`,
        invoice: existDoc,
      };
    }

    // Preserve cancelled state cleanly when restoring a cancelled invoice snapshot from backup
    if (!existDoc && (invoice.status === 'Cancelled' || invoice.isDeleted === true)) {
      const cancelledObj = typeof invoice.toObject === 'function' ? invoice.toObject() : { ...invoice };
      cancelledObj.userId = userId;
      cancelledObj.isDeleted = true;
      cancelledObj.isStockDeducted = false;
      cancelledObj.status = 'Cancelled';
      const [restoredCancelled] = await SalesInvoice.create([cancelledObj]);
      return {
        success: true,
        message: `Cancelled Invoice #${restoredCancelled.invoiceNumber} restored cleanly without deducting stock.`,
        invoice: restoredCancelled,
      };
    }

    const itemsToDeduct = Array.isArray(invoice.items) ? invoice.items : [];

    // Helper to resolve matching ProductBatch updates across all allocation storage shapes
    const collectBatchTargets = (item) => {
      if (Array.isArray(item.batchAllocations) && item.batchAllocations.length > 0) {
        return item.batchAllocations
          .filter((a) => a && a.batchId && Number(a.quantity) > 0)
          .map((a) => ({
            filter: { _id: a.batchId, userId },
            qty: Number(a.quantity),
            batchNumber: a.batchNumber || item.batchNumber || '',
          }));
      }
      if (item.batchId && Number(item.quantity) > 0) {
        return [{ filter: { _id: item.batchId, userId }, qty: Number(item.quantity), batchNumber: item.batchNumber || '' }];
      }
      if (item.batchNumber && item.productId && Number(item.quantity) > 0) {
        return [{
          filter: { productId: item.productId, batchNumber: item.batchNumber, userId },
          qty: Number(item.quantity),
          batchNumber: item.batchNumber,
        }];
      }
      return [];
    };

    const executeRestore = async (session) => {
      const sessOpt = session ? { session } : {};

      // Atomically re-check / claim non-active invoice inside transaction or before standalone mutations
      let targetExistDoc = existDoc
        ? await SalesInvoice.findOne({ _id: existDoc._id, userId }, null, sessOpt).exec()
        : null;

      if (
        targetExistDoc &&
        targetExistDoc.isDeleted !== true &&
        targetExistDoc.status !== 'Cancelled' &&
        targetExistDoc.isStockDeducted === true
      ) {
        return { alreadyActive: true, invoice: targetExistDoc };
      }

      // 2. Validate current stock availability for ALL items & batches BEFORE modifying anything
      for (const item of itemsToDeduct) {
        const itemQty = Number(item.quantity || 0);
        if (item.productId && itemQty > 0) {
          const prod = await Product.findOne({ _id: item.productId, userId }, null, sessOpt).lean().exec();
          if (!prod) {
            throw new AppError(`Product not found for invoice item '${item.productName || item.productId}'`, HTTP_STATUS.BAD_REQUEST);
          }
          if (Number(prod.totalStock ?? 0) < itemQty) {
            throw new AppError(
              `Insufficient stock to restore Invoice #${invoice.invoiceNumber}. Product '${prod.name || prod.productName}' requires ${itemQty} units, but available stock is ${prod.totalStock}.`,
              HTTP_STATUS.BAD_REQUEST
            );
          }
        }

        for (const target of collectBatchTargets(item)) {
          const batch = await ProductBatch.findOne(target.filter, null, sessOpt).lean().exec();
          if (batch && Number(batch.currentStock ?? 0) < target.qty) {
            throw new AppError(
              `Insufficient stock in batch '${target.batchNumber || batch.batchNumber}' to restore Invoice #${invoice.invoiceNumber}. Requires ${target.qty} units, but available stock is ${batch.currentStock}.`,
              HTTP_STATUS.BAD_REQUEST
            );
          }
        }
      }

      // Claim invoice state atomically when restoring an existing DB record to stop concurrent double-restores
      let claimedClaim = false;
      if (targetExistDoc) {
        const claimed = await SalesInvoice.findOneAndUpdate(
          {
            _id: targetExistDoc._id,
            userId,
            $or: [
              { isDeleted: true },
              { status: 'Cancelled' },
              { isStockDeducted: { $ne: true } },
            ],
          },
          {
            $set: {
              isDeleted: false,
              isStockDeducted: true,
              cancelledAt: null,
              cancellationReason: null,
              cancelledBy: null,
            },
          },
          session ? { session, returnDocument: 'after' } : { returnDocument: 'after' }
        ).exec();

        if (!claimed) {
          const latest = await SalesInvoice.findOne({ _id: targetExistDoc._id, userId }, null, sessOpt).exec();
          return { alreadyActive: true, invoice: latest || targetExistDoc };
        }
        targetExistDoc = claimed;
        claimedClaim = true;
      }

      // 3. Apply conditional atomic inventory deductions (with rollback tracking for standalone mode)
      const deductionStockLedgerEntries = [];
      const appliedProdRollbacks = [];
      const appliedBatchRollbacks = [];

      try {
        for (const item of itemsToDeduct) {
          const itemQty = Number(item.quantity || 0);
          if (item.productId && itemQty > 0) {
            const prod = await Product.findOneAndUpdate(
              { _id: item.productId, userId, totalStock: { $gte: itemQty } },
              { $inc: { totalStock: -itemQty } },
              session ? { session, returnDocument: 'after' } : { returnDocument: 'after' }
            ).exec();

            if (!prod) {
              throw new AppError(
                `Insufficient stock due to concurrent modification while restoring Invoice #${invoice.invoiceNumber}.`,
                HTTP_STATUS.CONFLICT
              );
            }

            appliedProdRollbacks.push({ _id: prod._id, qty: itemQty });
            deductionStockLedgerEntries.push(item);
          }

          for (const target of collectBatchTargets(item)) {
            const updatedBatch = await ProductBatch.findOneAndUpdate(
              { ...target.filter, currentStock: { $gte: target.qty } },
              { $inc: { currentStock: -target.qty } },
              session ? { session, returnDocument: 'after' } : { returnDocument: 'after' }
            ).exec();

            if (updatedBatch) {
              appliedBatchRollbacks.push({ _id: updatedBatch._id, qty: target.qty, prevActive: updatedBatch.isActive });
              if (Number(updatedBatch.currentStock) <= 0) {
                await ProductBatch.updateOne(
                  { _id: updatedBatch._id, userId },
                  { $set: { isActive: false, currentStock: 0 } },
                  sessOpt
                ).exec();
              }
            } else {
              const existingBatch = await ProductBatch.findOne(target.filter, null, sessOpt).lean().exec();
              if (existingBatch) {
                throw new AppError(
                  `Insufficient batch stock due to concurrent modification while restoring Invoice #${invoice.invoiceNumber}.`,
                  HTTP_STATUS.CONFLICT
                );
              }
            }
          }
        }
      } catch (deductErr) {
        if (!session) {
          for (const b of appliedBatchRollbacks) {
            await ProductBatch.updateOne(
              { _id: b._id, userId },
              { $inc: { currentStock: b.qty }, $set: { isActive: true } }
            ).catch(() => {});
          }
          for (const p of appliedProdRollbacks) {
            await Product.updateOne(
              { _id: p._id, userId },
              { $inc: { totalStock: p.qty } }
            ).catch(() => {});
          }
          if (claimedClaim && targetExistDoc) {
            await SalesInvoice.updateOne(
              { _id: targetExistDoc._id, userId },
              {
                $set: {
                  isDeleted: Boolean(existDoc?.isDeleted),
                  status: existDoc?.status || 'Cancelled',
                  isStockDeducted: Boolean(existDoc?.isStockDeducted),
                  cancelledAt: existDoc?.cancelledAt || null,
                  cancellationReason: existDoc?.cancellationReason || null,
                  cancelledBy: existDoc?.cancelledBy || null,
                },
              }
            ).catch(() => {});
          }
        }
        throw deductErr;
      }

      // 4. Stock history: one INVOICE_RESTORE_DEDUCTION row for every batch the stock is taken from again
      const restoreRows = await buildStockMovementRows({
        userId,
        session,
        transactionType: 'INVOICE_RESTORE_DEDUCTION',
        direction: -1,
        invoice,
        lines: deductionStockLedgerEntries.map((item) => (
          Array.isArray(item.batchAllocations) && item.batchAllocations.length > 0
            ? item
            : { ...(item.toObject ? item.toObject() : item), batchAllocations: item.batchId ? [{ batchId: item.batchId, batchNumber: item.batchNumber, quantity: item.quantity, purchaseRate: item.purchaseCostRate, sellingPrice: item.unitPrice }] : [] }
        )),
        stockIsAfterMovement: true,
        reason: `Invoice #${invoice.invoiceNumber} restored`,
        createdBy: 'System (Invoice Restore)',
        timestamp: new Date(),
      });
      if (restoreRows.length > 0) {
        await StockLedger.insertMany(restoreRows, sessOpt);
      }

      // 5. Re-link converted CustomerPayment advance records created by cancelInvoice (prevents payment double-counting)
      const targetInvId = targetExistDoc ? targetExistDoc._id : invoice._id;
      const payRef = `PAY-BILL-${invoice.invoiceNumber}`;
      const invoicePayments = await CustomerPayment.find(
        {
          userId,
          $or: [
            { invoiceId: targetInvId },
            { refNo: payRef },
            { invoiceNumber: invoice.invoiceNumber },
          ],
          isDeleted: { $ne: true },
          status: { $ne: 'Cancelled' },
        },
        null,
        sessOpt
      ).exec();

      let linkedPaidSum = 0;
      for (const pay of invoicePayments) {
        const payAmt = Math.max(0, Number(pay.amount || 0));
        const wasConvertedByCancel =
          pay.paymentType === 'ADVANCE' &&
          !pay.invoiceId &&
          (String(pay.notes || '').includes(`[Invoice ${invoice.invoiceNumber} Cancelled:`) ||
            pay.refNo === payRef ||
            pay.invoiceNumber === invoice.invoiceNumber);

        if (wasConvertedByCancel) {
          const restoreTag = `[Invoice ${invoice.invoiceNumber} Restored: Linked back from advance credit]`;
          const updatedNotes = pay.notes ? `${pay.notes} | ${restoreTag}` : restoreTag;
          await CustomerPayment.updateOne(
            { _id: pay._id, userId },
            {
              $set: {
                paymentType: 'INVOICE_PAYMENT',
                invoiceId: targetInvId,
                notes: updatedNotes,
                updatedAt: new Date(),
              },
            },
            sessOpt
          ).exec();
          linkedPaidSum += payAmt;
        } else if (pay.paymentType === 'INVOICE_PAYMENT') {
          linkedPaidSum += payAmt;
        }
      }

      // 6. Compute legitimate payment status & due amount without forcing Paid
      const baseDoc = targetExistDoc || invoice;
      const invTotal = Math.max(0, normalizeMoney(baseDoc.grandTotal || baseDoc.totalAmount || 0));
      const rawPaid = linkedPaidSum > 0
        ? linkedPaidSum
        : Math.max(0, normalizeMoney(baseDoc.paidAmount || 0));
      const effectivePaid = Math.min(invTotal, normalizeMoney(rawPaid));
      const effectiveDue = Math.max(0, normalizeMoney(invTotal - effectivePaid));
      let restoredStatus = calculateInvoicePaymentStatus(invTotal, effectivePaid, effectiveDue, '');
      if (!targetExistDoc && invoice.status === 'Unpaid' && effectivePaid === 0 && effectiveDue > 0) {
        restoredStatus = 'Unpaid';
      }
      const restoredDueStatus = effectiveDue <= 0 ? 'No Due' : 'Due In 30 Days';

      let updatedInvoice;
      if (targetExistDoc) {
        targetExistDoc.isDeleted = false;
        targetExistDoc.isStockDeducted = true;
        targetExistDoc.cancelledAt = null;
        targetExistDoc.cancellationReason = null;
        targetExistDoc.cancelledBy = null;
        targetExistDoc.paidAmount = effectivePaid;
        targetExistDoc.dueAmount = effectiveDue;
        targetExistDoc.dueStatus = restoredDueStatus;
        targetExistDoc.status = restoredStatus;
        updatedInvoice = session ? await targetExistDoc.save({ session }) : await targetExistDoc.save();
      } else {
        const cleanDoc = typeof invoice.toObject === 'function' ? invoice.toObject() : { ...invoice };
        delete cleanDoc.isActive;
        cleanDoc.userId = userId;
        cleanDoc.isDeleted = false;
        cleanDoc.isStockDeducted = true;
        cleanDoc.cancelledAt = null;
        cleanDoc.cancellationReason = null;
        cleanDoc.cancelledBy = null;
        cleanDoc.paidAmount = effectivePaid;
        cleanDoc.dueAmount = effectiveDue;
        cleanDoc.dueStatus = restoredDueStatus;
        cleanDoc.status = restoredStatus;
        const createdDocs = await SalesInvoice.create([cleanDoc], sessOpt);
        updatedInvoice = createdDocs[0];
      }

      return { alreadyActive: false, invoice: updatedInvoice };
    };

    const restoreResult = await runExclusive(userId, () => withRetriedTransaction(executeRestore));
    if (restoreResult.alreadyActive) {
      return {
        success: true,
        message: `Invoice #${restoreResult.invoice.invoiceNumber} is already active and stock is already deducted.`,
        invoice: restoreResult.invoice,
      };
    }

    const updatedInvoice = restoreResult.invoice;

    // 7. Recalculate customer balance cleanly
    if (updatedInvoice?.customerId) {
      await customerService.calculateCustomerBalance(updatedInvoice.customerId, userId);
    } else if (updatedInvoice?.customerMobile && updatedInvoice?.customerType !== 'WALK_IN') {
      const custDoc = await Customer.findOne({ userId, mobile: updatedInvoice.customerMobile }).exec();
      if (custDoc) {
        await customerService.calculateCustomerBalance(custDoc._id, userId);
      }
    }

    return {
      success: true,
      message: `Invoice #${updatedInvoice.invoiceNumber} restored successfully and inventory deductions reapplied.`,
      invoice: updatedInvoice,
    };
  },
};
