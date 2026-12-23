import mongoose from 'mongoose';
import { Customer } from '../models/customer.model.js';
import { CustomerPayment } from '../models/customerPayment.model.js';
import { SalesInvoice } from '../../sales/models/salesInvoice.model.js';
import { getShopPrefixLetter } from '../../../utils/shopSettingsCache.utils.js';
import { logger } from '../../../config/logger.config.js';
import { normalizeMoney } from '../../../utils/pricingUtils.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { RECEIPT_PAYMENT_MODES } from '../../../common/paymentModes.js';
import { settleCustomerAccount, creditLimitOf, customerTotalsForDisplay } from '../customerLedger.js';
import { withRetriedTransaction } from '../../../utils/transaction.utils.js';
import { runExclusive } from '../../../utils/exclusive.utils.js';
import { roundPaise, toPaise, fromPaise, formatAmount } from '../../../utils/money.js';
import { createSafeSearchRegex, createSafeExactRegex } from '../../../utils/regex.utils.js';

const assertReceiptMode = (mode) => {
  if (!RECEIPT_PAYMENT_MODES.includes(mode)) {
    throw new AppError(`Invalid payment mode. Use one of: ${RECEIPT_PAYMENT_MODES.join(', ')}`, HTTP_STATUS.BAD_REQUEST);
  }
};

/** Checks and normalises an opening balance given when creating or editing a customer. */
const readOpeningBalance = (data) => {
  const out = {};
  if (data.openingBalance !== undefined && data.openingBalance !== '') {
    const amount = roundPaise(Number(data.openingBalance));
    if (!Number.isFinite(Number(data.openingBalance)) || amount < 0) {
      throw new AppError('Opening balance must be zero or more', HTTP_STATUS.BAD_REQUEST);
    }
    out.openingBalance = amount;
  }
  if (data.openingBalanceType !== undefined) {
    if (!['DUE', 'ADVANCE'].includes(data.openingBalanceType)) {
      throw new AppError('Opening balance type must be DUE or ADVANCE', HTTP_STATUS.BAD_REQUEST);
    }
    out.openingBalanceType = data.openingBalanceType;
  }
  if (data.openingBalanceDate) {
    const date = new Date(data.openingBalanceDate);
    if (Number.isNaN(date.getTime())) throw new AppError('Invalid opening balance date', HTTP_STATUS.BAD_REQUEST);
    out.openingBalanceDate = date;
  }
  if (data.openingBalanceNotes !== undefined) out.openingBalanceNotes = String(data.openingBalanceNotes).trim().slice(0, 500);
  return out;
};

const readCreditLimit = (value) => {
  const limit = Number(value);
  if (value === '' || !Number.isFinite(limit) || limit < 0) {
    throw new AppError('Credit limit must be zero or more (0 means no credit)', HTTP_STATUS.BAD_REQUEST);
  }
  return roundPaise(limit);
};

export async function generateNextPaymentReference(userId, session = null) {
  if (!userId) throw new Error('userId is required');

  const shopLetter = await getShopPrefixLetter(userId, 'V');

  // 2. Year & Month (P + SHOP_INITIAL + YY + MM)
  const now = new Date();
  const yy = String(now.getFullYear()).slice(-2);
  const mm = String(now.getMonth() + 1).padStart(2, '0'); // '09' for Sept, '10' for Oct
  const prefix = `P${shopLetter}${yy}${mm}`;

  // 3. Find highest existing sequence number for this payment prefix
  const prefixRegex = new RegExp(`^${prefix}(\\d+)$`, 'i');
  const legacyPrefix = `P${shopLetter}${yy}${now.getMonth() + 1}`;
  const legacyRegex = new RegExp(`^${legacyPrefix}(\\d+)$`, 'i');

  const payments = await CustomerPayment.find({
    userId,
    $or: [
      { refNo: { $regex: prefixRegex } },
      { refNo: { $regex: legacyRegex } },
    ],
  })
    .select('refNo')
    .session(session)
    .lean()
    .exec();

  let maxSeq = 0;
  if (Array.isArray(payments) && payments.length > 0) {
    for (const p of payments) {
      if (p?.refNo) {
        const match = p.refNo.match(prefixRegex) || p.refNo.match(legacyRegex);
        if (match && match[1]) {
          const num = parseInt(match[1], 10);
          if (!isNaN(num) && num > maxSeq) {
            maxSeq = num;
          }
        }
      }
    }
  }

  const nextSeqStr = String(maxSeq + 1).padStart(2, '0');
  return `${prefix}${nextSeqStr}`;
}

