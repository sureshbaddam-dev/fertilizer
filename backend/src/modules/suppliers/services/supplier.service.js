import mongoose from 'mongoose';
import { Supplier } from '../models/supplier.model.js';
import { SupplierLedger } from '../models/supplierLedger.model.js';
import { PurchaseItem } from '../../purchases/models/purchaseItem.model.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { logger } from '../../../config/logger.config.js';
import { parseTransactionTimestamp, getEffectiveTransactionTimestamp } from '../../../utils/dateUtils.js';
import { createSafeSearchRegex } from '../../../utils/regex.utils.js';
import { withRetriedTransaction } from '../../../utils/transaction.utils.js';
import { runExclusive } from '../../../utils/exclusive.utils.js';
import { roundPaise, toPaise, formatAmount } from '../../../utils/money.js';

// Supplier amounts are kept exact to the paisa
const normalizeMoney = roundPaise;

/** The supplier's opening balance row (one per supplier, edited in place). */
export const isSupplierOpeningEntry = (e) => e?.transactionType === 'ADJUSTMENT' && e?.referenceNumber === 'OPENING';

/**
 * Ledger order: the opening balance always comes first (it is the balance brought forward, even when a
 * bill is dated before it), then by transaction date, then by entry time, then by record id.
 */
export function compareSupplierLedgerEntries(a, b) {
  const openA = isSupplierOpeningEntry(a) ? 0 : 1;
  const openB = isSupplierOpeningEntry(b) ? 0 : 1;
  if (openA !== openB) return openA - openB;
  const timeA = getEffectiveTransactionTimestamp(a).getTime();
  const timeB = getEffectiveTransactionTimestamp(b).getTime();
  if (timeA !== timeB) return timeA - timeB;
  const createdA = new Date(a.createdAt || 0).getTime();
  const createdB = new Date(b.createdAt || 0).getTime();
  if (createdA !== createdB) return createdA - createdB;
  return (a._id?.toString() || '').localeCompare(b._id?.toString() || '');
}

/**
 * Splits what is owed to a supplier into "overdue" (older than 30 days) and "due within 30 days".
 * The amount owed is the ledger balance, so payments made without naming a bill count too. Payments are
 * taken to settle the oldest bills first, so the balance is matched to the newest bills (each up to what
 * is still open on it); whatever is left is the opening balance, aged by its date.
 */
export function ageSupplierBalance({ balance, bills = [], openingDate = null, now = new Date() }) {
  const cutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  let left = Math.max(0, normalizeMoney(balance));
  let overdue = 0;
  let dueSoon = 0;
  const newestFirst = [...bills].sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
  for (const bill of newestFirst) {
    if (left <= 0) break;
    const part = Math.min(left, Math.max(0, normalizeMoney(bill.open)));
    if (part <= 0) continue;
    if (new Date(bill.date) < cutoff) overdue += part;
    else dueSoon += part;
    left = normalizeMoney(left - part);
  }
  if (left > 0) {
    if (openingDate && new Date(openingDate) < cutoff) overdue += left;
    else dueSoon += left;
  }
  return { overdueAmount: normalizeMoney(overdue), dueIn30Days: normalizeMoney(dueSoon) };
}

/**
 * Recalculates paid and due amounts of a purchase: what was paid with the bill itself, plus every
 * later payment linked to it. Runs inside the caller's transaction when a session is given.
 */
export async function recalculatePurchasePaymentTotals(purchaseId, userId, session = null) {
  if (!purchaseId) return;
  const opt = session ? { session } : {};
  const { Purchase } = await import('../../purchases/models/purchase.model.js');
  const purchase = await Purchase.findOne({ _id: purchaseId, userId }, null, opt).exec();
  if (!purchase) return;

  const entries = await SupplierLedger.find(
    { userId, purchaseId: purchase._id, transactionType: { $in: ['PURCHASE', 'PAYMENT'] }, isDeleted: { $ne: true } },
    null,
    opt
  ).lean().exec();
  const billEntry = entries.find((e) => e.transactionType === 'PURCHASE');
  const total = Number(purchase.totalInvoiceAmount || 0);
  const advanceUsed = Number(purchase.advanceUsed || 0);
  // Purchases saved before initialPaidTowardPurchase existed: the bill's ledger entry recorded its due
  const paidWithBill = purchase.initialPaidTowardPurchase ?? (billEntry ? Math.max(0, total - advanceUsed - Number(billEntry.dueAmount || 0)) : 0);
  const laterPayments = entries.filter((e) => e.transactionType === 'PAYMENT').reduce((sum, p) => sum + Number(p.paidAmount || 0), 0);
  // paidAmount is the money actually handed over (with the bill and later); part of the money paid with
  // the bill may have cleared older dues, so only paidWithBill counts toward this bill's due.
  const cashWithBill = billEntry ? Number(billEntry.paidAmount || 0) : paidWithBill;

  purchase.paidAmount = roundPaise(Math.max(cashWithBill, paidWithBill) + laterPayments);
  purchase.dueAmount = Math.max(0, roundPaise(total - advanceUsed - paidWithBill - laterPayments - Number(purchase.returnAmount || 0)));
  await purchase.save(opt);
}