export const customerService = {
  async getAllCustomers(query = {}, userId) {
    if (!userId) throw new Error('userId is required');
    const filter = { userId, isActive: { $ne: false }, customerType: 'ADDED' };

    if (query.status && query.status !== 'all') {
      const statusRegex = createSafeExactRegex(query.status, 'i', 50, 'Status filter');
      if (statusRegex) filter.status = statusRegex;
    }

    if (query.search) {
      const searchRegex = createSafeSearchRegex(query.search, 'i', 100, 'Search query');
      if (searchRegex) {
        filter.$or = [
          { name: searchRegex },
          { mobile: searchRegex },
          { village: searchRegex },
          { mandal: searchRegex },
          { district: searchRegex },
        ];
      }
    }

    const userObjId = new mongoose.Types.ObjectId(userId);

    const [customers, countsAgg] = await Promise.all([
      Customer.find(filter)
        .select(
          '_id name mobile village mandal district address customerType type status openingBalance openingBalanceType openingBalanceDate openingBalanceNotes totalPurchases totalPaid outstandingBalance advanceBalance creditLimit gstin createdAt updatedAt'
        )
        .sort({ name: 1 })
        .lean()
        .exec(),
      Customer.aggregate([
        { $match: { userId: userObjId, isActive: { $ne: false }, customerType: 'ADDED' } },
        {
          $group: {
            _id: '$status',
            count: { $sum: 1 },
          },
        },
      ]),
    ]);

    let totalCustomers = 0;
    let activeCustomers = 0;
    let inactiveCustomers = 0;
    let blockedCustomers = 0;

    countsAgg.forEach((item) => {
      const cnt = Number(item.count || 0);
      totalCustomers += cnt;
      const statusLower = (item._id || '').toLowerCase();
      if (statusLower === 'active') activeCustomers += cnt;
      else if (statusLower === 'inactive') inactiveCustomers += cnt;
      else if (statusLower === 'blocked') blockedCustomers += cnt;
      else activeCustomers += cnt;
    });

    // Purchases = bills only, paid = money received only, the opening balance on its own; the balance
    // is the stored one (as in the receivables report), exact to the paisa
    customers.forEach((c) => Object.assign(c, customerTotalsForDisplay(c)));

    const totalOutstanding = fromPaise(customers.reduce((acc, c) => acc + toPaise(c.outstandingBalance || 0), 0));
    const customersWithDue = customers.filter((c) => (c.outstandingBalance || 0) > 0).length;
    const totalAdvance = fromPaise(customers.reduce((acc, c) => acc + toPaise(c.advanceBalance || 0), 0));

    return {
      customers,
      summary: {
        totalCustomers,
        activeCustomers,
        inactiveCustomers,
        blockedCustomers,
        totalOutstanding,
        customersWithDue,
        advanceAmount: totalAdvance,
      },
    };
  },

  async getGeneralCustomers(query = {}, userId) {
    if (!userId) throw new Error('userId is required');

    // 1. Exclude ADDED customers
    const addedCustomers = await Customer.find({ userId, customerType: 'ADDED' }).select('_id mobile').lean().exec();
    const addedCustomerIds = addedCustomers.map((c) => c._id);
    const addedMobiles = new Set(addedCustomers.map((c) => (c.mobile || '').trim()));

    // 2. Fetch General Customer master documents
    const generalMasterCusts = await Customer.find({
      userId,
      customerType: 'GENERAL',
      isActive: { $ne: false },
    }).lean().exec();

    // 3. Build query filter for general invoices
    const filter = {
      userId,
      isDeleted: { $ne: true },
      customerId: { $nin: addedCustomerIds },
      customerType: { $ne: 'ADDED' },
    };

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

    const generalInvoices = await SalesInvoice.find(filter)
      .select('_id invoiceNumber customerName customerMobile customerVillage totalAmount paidAmount dueAmount date createdAt updatedAt')
      .sort({ date: -1, createdAt: -1 })
      .lean()
      .exec();

    const customerGroupMap = {};

    // 4. Group and accumulate general invoices directly from authoritative invoice totalAmount and paidAmount
    for (const inv of generalInvoices) {
      const mob = (inv.customerMobile || '').trim();
      if (mob && addedMobiles.has(mob)) continue;

      const name = (inv.customerName || 'General Customer').trim();
      const key = `${name.toLowerCase()}_${mob}`;

      if (!customerGroupMap[key]) {
        customerGroupMap[key] = {
          _id: inv._id.toString(),
          name,
          mobile: mob || '-',
          village: inv.customerVillage || '',
          district: '',
          customerType: 'GENERAL',
          totalPurchases: 0,
          totalPaid: 0,
          outstandingBalance: 0,
          totalBills: 0,
          lastPurchaseDate: inv.date || inv.createdAt,
          invoices: [],
          createdAt: inv.createdAt || inv.date,
          updatedAt: inv.updatedAt || inv.createdAt || inv.date,
        };
      }

      const grp = customerGroupMap[key];
      const invTotal = Number(inv.totalAmount) || 0;
      const invPaid = Number(inv.paidAmount) || 0;
      const invDue = Math.max(0, invTotal - invPaid);

      grp.totalBills += 1;
      grp.totalPurchases += invTotal;
      grp.totalPaid += invPaid;
      grp.outstandingBalance += invDue;
      if (!grp.lastPurchaseDate || new Date(inv.date || inv.createdAt) > new Date(grp.lastPurchaseDate)) {
        grp.lastPurchaseDate = inv.date || inv.createdAt;
      }
      grp.invoices.push(inv);
    }

    // 5. Include any General Customer master records that have 0 invoices
    for (const master of generalMasterCusts) {
      const mob = (master.mobile || '').trim();
      if (mob && addedMobiles.has(mob)) continue;
      const name = (master.name || 'General Customer').trim();
      const key = `${name.toLowerCase()}_${mob}`;

      if (!customerGroupMap[key]) {
        customerGroupMap[key] = {
          _id: master._id.toString(),
          name,
          mobile: mob || '-',
          village: master.village || '',
          district: master.district || '',
          customerType: 'GENERAL',
          totalPurchases: Number(master.totalPurchases || 0),
          totalPaid: Number(master.totalPaid || 0),
          outstandingBalance: Number(master.outstandingBalance || 0),
          totalBills: 0,
          lastPurchaseDate: master.updatedAt || master.createdAt,
          invoices: [],
          createdAt: master.createdAt,
          updatedAt: master.updatedAt,
        };
      } else {
        // Synchronize master document ID in response without mutating DB during GET
        customerGroupMap[key]._id = master._id.toString();
      }
    }

    const generalCustomers = Object.values(customerGroupMap);

    const totalBills = generalInvoices.length;
    const totalPurchaseValue = generalCustomers.reduce((acc, c) => acc + (c.totalPurchases || 0), 0);
    const totalPaidSum = generalCustomers.reduce((acc, c) => acc + (c.totalPaid || 0), 0);
    const totalOutstandingSum = generalCustomers.reduce((acc, c) => acc + (c.outstandingBalance || 0), 0);

    return {
      generalCustomers,
      customers: generalCustomers,
      summary: {
        totalBills,
        totalPurchaseValue,
        totalPaid: totalPaidSum,
        outstanding: totalOutstandingSum,
        totalCustomers: generalCustomers.length,
      },
    };
  },

  /**
   * Recalculates a customer's balances from bills and payments and stores them, together with each
   * bill's paid / advance adjusted / due amounts. Pass the session when inside a transaction.
   */
  async calculateCustomerBalance(customerId, userId, session = null) {
    if (!userId) throw new Error('userId is required');
    const opt = session ? { session } : {};
    const customer = await Customer.findOne({ _id: customerId, userId }, null, opt).exec();
    if (!customer || customer.customerType === 'GENERAL') return null;

    const invoices = await SalesInvoice.find(
      {
        userId,
        isDeleted: { $ne: true },
        status: { $ne: 'Cancelled' },
        $or: [
          { customerId: customer._id },
          { customerMobile: customer.mobile, customerType: 'ADDED' },
        ],
      },
      {
        _id: 1,
        invoiceNumber: 1,
        date: 1,
        createdAt: 1,
        items: 1,
        subtotal: 1,
        discountAmount: 1,
        taxAmount: 1,
        totalAmount: 1,
        paidAmount: 1,
        dueAmount: 1,
        paymentMode: 1,
        status: 1,
        dueStatus: 1,
        advanceAdjusted: 1,
        paymentsTracked: 1,
        returnedAmount: 1,
      },
      opt
    ).sort({ date: 1, createdAt: 1 }).lean().exec();

    const payments = await CustomerPayment.find(
      {
        userId,
        isDeleted: { $ne: true },
        status: { $ne: 'Cancelled' },
        $or: [
          { customer: customer._id },
          { customerMobile: customer.mobile },
        ],
      },
      {
        _id: 1,
        amount: 1,
        invoiceId: 1,
        invoiceNumber: 1,
        paymentType: 1,
        paymentMode: 1,
        date: 1,
        createdAt: 1,
        refNo: 1,
        notes: 1,
      },
      opt
    ).sort({ date: 1, createdAt: 1 }).lean().exec();

    const { SalesReturn } = await import('../../sales/models/salesReturn.model.js');
    const creditNotes = await SalesReturn.find({ userId, customerId: customer._id }, 'creditNoteNumber date totalAmount refundAmount refundMode invoiceNumber reason', opt).lean();
    const settlement = settleCustomerAccount({ customer, invoices, payments, creditNotes });
    const { totalPurchases, totalPaid, outstandingBalance, advanceBalance } = settlement;
    const creditLimit = creditLimitOf(customer);
    const availableLimit = Math.max(0, creditLimit - outstandingBalance);

    // Store what each bill shows, so lists, reports and the bill itself agree with the ledger
    const invoiceUpdates = [];
    for (const inv of invoices) {
      const result = settlement.invoiceResults.get(String(inv._id));
      const changes = {};
      if (result.paymentsTracked && Number(inv.paidAmount || 0) !== result.paid) changes.paidAmount = result.paid;
      if (result.paymentsTracked && !inv.paymentsTracked) changes.paymentsTracked = true;
      if (Number(inv.advanceAdjusted || 0) !== result.advanceAdjusted) changes.advanceAdjusted = result.advanceAdjusted;
      if (Number(inv.dueAmount || 0) !== result.dueAmount) changes.dueAmount = result.dueAmount;
      if (inv.status !== result.status) changes.status = result.status;
      if (inv.dueStatus !== result.dueStatus) changes.dueStatus = result.dueStatus;
      if (Object.keys(changes).length > 0) {
        invoiceUpdates.push({ updateOne: { filter: { _id: inv._id, userId }, update: { $set: changes } } });
        Object.assign(inv, changes);
      }
    }
    if (invoiceUpdates.length > 0) await SalesInvoice.bulkWrite(invoiceUpdates, opt);

    customer.totalPurchases = totalPurchases;
    customer.totalPaid = totalPaid;
    customer.outstandingBalance = outstandingBalance;
    customer.advanceBalance = advanceBalance;
    await Customer.updateOne(
      { _id: customer._id, userId },
      { $set: { totalPurchases, totalPaid, outstandingBalance, advanceBalance } },
      opt
    );

    return {
      customer,
      invoices,
      payments,
      settlement,
      creditNotes,
      totalPurchases,
      totalPaid,
      totalInvoicePaid: settlement.totalInvoicePaid,
      totalInvoiceDue: settlement.totalInvoiceDue,
      outstandingBalance,
      advanceBalance,
      creditLimit,
      availableLimit,
    };
  },

  async getCustomerById(id, userId) {
    if (!userId) throw new Error('userId is required');
    const calcData = await this.calculateCustomerBalance(id, userId);
    if (!calcData) return null;

    const {
      customer,
      invoices,
      payments,
      settlement,
      creditNotes,
      totalPurchases,
      totalPaid,
      totalInvoicePaid,
      totalInvoiceDue,
      outstandingBalance,
      advanceBalance,
      creditLimit,
      availableLimit,
    } = calcData;

    const otherPayments = settlement.unlinkedPayments;

    const invoiceTransactions = [];
    const paymentTransactions = [];

    invoices.forEach((inv) => {
      const invTotal = Number(inv.totalAmount) || 0;
      const invIdStr = inv._id.toString();
      const result = settlement.invoiceResults.get(invIdStr);
      const paymentModeVal = result.paymentRecords[0]?.paymentMode || inv.paymentMode || 'Cash';
      // "paid" in the ledger row is money paid for this bill; money from an advance appears as its own row
      const invPaid = result.received;
      const invDue = result.dueAmount;
      const currentStatus = result.status;

      inv.currentPaid = invPaid;
      inv.currentDue = invDue;
      inv.currentStatus = currentStatus;

      invoiceTransactions.push({
        id: invIdStr,
        date: new Date(inv.date || inv.createdAt).toLocaleDateString('en-IN', {
          day: '2-digit',
          month: 'short',
          year: 'numeric',
        }),
        time: new Date(inv.date || inv.createdAt).toLocaleTimeString('en-IN', {
          hour: '2-digit',
          minute: '2-digit',
          hour12: true,
        }),
        rawDate: inv.date || inv.createdAt,
        refNo: inv.invoiceNumber,
        type: 'Invoice',
        particulars: `Purchase - ${inv.items?.length || 1} Item${(inv.items && inv.items.length === 1) || !inv.items ? '' : 's'}`,
        amount: invTotal,
        paid: invPaid,
        balance: invDue,
        debit: invTotal,
        credit: invPaid,
        dueAmount: invDue,
        advanceAdjusted: result.advanceAdjusted,
        paymentMode: paymentModeVal,
        status: currentStatus,
        items: inv.items || [],
        subtotal: inv.subtotal || invTotal,
        discountAmount: inv.discountAmount || 0,
        taxAmount: inv.taxAmount || 0,
        paidAmount: invPaid,
      });
    });

    otherPayments.forEach((p) => {
      const pIdStr = (p._id || p.id).toString();
      const amt = Number(p.amount) || 0;
      if (amt > 0) {
        const pType = p.paymentType || 'GENERAL_PAYMENT';
        let particularsText = p.notes || '';
        if (!particularsText) {
          if (pType === 'ADVANCE') {
            particularsText = `Received Advance (${p.paymentMode || 'Cash'})`;
          } else {
            particularsText = `Received Payment (${p.paymentMode || 'Cash'})`;
          }
        }

        paymentTransactions.push({
          id: pIdStr,
          date: new Date(p.date || p.createdAt).toLocaleDateString('en-IN', {
            day: '2-digit',
            month: 'short',
            year: 'numeric',
          }),
          time: new Date(p.date || p.createdAt).toLocaleTimeString('en-IN', {
            hour: '2-digit',
            minute: '2-digit',
            hour12: true,
          }),
          rawDate: p.date || p.createdAt,
          refNo: p.refNo || `PAY-${pIdStr.slice(-6)}`,
          type: pType === 'ADVANCE' ? 'Advance' : 'Payment',
          paymentType: pType,
          particulars: particularsText,
          amount: 0,
          paid: amt,
          balance: 0,
          debit: 0,
          credit: amt,
          paymentMode: p.paymentMode || 'Cash',
          notes: p.notes || '',
        });
      }
    });

    // Returns and refunds appear as their own lines
    const returnTransactions = [];
    for (const cn of creditNotes) {
      const date = new Date(cn.date);
      const shared = { date: date.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }), time: date.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true }), rawDate: cn.date, amount: 0, paid: 0 };
      returnTransactions.push({ ...shared, id: `cn-${cn._id}`, refNo: cn.creditNoteNumber, type: 'Credit Note', particulars: `Goods returned (bill ${cn.invoiceNumber}): ${cn.reason}`, debit: 0, credit: Number(cn.totalAmount) || 0 });
      if (Number(cn.refundAmount) > 0) {
        returnTransactions.push({ ...shared, id: `refund-${cn._id}`, refNo: cn.creditNoteNumber, type: 'Refund', particulars: `Refund for returned goods (${cn.refundMode || 'Cash'})`, debit: Number(cn.refundAmount), credit: 0, paymentMode: cn.refundMode || 'Cash' });
      }
    }

    const otherTx = [...invoiceTransactions, ...paymentTransactions, ...returnTransactions];

    // The opening balance is brought forward from before VEDIXA: always the first line of the ledger,
    // never a bill. Due adds to what the customer owes (debit); an advance is money already held (credit).
    const openingTransactions = [];
    const openingAmount = roundPaise(Number(customer.openingBalance) || 0);
    if (openingAmount > 0) {
      const isAdvance = customer.openingBalanceType === 'ADVANCE';
      const openingDate = new Date(customer.openingBalanceDate || customer.createdAt);
      // Sorted before every other line, even one dated earlier than the opening date
      const earliest = Math.min(openingDate.getTime(), ...otherTx.map((t) => new Date(t.rawDate).getTime()).filter(Number.isFinite));
      openingTransactions.push({
        id: `opening-${customer._id}`,
        date: openingDate.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
        time: '',
        rawDate: new Date(earliest - 1),
        refNo: 'OPENING',
        type: 'Opening Balance',
        openingType: isAdvance ? 'ADVANCE' : 'DUE',
        particulars: isAdvance ? 'Opening Advance' : 'Opening Due',
        notes: customer.openingBalanceNotes || '',
        amount: openingAmount,
        paid: 0,
        debit: isAdvance ? 0 : openingAmount,
        credit: isAdvance ? openingAmount : 0,
        dueAmount: settlement.opening?.due ?? 0,
        paymentMode: '',
      });
    }

    const allTx = [...openingTransactions, ...otherTx];
    // Same moment: the bill first, then its return, payments, and refunds last
    const typeOrder = { 'Opening Balance': 0, Invoice: 1, 'Credit Note': 2, Payment: 3, Advance: 3, Refund: 4 };
    allTx.sort((a, b) => {
      if (a.type === 'Opening Balance' || b.type === 'Opening Balance') return (typeOrder[a.type] ?? 3) === 0 ? -1 : 1;
      const diff = new Date(a.rawDate) - new Date(b.rawDate);
      if (diff !== 0) return diff;
      return (typeOrder[a.type] ?? 3) - (typeOrder[b.type] ?? 3);
    });

    // Running balance in whole paise: positive = the customer owes (Due), negative = advance held
    let runningPaise = 0;
    const transactionsWithBalance = allTx.map((t) => {
      runningPaise += toPaise(t.debit) - toPaise(t.credit);
      const runningBalance = fromPaise(runningPaise);
      const formattedBalance = runningPaise > 0
        ? `₹ ${formatAmount(runningBalance)} Due`
        : runningPaise < 0
          ? `₹ ${formatAmount(-runningBalance)} Advance`
          : '₹ 0';

      return {
        ...t,
        balance: runningBalance,
        runningBalance,
        formattedBalance,
      };
    });

    return {
      customer: {
        _id: customer._id,
        name: customer.name,
        mobile: customer.mobile,
        village: customer.village,
        mandal: customer.mandal,
        district: customer.district,
        state: customer.state,
        openingBalance: customer.openingBalance || 0,
        openingBalanceType: customer.openingBalanceType || 'DUE',
        openingBalanceDate: customer.openingBalanceDate,
        openingBalanceNotes: customer.openingBalanceNotes || '',
        openingDue: settlement.openingDue,
        openingAdvance: settlement.openingAdvance,
        customerCode: customer.customerCode,
        type: customer.type,
        status: customer.status,
        gstin: customer.gstin,
        createdAt: customer.createdAt,
        totalPurchases,
        totalPaid,
        totalInvoicePaid,
        totalInvoiceDue,
        outstandingBalance,
        advanceBalance,
        creditLimit,
        availableLimit,
        notes: customer.notes || [],
        documents: customer.documents || [],
      },
      transactions: transactionsWithBalance.reverse(),
      invoices,
      payments,
      recentInvoices: invoices.slice(-5).reverse().map((inv) => ({
        invoiceNumber: inv.invoiceNumber,
        date: new Date(inv.date || inv.createdAt).toLocaleDateString('en-IN', {
          day: '2-digit',
          month: 'short',
          year: 'numeric',
        }),
        amount: inv.totalAmount,
        status: inv.currentStatus || inv.status,
      })),
    };
  },

  async recordPayment(customerId, paymentData, userId) {
    if (!userId) throw new Error('userId is required');
    if (!customerId || !mongoose.Types.ObjectId.isValid(customerId)) {
      throw new AppError('Invalid customer ID format', HTTP_STATUS.BAD_REQUEST);
    }
    const customer = await Customer.findOne({ _id: customerId, userId }).exec();
    if (!customer) {
      throw new AppError('Customer not found or access denied', HTTP_STATUS.NOT_FOUND);
    }

    const amount = roundPaise(parseFloat(paymentData.amount));
    if (!Number.isFinite(parseFloat(paymentData.amount)) || amount <= 0) {
      throw new AppError('Payment amount must be greater than 0', HTTP_STATUS.BAD_REQUEST);
    }

    const givenRefNo = (paymentData.refNo || '').trim();
    const paymentMode = paymentData.paymentMode || 'Cash';
    assertReceiptMode(paymentMode);
    const invoiceId = paymentData.invoiceId || null;
    const invoiceNumber = (paymentData.invoiceNumber || '').trim();
    let paymentType = paymentData.paymentType || (invoiceId || invoiceNumber ? 'INVOICE_PAYMENT' : 'GENERAL_PAYMENT');
    let notes = (paymentData.notes || '').trim();

    // Verify invoice if invoiceId or invoiceNumber is supplied
    let targetInvoice = null;
    if (invoiceId) {
      if (!mongoose.Types.ObjectId.isValid(invoiceId)) {
        throw new AppError('Invalid invoice ID format', HTTP_STATUS.BAD_REQUEST);
      }
      targetInvoice = await SalesInvoice.findOne({ _id: invoiceId, userId }).exec();
      if (!targetInvoice) {
        throw new AppError('Invoice not found or access denied', HTTP_STATUS.NOT_FOUND);
      }
    } else if (invoiceNumber) {
      targetInvoice = await SalesInvoice.findOne({ invoiceNumber, userId }).exec();
      if (!targetInvoice) {
        throw new AppError('Invoice not found or access denied', HTTP_STATUS.NOT_FOUND);
      }
    }

    if (targetInvoice) {
      if (targetInvoice.customerId && targetInvoice.customerId.toString() !== customer._id.toString()) {
        throw new AppError('Invoice does not belong to this customer', HTTP_STATUS.BAD_REQUEST);
      }
      if (targetInvoice.status === 'Cancelled') {
        throw new AppError('Cannot record payment for a cancelled invoice', HTTP_STATUS.BAD_REQUEST);
      }
      const dueAmt = Math.max(0, normalizeMoney(Number(targetInvoice.dueAmount ?? (targetInvoice.totalAmount - (targetInvoice.paidAmount || 0)))));
      if (targetInvoice.status === 'Paid' || dueAmt <= 0.01) {
        throw new AppError('Invoice is already fully paid', HTTP_STATUS.BAD_REQUEST);
      }
      if (amount > dueAmt + 0.01) {
        throw new AppError(`Payment amount (₹${amount}) cannot exceed the invoice due amount (₹${dueAmt})`, HTTP_STATUS.BAD_REQUEST);
      }
    }

    if (paymentType === 'INVOICE_PAYMENT' && !notes && (invoiceNumber || targetInvoice?.invoiceNumber)) {
      notes = `Payment on Sales Bill #${targetInvoice?.invoiceNumber || invoiceNumber}`;
    } else if (!notes) {
      notes = 'Payment Received';
    }

    // Payments of a shop are saved one after another; a reference number given by the screen makes a
    // repeated click return the payment already saved.
    const payment = await runExclusive(userId, () => withRetriedTransaction(async (session) => {
      const opt = session ? { session } : {};
      if (givenRefNo) {
        const existingPay = await CustomerPayment.findOne({ userId, customer: customer._id, refNo: givenRefNo }, null, opt).exec();
        if (existingPay) {
          logger.warn(`⚠️ Duplicate payment submit blocked for RefNo: ${givenRefNo}`);
          return existingPay;
        }
      }
      if (targetInvoice) {
        const fresh = await SalesInvoice.findOne({ _id: targetInvoice._id, userId }, 'dueAmount status', opt).lean();
        if (amount > Number(fresh?.dueAmount || 0) + 0.001) {
          throw new AppError(`Payment amount (₹${amount}) cannot exceed the invoice due amount (₹${Number(fresh?.dueAmount || 0)})`, HTTP_STATUS.BAD_REQUEST);
        }
      }
      const [created] = await CustomerPayment.create([{
        userId,
        customer: customer._id,
        customerName: customer.name,
        customerMobile: customer.mobile,
        invoiceId: targetInvoice ? targetInvoice._id : null,
        invoiceNumber: targetInvoice ? targetInvoice.invoiceNumber : invoiceNumber,
        paymentType,
        amount,
        paymentMode,
        refNo: givenRefNo || (await generateNextPaymentReference(userId, session)),
        notes,
        date: paymentData.date ? new Date(paymentData.date) : new Date(),
      }], opt);
      await this.calculateCustomerBalance(customer._id, userId, session);
      return created;
    }));

    logger.info(`💰 Payment recorded: ₹${amount} (${paymentType}) for Customer ${customer.name} (Ref: ${payment.refNo})`);
    return payment;
  },

  async updatePayment(paymentId, updateData, userId) {
    if (!userId) throw new Error('userId is required');
    if (!paymentId || !mongoose.Types.ObjectId.isValid(paymentId)) {
      throw new AppError('Invalid payment ID format', HTTP_STATUS.BAD_REQUEST);
    }
    const payment = await CustomerPayment.findOne({ _id: paymentId, userId }).exec();
    if (!payment) {
      throw new AppError('Payment record not found', HTTP_STATUS.NOT_FOUND);
    }

    const oldAmount = Number(payment.amount) || 0;
    const newAmount = updateData.amount !== undefined ? roundPaise(parseFloat(updateData.amount)) : oldAmount;

    if (!Number.isFinite(newAmount) || newAmount <= 0) {
      throw new AppError('Payment amount must be greater than 0', HTTP_STATUS.BAD_REQUEST);
    }
    if (updateData.paymentMode) assertReceiptMode(updateData.paymentMode);

    return await runExclusive(userId, () => withRetriedTransaction(async (session) => {
      const opt = session ? { session } : {};
      const fresh = await CustomerPayment.findOne({ _id: paymentId, userId }, null, opt).exec();
      if (!fresh) throw new AppError('Payment record not found', HTTP_STATUS.NOT_FOUND);
      if (fresh.invoiceId && newAmount > Number(fresh.amount)) {
        const inv = await SalesInvoice.findOne({ _id: fresh.invoiceId, userId }, 'dueAmount', opt).lean();
        const room = Number(inv?.dueAmount || 0) + Number(fresh.amount);
        if (newAmount > room + 0.001) {
          throw new AppError(`Payment amount (₹${newAmount}) cannot exceed the invoice due amount (₹${room})`, HTTP_STATUS.BAD_REQUEST);
        }
      }
      if (updateData.paymentMode) fresh.paymentMode = updateData.paymentMode;
      if (updateData.refNo) fresh.refNo = String(updateData.refNo).trim();
      if (updateData.notes !== undefined) fresh.notes = String(updateData.notes).trim();
      if (updateData.date) fresh.date = new Date(updateData.date);
      fresh.amount = newAmount;
      await fresh.save(opt);
      if (fresh.customer) await this.calculateCustomerBalance(fresh.customer, userId, session);
      return fresh;
    }));
  },

  async deletePayment(paymentId, userId) {
    if (!userId) throw new Error('userId is required');
    if (!paymentId || !mongoose.Types.ObjectId.isValid(paymentId)) {
      throw new AppError('Invalid payment ID format', HTTP_STATUS.BAD_REQUEST);
    }
    await runExclusive(userId, () => withRetriedTransaction(async (session) => {
      const opt = session ? { session } : {};
      const payment = await CustomerPayment.findOneAndDelete({ _id: paymentId, userId }, opt).exec();
      if (!payment) throw new AppError('Payment record not found', HTTP_STATUS.NOT_FOUND);
      if (payment.customer) await this.calculateCustomerBalance(payment.customer, userId, session);
    }));
    return { success: true, message: 'Payment deleted successfully and ledger recalculated' };
  },

  async getSuggestions(userId) {
    if (!userId) throw new Error('userId is required');
    const villages = await Customer.distinct('village', { userId, village: { $nin: [null, ''] } });
    const mandals = await Customer.distinct('mandal', { userId, mandal: { $nin: [null, ''] } });
    return {
      villages: villages.filter(Boolean).map((v) => v.trim()).sort(),
      mandals: mandals.filter(Boolean).map((m) => m.trim()).sort(),
    };
  },

  async createCustomer(data, userId) {
    if (!userId) throw new Error('userId is required');
    const mobileTrimmed = (data.mobile || '').trim();
    if (!mobileTrimmed) {
      throw new Error('Mobile number is required for customer registration');
    }

    const existing = await Customer.findOne({ userId, mobile: mobileTrimmed, customerType: 'ADDED', isActive: { $ne: false } }).lean().exec();
    if (existing) {
      throw new Error(`Customer with mobile number ${mobileTrimmed} already exists`);
    }

    const nameTrimmed = (data.name || '').trim();

    const text = (key) => (data[key] === undefined || data[key] === null ? undefined : String(data[key]).trim());
    const customer = await Customer.create({
      userId,
      name: nameTrimmed || `Customer ${mobileTrimmed.slice(-4)}`,
      mobile: mobileTrimmed,
      village: text('village'),
      mandal: text('mandal'),
      district: text('district'),
      state: text('state'),
      address: text('address'),
      gstin: text('gstin')?.toUpperCase(),
      type: text('type'),
      customerType: 'ADDED',
      status: 'Active',
      ...readOpeningBalance(data),
      creditLimit: data.creditLimit === undefined || data.creditLimit === null ? 50000 : readCreditLimit(data.creditLimit),
    });

    await this.calculateCustomerBalance(customer._id, userId);

    return await Customer.findOne({ _id: customer._id, userId }).lean().exec();
  },

  async updateCustomer(id, data, userId) {
    if (!userId) throw new Error('userId is required');
    if (!id || !mongoose.Types.ObjectId.isValid(id)) {
      throw new AppError('Invalid Customer ID format', HTTP_STATUS.BAD_REQUEST);
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new AppError('Invalid update payload', HTTP_STATUS.BAD_REQUEST);
    }

    const ALLOWED_FIELDS = ['name', 'mobile', 'village', 'mandal', 'district', 'state', 'address', 'gstin', 'type', 'creditLimit', 'openingBalance', 'openingBalanceType', 'openingBalanceDate', 'openingBalanceNotes'];
    const disallowed = Object.keys(data).filter((k) => !ALLOWED_FIELDS.includes(k));
    if (disallowed.length > 0) {
      throw new AppError(`Disallowed field(s) in customer update: ${disallowed.join(', ')}`, HTTP_STATUS.BAD_REQUEST);
    }

    const payload = {};
    if (data.name !== undefined) {
      const trimmed = String(data.name).trim();
      if (!trimmed) throw new AppError('Customer name cannot be empty', HTTP_STATUS.BAD_REQUEST);
      payload.name = trimmed;
    }
    if (data.mobile !== undefined) {
      const trimmedMobile = String(data.mobile).trim();
      if (!trimmedMobile) throw new AppError('Customer mobile cannot be empty', HTTP_STATUS.BAD_REQUEST);
      const existing = await Customer.findOne({ _id: { $ne: id }, userId, mobile: trimmedMobile, customerType: 'ADDED', isActive: { $ne: false } }).lean().exec();
      if (existing) {
        throw new AppError(`Customer with mobile number ${trimmedMobile} already exists`, HTTP_STATUS.CONFLICT);
      }
      payload.mobile = trimmedMobile;
    }
    if (data.village !== undefined) payload.village = String(data.village).trim();
    if (data.mandal !== undefined) payload.mandal = String(data.mandal).trim();
    if (data.district !== undefined) payload.district = String(data.district).trim();
    if (data.state !== undefined) payload.state = String(data.state).trim();
    if (data.address !== undefined) payload.address = String(data.address).trim();
    if (data.gstin !== undefined) payload.gstin = String(data.gstin).trim().toUpperCase();
    if (data.type !== undefined) payload.type = String(data.type).trim();
    if (data.creditLimit !== undefined) payload.creditLimit = readCreditLimit(data.creditLimit);
    Object.assign(payload, readOpeningBalance(data));

    if (Object.keys(payload).length === 0) {
      throw new AppError('No valid fields provided for update', HTTP_STATUS.BAD_REQUEST);
    }

    const updated = await Customer.findOneAndUpdate({ _id: id, userId }, { $set: payload }, { returnDocument: 'after', runValidators: true }).exec();
    if (!updated) {
      throw new AppError('Customer not found', HTTP_STATUS.NOT_FOUND);
    }

    await this.calculateCustomerBalance(updated._id, userId);
    return await Customer.findOne({ _id: id, userId }).lean().exec();
  },

  async deleteCustomer(id, userId) {
    if (!userId) throw new Error('userId is required');
    const customer = await Customer.findOne({ _id: id, userId }).lean().exec();
    if (!customer) {
      throw new Error('Customer not found');
    }
    if ((customer.outstandingBalance || 0) > 0) {
      throw new Error(`Cannot delete customer ${customer.name} with active outstanding balance of ₹ ${customer.outstandingBalance.toLocaleString('en-IN')}`);
    }
    return await Customer.findOneAndDelete({ _id: id, userId }).exec();
  },

  async addNote(customerId, noteData, userId) {
    if (!userId) throw new Error('userId is required');
    const customer = await Customer.findOne({ _id: customerId, userId }).exec();
    if (!customer) throw new Error('Customer not found');
    const text = (noteData.text || '').trim();
    if (!text) throw new Error('Note text cannot be empty');

    customer.notes.push({ text, author: noteData.author || 'Admin', createdAt: new Date() });
    await customer.save();
    return customer.notes;
  },

  async updateNote(customerId, noteId, noteData, userId) {
    if (!userId) throw new Error('userId is required');
    const customer = await Customer.findOne({ _id: customerId, userId }).exec();
    if (!customer) throw new Error('Customer not found');
    const note = customer.notes.id(noteId);
    if (!note) throw new Error('Note not found');
    if (noteData.text) note.text = noteData.text.trim();
    await customer.save();
    return customer.notes;
  },

  async deleteNote(customerId, noteId, userId) {
    if (!userId) throw new Error('userId is required');
    const customer = await Customer.findOne({ _id: customerId, userId }).exec();
    if (!customer) throw new Error('Customer not found');
    customer.notes.pull({ _id: noteId });
    await customer.save();
    return customer.notes;
  },

  async addDocument(customerId, docData, userId) {
    if (!userId) throw new Error('userId is required');
    const customer = await Customer.findOne({ _id: customerId, userId }).exec();
    if (!customer) throw new Error('Customer not found');
    const title = (docData.title || '').trim();
    const fileUrl = (docData.fileUrl || '').trim();
    if (!title || !fileUrl) throw new Error('Document title and fileUrl are required');

    customer.documents.push({
      title,
      fileUrl,
      fileType: docData.fileType || 'PDF',
      uploadedAt: new Date(),
    });
    await customer.save();
    return customer.documents;
  },

  async deleteDocument(customerId, docId, userId) {
    if (!userId) throw new Error('userId is required');
    const customer = await Customer.findOne({ _id: customerId, userId }).exec();
    if (!customer) throw new Error('Customer not found');
    customer.documents.pull({ _id: docId });
    await customer.save();
    return customer.documents;
  },
};