/**
 * A payment linked to one purchase bill may not be more than what is still due on that bill.
 * The bill's figures are recalculated first, inside the same transaction, so they are current.
 * (A payment not linked to a bill may still be more than what is owed: it becomes an advance.)
 */
async function assertPaymentFitsPurchase(purchaseId, userId, amount, session = null) {
  const opt = session ? { session } : {};
  await recalculatePurchasePaymentTotals(purchaseId, userId, session);
  const { Purchase } = await import('../../purchases/models/purchase.model.js');
  const purchase = await Purchase.findOne({ _id: purchaseId, userId }, 'dueAmount purchaseNumber supplierInvoiceNumber', opt).lean().exec();
  const due = Number(purchase?.dueAmount || 0);
  if (toPaise(amount) > toPaise(due)) {
    const billNo = purchase?.supplierInvoiceNumber || purchase?.purchaseNumber || '';
    throw new AppError(
      `This payment of ₹${formatAmount(amount)} is more than the ₹${formatAmount(due)} still due on bill ${billNo}. `
        + 'Record any extra amount as a payment that is not linked to a bill; it is kept as an advance.',
      HTTP_STATUS.BAD_REQUEST
    );
  }
}

/** Reads an opening balance change from a supplier update; null when the update has none. */
function readSupplierOpeningUpdate(data) {
  const has = (k) => data[k] !== undefined;
  if (!has('openingBalance') && !has('openingBalanceType') && !has('openingBalanceDate')) return null;
  const result = {};
  if (has('openingBalance')) {
    const raw = data.openingBalance === '' || data.openingBalance === null ? 0 : Number(data.openingBalance);
    if (!Number.isFinite(raw) || raw < 0) {
      throw new AppError('Opening balance must be zero or more', HTTP_STATUS.BAD_REQUEST);
    }
    result.amount = roundPaise(raw);
  }
  if (has('openingBalanceType')) {
    if (!['DUE', 'ADVANCE'].includes(data.openingBalanceType)) {
      throw new AppError('Opening balance type must be DUE or ADVANCE', HTTP_STATUS.BAD_REQUEST);
    }
    result.type = data.openingBalanceType;
  }
  if (has('openingBalanceDate') && data.openingBalanceDate !== '' && data.openingBalanceDate !== null) {
    const date = new Date(data.openingBalanceDate);
    if (Number.isNaN(date.getTime())) {
      throw new AppError('Opening balance date is not a valid date', HTTP_STATUS.BAD_REQUEST);
    }
    result.date = date;
  }
  return result;
}

export const supplierService = {
  async getAllSuppliers(query = {}, userId) {
    if (!userId) throw new Error('userId is required');
    const filter = { userId };
    if (query.search) {
      const searchRegex = createSafeSearchRegex(query.search, 'i', 100, 'Search query');
      if (searchRegex) {
        filter.$or = [
          { name: searchRegex },
          { companyName: searchRegex },
          { mobile: searchRegex },
        ];
      }
    }
    if (query.status === 'active') filter.isActive = true;
    if (query.status === 'inactive') filter.isActive = false;

    const sort = { name: 1 };
    const suppliersDocs = await Supplier.find(filter).sort(sort).lean().exec();

    // Per-supplier totals are added up by the database; the ledger rows themselves are not loaded.
    // Same rules as before: money paid with a bill counts as a payment, except automatic PAY-PUR- rows.
    // The opening balance (an ADJUSTMENT row) is neither a purchase nor a payment: it is shown on its own.
    const num = (field) => ({ $ifNull: [field, 0] });
    const isType = (t) => ({ $eq: ['$transactionType', t] });
    const countsAsPayment = {
      $and: [
        { $gt: [num('$paidAmount'), 0] },
        { $not: [isType('ADJUSTMENT')] },
        { $not: [{ $and: [isType('PAYMENT'), { $eq: [{ $substrCP: [{ $ifNull: ['$referenceNumber', ''] }, 0, 8] }, 'PAY-PUR-'] }] }] },
      ],
    };
    const ledgerTotals = suppliersDocs.length === 0 ? [] : await SupplierLedger.aggregate([
      { $match: {
        userId: new mongoose.Types.ObjectId(String(userId)),
        supplierId: { $in: suppliersDocs.map((sup) => sup._id) },
        isDeleted: { $ne: true },
      } },
      { $group: {
        _id: '$supplierId',
        gross: { $sum: { $cond: [isType('PURCHASE'), num('$purchaseAmount'), 0] } },
        returns: { $sum: { $cond: [isType('RETURN'), num('$returnAmount'), 0] } },
        refunds: { $sum: { $cond: [isType('REFUND'), num('$refundAmount'), 0] } },
        openingPayable: { $sum: { $cond: [isType('ADJUSTMENT'), num('$purchaseAmount'), 0] } },
        openingAdvance: { $sum: { $cond: [isType('ADJUSTMENT'), num('$paidAmount'), 0] } },
        payments: { $sum: { $cond: [countsAsPayment, num('$paidAmount'), 0] } },
        lastPurchaseDate: { $max: { $cond: [isType('PURCHASE'), '$date', null] } },
        // Latest payment: documents compare by date first
        lastPayment: { $max: { $cond: [countsAsPayment, { date: '$date', amount: '$paidAmount' }, null] } },
      } },
    ]);
    const totalsBySupplier = new Map(ledgerTotals.map((t) => [String(t._id), t]));

    let overallOutstanding = 0;
    let overallGrossPurchases = 0;
    let overallReturns = 0;
    let overallPayments = 0;
    let overallRefunds = 0;

    const enrichedSuppliers = suppliersDocs.map((supObj) => {
      const t = totalsBySupplier.get(supObj._id.toString()) || {};
      const supGrossPurchases = Number(t.gross) || 0;
      const supReturns = Number(t.returns) || 0;
      const supTotalPayments = Number(t.payments) || 0;
      const supTotalRefunds = Number(t.refunds) || 0;
      const lastPurchaseDate = t.lastPurchaseDate || null;
      const lastPaymentDate = t.lastPayment?.date || null;
      const lastPaymentAmount = Number(t.lastPayment?.amount) || 0;

      const due = Number(supObj.outstandingBalance) || 0;
      overallOutstanding += due;
      overallGrossPurchases += supGrossPurchases;
      overallReturns += supReturns;
      overallPayments += supTotalPayments;
      overallRefunds += supTotalRefunds;

      return {
        ...supObj,
        grossPurchases: normalizeMoney(supGrossPurchases),
        totalPurchases: normalizeMoney(supGrossPurchases),
        purchaseReturns: normalizeMoney(supReturns),
        netPurchases: normalizeMoney(supGrossPurchases - supReturns),
        totalPayments: normalizeMoney(supTotalPayments),
        totalRefunds: normalizeMoney(supTotalRefunds),
        openingPayable: normalizeMoney(Number(t.openingPayable) || 0),
        openingAdvance: normalizeMoney(Number(t.openingAdvance) || 0),
        lastPurchaseDate,
        lastPaymentDate,
        lastPaymentAmount,
      };
    });

    let finalSuppliers = enrichedSuppliers;
    if (query.status === 'outstanding') {
      finalSuppliers = enrichedSuppliers.filter((s) => (s.outstandingBalance || 0) > 0);
    } else if (query.status === 'nodue') {
      finalSuppliers = enrichedSuppliers.filter((s) => (s.outstandingBalance || 0) <= 0);
    }

    const activeCount = enrichedSuppliers.filter((s) => s.isActive !== false).length;
    const inactiveCount = enrichedSuppliers.filter((s) => s.isActive === false).length;

    return {
      suppliers: finalSuppliers,
      total: finalSuppliers.length,
      summaryStats: {
        totalSuppliers: enrichedSuppliers.length,
        activeSuppliers: activeCount,
        inactiveSuppliers: inactiveCount,
        totalOutstandingDue: normalizeMoney(overallOutstanding),
        grossPurchasesAmount: normalizeMoney(overallGrossPurchases),
        totalPurchasesAmount: normalizeMoney(overallGrossPurchases),
        purchaseReturnsAmount: normalizeMoney(overallReturns),
        netPurchasesAmount: normalizeMoney(overallGrossPurchases - overallReturns),
        totalPaymentsAmount: normalizeMoney(overallPayments),
        totalRefundsAmount: normalizeMoney(overallRefunds),
      },
    };
  },

  async getSupplierById(id, userId) {
    if (!userId) throw new Error('userId is required');
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError('Invalid Supplier ID format', HTTP_STATUS.BAD_REQUEST);
    }
    const supplier = await Supplier.findOne({ _id: id, userId }).exec();
    if (!supplier) {
      throw new AppError('Supplier not found', HTTP_STATUS.NOT_FOUND);
    }
    return supplier;
  },

  async createSupplier(data, userId) {
    if (!userId) throw new Error('userId is required');

    const mobileTrim = (data.mobile || '').toString().replace(/\s+/g, '').trim();
    if (mobileTrim && !data.allowDuplicateMobile) {
      const existingMobile = await Supplier.findOne({ userId, mobile: mobileTrim, isActive: true }).exec();
      if (existingMobile) {
        throw new AppError(`Supplier with mobile number '${mobileTrim}' already exists`, HTTP_STATUS.CONFLICT);
      }
    }

    const nameTrim = (data.name || '').toString().trim();
    // Balances come from the ledger only; they can never be set by the request
    const { companyName, contactPerson, email, gstin, address } = data;
    const supplierData = { userId, name: nameTrim, mobile: mobileTrim, companyName: companyName || contactPerson, email, gstin, address };
    const openingBalance = data.openingBalance === undefined || data.openingBalance === '' ? 0 : roundPaise(Number(data.openingBalance));
    if (!Number.isFinite(Number(data.openingBalance ?? 0)) || openingBalance < 0) {
      throw new AppError('Opening balance must be zero or more', HTTP_STATUS.BAD_REQUEST);
    }
    const openingIsAdvance = data.openingBalanceType === 'ADVANCE';
    // The opening balance is a ledger entry, so the balance stays derived from the ledger
    const createWithOpening = (extra = {}) => withRetriedTransaction(async (session) => {
      const opt = session ? { session } : {};
      const [supplier] = await Supplier.create([{ ...supplierData, ...extra }], opt);
      if (openingBalance > 0) {
        await SupplierLedger.create([{
          userId,
          supplierId: supplier._id,
          transactionType: 'ADJUSTMENT',
          purchaseAmount: openingIsAdvance ? 0 : openingBalance,
          paidAmount: openingIsAdvance ? openingBalance : 0,
          runningBalance: 0,
          referenceNumber: 'OPENING',
          notes: openingIsAdvance ? 'Opening advance with supplier' : 'Opening balance due to supplier',
          date: data.openingBalanceDate ? new Date(data.openingBalanceDate) : new Date(),
        }], opt);
        await this.calculateSupplierBalance(supplier._id, userId, session);
        return await Supplier.findOne({ _id: supplier._id, userId }, null, opt);
      }
      return supplier;
    });
    try {
      return await createWithOpening();
    } catch (err) {
      // Indexes are never dropped while the app runs. An old unique index on mobile numbers is removed
      // during maintenance with src/scripts/dropLegacySupplierMobileIndex.js (see DEPLOYMENT notes).
      if (err.code === 11000 && (err.keyPattern?.mobile || String(err.message || '').includes('mobile'))) {
        logger.error('[Supplier] Duplicate mobile refused by an old unique index on suppliers; run the maintenance script');
        throw new AppError(`Another supplier already uses mobile number '${mobileTrim}'.`, HTTP_STATUS.CONFLICT);
      }
      throw err;
    }
  },

  async updateSupplier(id, data, userId) {
    if (!userId) throw new Error('userId is required');
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError('Invalid Supplier ID format', HTTP_STATUS.BAD_REQUEST);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new AppError('Invalid update payload', HTTP_STATUS.BAD_REQUEST);
    }

    const OPENING_FIELDS = ['openingBalance', 'openingBalanceType', 'openingBalanceDate'];
    const ALLOWED_FIELDS = ['name', 'companyName', 'contactPerson', 'mobile', 'email', 'gstin', 'address', ...OPENING_FIELDS];
    const disallowed = Object.keys(data).filter((k) => !ALLOWED_FIELDS.includes(k));
    if (disallowed.length > 0) {
      throw new AppError(`Disallowed field(s) in supplier update: ${disallowed.join(', ')}`, HTTP_STATUS.BAD_REQUEST);
    }

    const payload = {};
    if (data.name !== undefined) {
      const trimmed = String(data.name).trim();
      if (!trimmed) throw new AppError('Supplier name cannot be empty', HTTP_STATUS.BAD_REQUEST);
      payload.name = trimmed;
    }
    if (data.companyName !== undefined || data.contactPerson !== undefined) {
      payload.companyName = String(data.companyName || data.contactPerson || '').trim();
    }
    if (data.mobile !== undefined) {
      const trimmedMobile = String(data.mobile).replace(/\s+/g, '').trim();
      if (!trimmedMobile) throw new AppError('Supplier mobile cannot be empty', HTTP_STATUS.BAD_REQUEST);
      payload.mobile = trimmedMobile;
    }
    if (data.email !== undefined) payload.email = String(data.email).trim().toLowerCase();
    if (data.gstin !== undefined) payload.gstin = String(data.gstin).trim().toUpperCase();
    if (data.address !== undefined) payload.address = String(data.address).trim();

    const opening = readSupplierOpeningUpdate(data);

    if (Object.keys(payload).length === 0 && !opening) {
      throw new AppError('No valid fields provided for update', HTTP_STATUS.BAD_REQUEST);
    }

    if (!opening) {
      const supplier = await Supplier.findOneAndUpdate({ _id: id, userId }, { $set: payload }, { returnDocument: 'after' }).exec();
      if (!supplier) {
        throw new AppError('Supplier not found', HTTP_STATUS.NOT_FOUND);
      }
      return supplier;
    }

    // The opening balance is the supplier's single OPENING ledger row. It is changed in place, never
    // added again, and the balance is derived from the ledger again, all in one transaction.
    return await runExclusive(`supplier-opening:${userId}`, () => withRetriedTransaction(async (session) => {
      const opt = session ? { session } : {};
      // Writing the supplier first takes its lock, so two edits of the same supplier cannot both add a row
      const supplier = await Supplier.findOneAndUpdate(
        { _id: id, userId },
        { $set: { ...payload, updatedAt: new Date() } },
        { ...opt, returnDocument: 'after' }
      ).exec();
      if (!supplier) {
        throw new AppError('Supplier not found', HTTP_STATUS.NOT_FOUND);
      }

      const rows = await SupplierLedger.find(
        { userId, supplierId: supplier._id, transactionType: 'ADJUSTMENT', referenceNumber: 'OPENING', isDeleted: { $ne: true } },
        null,
        opt
      ).exec();
      if (rows.length > 1) {
        throw new AppError(
          'This supplier has more than one opening balance entry, so it cannot be changed here. Please contact support.',
          HTTP_STATUS.CONFLICT
        );
      }

      const existing = rows[0] || null;
      const currentIsAdvance = existing ? Number(existing.paidAmount || 0) > 0 && Number(existing.purchaseAmount || 0) === 0 : false;
      const amount = opening.amount ?? (existing ? roundPaise(Number(existing.purchaseAmount || 0) + Number(existing.paidAmount || 0)) : 0);
      const isAdvance = opening.type ? opening.type === 'ADVANCE' : currentIsAdvance;
      const fields = {
        purchaseAmount: isAdvance ? 0 : amount,
        paidAmount: isAdvance ? amount : 0,
        notes: isAdvance ? 'Opening advance with supplier' : 'Opening balance due to supplier',
      };
      if (opening.date) fields.date = opening.date;

      if (existing) {
        await SupplierLedger.updateOne({ _id: existing._id, userId }, { $set: fields }, opt);
      } else if (amount > 0) {
        await SupplierLedger.create([{
          userId,
          supplierId: supplier._id,
          transactionType: 'ADJUSTMENT',
          runningBalance: 0,
          referenceNumber: 'OPENING',
          date: opening.date || supplier.createdAt || new Date(),
          ...fields,
        }], opt);
      }

      await this.calculateSupplierBalance(supplier._id, userId, session);
      return await Supplier.findOne({ _id: supplier._id, userId }, null, opt).exec();
    }));
  },

  async deactivateSupplier(id, userId) {
    if (!userId) throw new Error('userId is required');
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError('Invalid Supplier ID format', HTTP_STATUS.BAD_REQUEST);
    }
    const supplier = await Supplier.findOne({ _id: id, userId }).exec();
    if (!supplier) {
      throw new AppError('Supplier not found', HTTP_STATUS.NOT_FOUND);
    }

    supplier.isActive = false;
    supplier.deletedAt = new Date();
    supplier.deletedBy = userId;
    await supplier.save();
    logger.info(`🔒 Soft Deleted Supplier '${supplier.name}' [${id}]`);
    return supplier;
  },

  async restoreSupplier(id, userId) {
    if (!userId) throw new Error('userId is required');
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError('Invalid Supplier ID format', HTTP_STATUS.BAD_REQUEST);
    }
    const supplier = await Supplier.findOne({ _id: id, userId }).exec();
    if (!supplier) {
      throw new AppError('Supplier not found', HTTP_STATUS.NOT_FOUND);
    }

    supplier.isActive = true;
    supplier.deletedAt = null;
    supplier.deletedBy = null;
    await supplier.save();
    logger.info(`🔓 Restored Supplier '${supplier.name}' [${id}]`);
    return supplier;
  },

  async getSupplierLedger(supplierId, query = {}, userId) {
    if (!userId) throw new Error('userId is required');
    if (!supplierId || !mongoose.Types.ObjectId.isValid(supplierId)) {
      throw new AppError('Invalid Supplier ID format', HTTP_STATUS.BAD_REQUEST);
    }

    const supplier = await Supplier.findOne({ _id: supplierId, userId }).exec();
    if (!supplier) {
      throw new AppError('Supplier not found', HTTP_STATUS.NOT_FOUND);
    }

    const filter = { userId, supplierId, isDeleted: { $ne: true } };

    let allLedgerDocs = [];
    try {
      allLedgerDocs = await SupplierLedger.find(filter)
        .populate({ path: 'purchaseId', match: { userId } })
        .populate({
          path: 'returnId',
          match: { userId },
          populate: { path: 'productId', select: 'name brandId categoryId' },
        })
        .sort({ date: 1, createdAt: 1, _id: 1 })
        .lean()
        .exec();

      // Opening balance first, then by date (see compareSupplierLedgerEntries)
      allLedgerDocs.sort(compareSupplierLedgerEntries);
    } catch (err) {
      logger.error({ err }, 'Error fetching supplier ledger entries');
      allLedgerDocs = [];
    }

    const purchaseIds = allLedgerDocs.map((e) => e.purchaseId?._id).filter(Boolean);

    let allPurchaseItems = [];
    let allLinkedPayments = [];

    if (purchaseIds.length > 0) {
      try {
        [allPurchaseItems, allLinkedPayments] = await Promise.all([
          PurchaseItem.find({ userId, purchaseId: { $in: purchaseIds } }).populate('productId').lean().exec(),
          SupplierLedger.find({ userId, purchaseId: { $in: purchaseIds }, transactionType: 'PAYMENT', isDeleted: { $ne: true } }).lean().exec(),
        ]);
      } catch (err) {
        logger.error({ err }, 'Error batch fetching purchase items/payments for supplier ledger');
      }
    }

    const itemsMap = new Map();
    allPurchaseItems.forEach((pi) => {
      const pKey = pi.purchaseId?.toString();
      if (pKey) {
        if (!itemsMap.has(pKey)) itemsMap.set(pKey, []);
        itemsMap.get(pKey).push(pi);
      }
    });

    const paymentsMap = new Map();
    allLinkedPayments.forEach((lp) => {
      const pKey = lp.purchaseId?.toString();
      if (pKey) {
        if (!paymentsMap.has(pKey)) paymentsMap.set(pKey, []);
        paymentsMap.get(pKey).push(lp);
      }
    });

    // Track FIFO credit usage from subsequent purchases
    let totalAdvanceUsedPool = allLedgerDocs
      .filter((e) => e.transactionType === 'PURCHASE')
      .reduce((acc, p) => acc + (Number(p.advanceUsed || p.purchaseId?.advanceUsed) || 0), 0);

    const returnCreditUsageMap = new Map();
    allLedgerDocs
      .filter((e) => e.transactionType === 'RETURN')
      .forEach((r) => {
        const retAmt = Number(r.returnAmount || r.returnValue) || 0;
        const refAmt = Number(r.refundAmount || r.returnId?.refundedAmount) || 0;
        const unrefunded = Math.max(0, retAmt - refAmt);
        const used = Math.min(unrefunded, totalAdvanceUsedPool);
        totalAdvanceUsedPool = Math.max(0, totalAdvanceUsedPool - used);
        const rKey = r._id?.toString();
        if (rKey) {
          returnCreditUsageMap.set(rKey, {
            creditUsed: used,
            availableCredit: Math.max(0, unrefunded - used),
            isCreditUsed: unrefunded > 0 && used >= unrefunded,
          });
        }
      });

    let running = 0;
    const enrichedEntries = allLedgerDocs.map((entry) => {
      let itemCount = 1;
      if (entry.purchaseId && entry.purchaseId._id) {
        const pKey = entry.purchaseId._id.toString();
        const purchaseItems = itemsMap.get(pKey) || [];
        const linkedPayments = paymentsMap.get(pKey) || [];
        entry.purchaseId.items = purchaseItems;
        entry.purchaseId.payments = linkedPayments;
        entry.payments = linkedPayments;
        itemCount = purchaseItems.length || 1;
      } else if (entry.returnId) {
        itemCount = Number(entry.returnId.quantity) || 1;
      }

      entry.itemCount = itemCount;

      const pAmt = Number(entry.purchaseAmount) || 0;
      const pdAmt = Number(entry.paidAmount) || 0;
      const retAmt = Number(entry.returnAmount) || 0;
      const refAmt = Number(entry.refundAmount || entry.returnId?.refundedAmount || entry.returnId?.refundAmount) || 0;

      if (entry.transactionType === 'PURCHASE') {
        running = normalizeMoney(running + pAmt - pdAmt);
      } else if (entry.transactionType === 'PAYMENT') {
        if (!entry.referenceNumber?.startsWith('PAY-PUR-')) {
          running = normalizeMoney(running - pdAmt);
        }
      } else if (entry.transactionType === 'ADJUSTMENT') {
        running = normalizeMoney(running + pAmt - pdAmt);
      } else if (entry.transactionType === 'RETURN') {
        // Return creates supplier credit for returnAmount (reducing balance)
        running = normalizeMoney(running - retAmt);

        const rKey = entry._id?.toString();
        const usage = returnCreditUsageMap.get(rKey) || { creditUsed: 0, availableCredit: 0, isCreditUsed: false };
        entry.creditUsed = usage.creditUsed;
        entry.availableCredit = usage.availableCredit;
        entry.isCreditUsed = usage.isCreditUsed;

        if (refAmt >= retAmt && retAmt > 0) {
          entry.creditStatus = 'REFUNDED';
        } else if (usage.isCreditUsed) {
          entry.creditStatus = 'CREDIT_USED';
        } else {
          entry.creditStatus = 'CREDIT_AVAILABLE';
        }
      } else if (entry.transactionType === 'REFUND') {
        // Refund pays back credit to our bank/cash, reducing our supplier credit
        running = normalizeMoney(running + (Number(entry.refundAmount) || 0));
      }

      entry.date = getEffectiveTransactionTimestamp(entry);
      entry.runningBalance = running;
      return entry;
    });

    let activeEntries = enrichedEntries.filter((entry) => {
      if (entry.transactionType === 'PAYMENT' && entry.referenceNumber?.startsWith('PAY-PUR-')) {
        return false;
      }
      // An opening balance changed to zero stays in the ledger (it is edited in place) but is not listed
      if (entry.transactionType === 'ADJUSTMENT' && !(Number(entry.purchaseAmount) > 0) && !(Number(entry.paidAmount) > 0)) {
        return false;
      }
      return true;
    });

    if (query.transactionType && query.transactionType !== 'ALL') {
      if (query.transactionType === 'RETURNS') {
        activeEntries = activeEntries.filter((e) => e.transactionType === 'RETURN' || e.transactionType === 'REFUND');
      } else {
        activeEntries = activeEntries.filter((e) => e.transactionType === query.transactionType);
      }
    }

    let grossPurchases = 0;
    let totalPayments = 0;
    let totalReturns = 0;
    let totalRefunds = 0;
    let openingPayable = 0;
    let openingAdvance = 0;
    let purchaseCount = 0;
    let totalItemsPurchased = 0;
    const billsForAging = [];
    let openingDateForAging = null;

    let lastPurchaseDate = null;
    let lastPaymentDate = null;
    let lastPaymentAmount = 0;
    const paymentsList = [];

    const now = new Date();

    // Summary calculation over ALL active entries (not filtered by subtab)
    enrichedEntries.forEach((item) => {
      const pAmt = Number(item.purchaseAmount) || 0;
      const pdAmt = Number(item.paidAmount) || 0;
      const retAmt = Number(item.returnAmount) || 0;
      const refAmt = Number(item.refundAmount) || 0;

      if (item.transactionType === 'PURCHASE') {
        grossPurchases += pAmt;
        purchaseCount += 1;
        lastPurchaseDate = item.date;

        if (item.purchaseId) {
          const pItems = item.purchaseId.items || [];
          pItems.forEach((pi) => {
            totalItemsPurchased += Number(pi.quantity) || 1;
          });

          billsForAging.push({
            date: item.purchaseId.purchaseDate || item.date,
            open: Number(item.purchaseId.dueAmount) || 0,
          });
        }
      } else if (item.transactionType === 'RETURN') {
        totalReturns += retAmt;
      } else if (item.transactionType === 'REFUND') {
        totalRefunds += refAmt;
      } else if (item.transactionType === 'ADJUSTMENT') {
        // The opening balance is brought forward: never a purchase or a payment
        openingPayable += pAmt;
        openingAdvance += pdAmt;
        if (isSupplierOpeningEntry(item)) openingDateForAging = item.date;
      }

      if (pdAmt > 0 && item.transactionType !== 'RETURN' && item.transactionType !== 'ADJUSTMENT') {
        totalPayments += pdAmt;
        lastPaymentDate = item.date;
        lastPaymentAmount = pdAmt;
        if (item.transactionType === 'PAYMENT') {
          paymentsList.push({
            _id: item._id,
            date: item.date,
            amount: pdAmt,
            method: item.notes || 'Payment',
            referenceNumber: item.referenceNumber,
          });
        }
      }
    });

    const closingBalance = normalizeMoney(supplier.outstandingBalance !== undefined ? supplier.outstandingBalance : running);
    const { overdueAmount, dueIn30Days } = ageSupplierBalance({
      balance: closingBalance,
      bills: billsForAging,
      openingDate: openingDateForAging,
      now,
    });
    const avgPurchaseValue = purchaseCount > 0 ? Math.round(grossPurchases / purchaseCount) : 0;

    return {
      supplier,
      ledgerEntries: activeEntries,
      paymentsList: paymentsList.reverse().slice(0, 5),
      summary: {
        grossPurchases: normalizeMoney(grossPurchases),
        totalPurchases: normalizeMoney(grossPurchases),
        purchaseReturns: normalizeMoney(totalReturns),
        netPurchases: normalizeMoney(grossPurchases - totalReturns),
        totalPayments: normalizeMoney(totalPayments),
        totalRefunds: normalizeMoney(totalRefunds),
        openingPayable: normalizeMoney(openingPayable),
        openingAdvance: normalizeMoney(openingAdvance),
        closingBalance,
        overdueAmount: normalizeMoney(overdueAmount),
        dueIn30Days: normalizeMoney(dueIn30Days),
        totalItemsPurchased,
        lastPurchaseDate,
        lastPaymentDate,
        lastPaymentAmount,
        avgPurchaseValue,
      },
    };
  },

  async recordSupplierPayment(supplierId, data, userId) {
    if (!userId) throw new Error('userId is required');
    if (!supplierId || !mongoose.Types.ObjectId.isValid(supplierId)) {
      throw new AppError('Invalid Supplier ID format', HTTP_STATUS.BAD_REQUEST);
    }
    const supplier = await Supplier.findOne({ _id: supplierId, userId }).exec();
    if (!supplier) {
      throw new AppError('Supplier not found', HTTP_STATUS.NOT_FOUND);
    }

    const amount = roundPaise(Number(data.amount));
    if (!Number.isFinite(amount) || amount <= 0) {
      throw new AppError('Payment amount must be greater than zero', HTTP_STATUS.BAD_REQUEST);
    }

    let targetPurchaseId = null;
    if (data.purchaseId) {
      const { Purchase } = await import('../../purchases/models/purchase.model.js');
      const purchase = mongoose.isValidObjectId(data.purchaseId)
        ? await Purchase.findOne({ _id: data.purchaseId, userId, supplierId, isDeleted: { $ne: true } }, '_id').lean()
        : null;
      if (!purchase) {
        throw new AppError('Purchase invoice not found for this supplier', HTTP_STATUS.NOT_FOUND);
      }
      targetPurchaseId = purchase._id;
    }

    // Saving the payment, the purchase's paid amount and the balance happen together or not at all
    const { entryId, updatedBalance } = await withRetriedTransaction(async (session) => {
      const opt = session ? { session } : {};
      if (targetPurchaseId) await assertPaymentFitsPurchase(targetPurchaseId, userId, amount, session);
      const [entry] = await SupplierLedger.create([{
        userId,
        supplierId,
        purchaseId: targetPurchaseId,
        transactionType: 'PAYMENT',
        purchaseAmount: 0,
        paidAmount: amount,
        dueAmount: 0,
        returnAmount: 0,
        runningBalance: 0,
        paymentMode: data.paymentMode || 'Cash',
        referenceNumber: data.referenceNumber || `PAY-${Date.now().toString().slice(-6)}`,
        notes: `${data.paymentMode || 'Cash'} Payment${data.notes ? ': ' + data.notes : ''}`,
        date: parseTransactionTimestamp(data.date || data.paymentDate),
      }], opt);
      await recalculatePurchasePaymentTotals(targetPurchaseId, userId, session);
      return { entryId: entry._id, updatedBalance: await this.calculateSupplierBalance(supplierId, userId, session) };
    });

    logger.info(`✅ Recorded Supplier Payment -₹${amount} (Linked Purchase: ${targetPurchaseId || 'None'}, New Balance: ₹${updatedBalance})`);
    return await SupplierLedger.findOne({ _id: entryId, userId }).lean().exec();
  },

  /** The balance is always derived from the ledger. Pass the session when called inside a transaction. */
  async calculateSupplierBalance(supplierId, userId, session = null) {
    if (!userId) throw new Error('userId is required');
    if (!supplierId || !mongoose.Types.ObjectId.isValid(supplierId)) return 0;
    const opt = session ? { session } : {};
    const ledger = await SupplierLedger.find({ userId, supplierId, isDeleted: { $ne: true } }, null, opt).sort({ date: 1, createdAt: 1, _id: 1 }).exec();

    ledger.sort(compareSupplierLedgerEntries);

    let balance = 0;
    const bulkOps = [];
    for (const entry of ledger) {
      if (entry.transactionType === 'PURCHASE') {
        const purchaseAmt = normalizeMoney(entry.purchaseAmount || 0);
        const paidAmt = normalizeMoney(entry.paidAmount ?? 0);
        balance += (purchaseAmt - paidAmt);
      } else if (entry.transactionType === 'PAYMENT') {
        if (!entry.referenceNumber?.startsWith('PAY-PUR-')) {
          balance -= normalizeMoney(entry.paidAmount || 0);
        }
      } else if (entry.transactionType === 'ADJUSTMENT') {
        balance += normalizeMoney(entry.purchaseAmount || 0) - normalizeMoney(entry.paidAmount || 0);
      } else if (entry.transactionType === 'RETURN') {
        const retAmt = normalizeMoney(entry.returnAmount || 0);
        balance -= retAmt;
      } else if (entry.transactionType === 'REFUND') {
        const refAmt = normalizeMoney(entry.refundAmount || 0);
        balance += refAmt;
      }
      balance = normalizeMoney(balance);
      if (entry.runningBalance !== balance) {
        entry.runningBalance = balance;
        bulkOps.push({
          updateOne: {
            filter: { _id: entry._id, userId },
            update: { $set: { runningBalance: balance } },
          },
        });
      }
    }

    if (bulkOps.length > 0) {
      await SupplierLedger.bulkWrite(bulkOps, opt);
    }

    balance = normalizeMoney(balance);
    await Supplier.findOneAndUpdate({ _id: supplierId, userId }, { outstandingBalance: balance }, opt);
    return balance;
  },

  async softDeletePayment(paymentId, userId, confirmation = '') {
    if (!userId) throw new Error('userId is required');
    if (!paymentId || !mongoose.Types.ObjectId.isValid(paymentId)) {
      throw new AppError('Invalid Payment ID format', HTTP_STATUS.BAD_REQUEST);
    }
    if ((confirmation || '').toString().trim() !== 'DELETE') {
      throw new AppError('Invalid confirmation text. Must type DELETE exactly.', HTTP_STATUS.BAD_REQUEST);
    }

    const payment = await SupplierLedger.findOne({ _id: paymentId, userId, transactionType: 'PAYMENT', isDeleted: { $ne: true } }).exec();
    if (!payment) {
      throw new AppError('Active payment record not found', HTTP_STATUS.NOT_FOUND);
    }

    const updatedBalance = await withRetriedTransaction(async (session) => {
      const opt = session ? { session } : {};
      const done = await SupplierLedger.updateOne(
        { _id: payment._id, userId, isDeleted: { $ne: true } },
        { $set: { isDeleted: true, deletedAt: new Date() } },
        opt
      );
      if (!done.modifiedCount) throw new AppError('Active payment record not found', HTTP_STATUS.NOT_FOUND);
      await recalculatePurchasePaymentTotals(payment.purchaseId, userId, session);
      return await this.calculateSupplierBalance(payment.supplierId, userId, session);
    });

    return {
      message: 'Payment soft-deleted successfully',
      paymentId,
      supplierId: payment.supplierId,
      updatedBalance,
    };
  },

  async restorePayment(paymentId, userId) {
    if (!userId) throw new Error('userId is required');
    if (!paymentId || !mongoose.Types.ObjectId.isValid(paymentId)) {
      throw new AppError('Invalid Payment ID format', HTTP_STATUS.BAD_REQUEST);
    }

    const payment = await SupplierLedger.findOne({ _id: paymentId, userId, transactionType: 'PAYMENT', isDeleted: true }).exec();
    if (!payment) {
      throw new AppError('Soft-deleted payment record not found', HTTP_STATUS.NOT_FOUND);
    }

    const updatedBalance = await withRetriedTransaction(async (session) => {
      const opt = session ? { session } : {};
      // Bringing back a bill payment must not pay that bill more than is due on it now
      if (payment.purchaseId) await assertPaymentFitsPurchase(payment.purchaseId, userId, payment.paidAmount, session);
      const done = await SupplierLedger.updateOne(
        { _id: payment._id, userId, isDeleted: true },
        { $set: { isDeleted: false, deletedAt: null } },
        opt
      );
      if (!done.modifiedCount) throw new AppError('Soft-deleted payment record not found', HTTP_STATUS.NOT_FOUND);
      await recalculatePurchasePaymentTotals(payment.purchaseId, userId, session);
      return await this.calculateSupplierBalance(payment.supplierId, userId, session);
    });

    return {
      message: 'Payment restored successfully',
      paymentId,
      supplierId: payment.supplierId,
      updatedBalance,
    };
  },
};
