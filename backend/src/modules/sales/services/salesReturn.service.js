import mongoose from 'mongoose';
import { SalesReturn } from '../models/salesReturn.model.js';
import { SalesInvoice } from '../models/salesInvoice.model.js';
import { InvoiceCounter } from '../models/invoiceCounter.model.js';
import { Product } from '../../products/models/product.model.js';
import { ProductBatch } from '../../products/models/productBatch.model.js';
import { StockLedger } from '../../purchases/models/stockLedger.model.js';
import { customerService } from '../../customers/services/customer.service.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { RECEIPT_PAYMENT_MODES } from '../../../common/paymentModes.js';
import { withRetriedTransaction } from '../../../utils/transaction.utils.js';
import { runExclusive } from '../../../utils/exclusive.utils.js';
import { getShopPrefixLetter } from '../../../utils/shopSettingsCache.utils.js';
import { toPaise, fromPaise, sharePaise } from '../../../utils/money.js';
import { logger } from '../../../config/logger.config.js';

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/** Indian financial year of a date, e.g. "2627" for April 2026 to March 2027. */
export const financialYearCode = (date = new Date()) => {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  const startYear = ist.getUTCMonth() >= 3 ? ist.getUTCFullYear() : ist.getUTCFullYear() - 1;
  return `${String(startYear).slice(-2)}${String(startYear + 1).slice(-2)}`;
};

/** CN-<shop letter><financial year>-<serial>: one gap-free series per shop and financial year, at most 16 characters. */
const nextCreditNoteNumber = async (userId, session) => {
  const fy = financialYearCode();
  const opt = session ? { session } : {};
  const key = { userId, prefix: 'CN', period: fy };
  let counter = await InvoiceCounter.findOneAndUpdate(key, { $inc: { seq: 1 } }, { ...opt, returnDocument: 'after' });
  if (!counter) [counter] = await InvoiceCounter.create([{ ...key, seq: 1 }], opt);
  const letter = await getShopPrefixLetter(userId, 'V');
  return `CN-${letter}${fy}-${String(counter.seq).padStart(4, '0')}`;
};

/**
 * Amounts of a partial return of one invoice line, exact to the paisa. The return that completes the
 * line gets exactly what is left, so all returns together never exceed the line.
 */
const lineReturnAmounts = (item, quantity, earlierReturns) => {
  const soldQty = Number(item.quantity);
  const leftQty = soldQty - earlierReturns.quantity;
  const isLast = Math.abs(leftQty - quantity) < 1e-9;
  const part = (field) => {
    const linePaise = toPaise(item[field] || 0);
    if (isLast) return linePaise - (earlierReturns.paise[field] || 0);
    return sharePaise(linePaise, Math.round(quantity * 1000), Math.round(soldQty * 1000));
  };
  const out = {};
  for (const field of ['discountAmount', 'billDiscountAmount', 'taxableAmount', 'cgstAmount', 'sgstAmount', 'igstAmount']) out[field] = part(field);
  // Bills saved before the GST split existed only store the total GST
  if (!item.cgstAmount && !item.sgstAmount && !item.igstAmount) {
    const gst = part('gstAmount');
    out.cgstAmount = Math.floor(gst / 2);
    out.sgstAmount = gst - out.cgstAmount;
  }
  out.gstAmount = out.cgstAmount + out.sgstAmount + out.igstAmount;
  return out;
};

export const salesReturnService = {
  /**
   * Creates a credit note for returned goods.
   * data: { items: [{ itemId, quantity }], reason, refundAmount?, refundMode?, idempotencyKey? }
   */
  async createReturn(invoiceId, data, userId) {
    if (!userId) throw new AppError('Authentication required.', HTTP_STATUS.UNAUTHORIZED);
    if (!mongoose.isValidObjectId(invoiceId)) throw new AppError('Invalid invoice ID', HTTP_STATUS.BAD_REQUEST);
    const reason = String(data?.reason || '').trim();
    if (!reason) throw new AppError('Please give a reason for the return', HTTP_STATUS.BAD_REQUEST);
    const requested = Array.isArray(data?.items) ? data.items.filter((i) => Number(i?.quantity) > 0) : [];
    if (requested.length === 0) throw new AppError('Select at least one item and quantity to return', HTTP_STATUS.BAD_REQUEST);
    const refundMode = data.refundMode || 'Cash';
    if (!RECEIPT_PAYMENT_MODES.includes(refundMode)) throw new AppError('Invalid refund mode', HTTP_STATUS.BAD_REQUEST);
    const wantedRefundPaise = Math.max(0, toPaise(data.refundAmount || 0));
    const idempotencyKey = data.idempotencyKey ? String(data.idempotencyKey).slice(0, 200) : null;

    return await runExclusive(userId, () => withRetriedTransaction(async (session) => {
      const opt = session ? { session } : {};
      if (idempotencyKey) {
        const existing = await SalesReturn.findOne({ userId, idempotencyKey }, null, opt);
        if (existing) return existing;
      }

      const invoice = await SalesInvoice.findOne({ _id: invoiceId, userId }, null, opt);
      if (!invoice) throw new AppError('Invoice not found', HTTP_STATUS.NOT_FOUND);
      if (invoice.status === 'Cancelled' || invoice.isDeleted) {
        throw new AppError('A cancelled invoice cannot have returns', HTTP_STATUS.BAD_REQUEST);
      }

      const earlier = await SalesReturn.find({ userId, invoiceId: invoice._id }, null, opt).lean();
      const earlierByItem = new Map();
      for (const ret of earlier) {
        for (const it of ret.items) {
          const key = String(it.invoiceItemId);
          const acc = earlierByItem.get(key) || { quantity: 0, paise: {}, allocations: new Map() };
          acc.quantity += Number(it.quantity);
          for (const field of ['discountAmount', 'billDiscountAmount', 'taxableAmount', 'cgstAmount', 'sgstAmount', 'igstAmount', 'gstAmount']) {
            acc.paise[field] = (acc.paise[field] || 0) + toPaise(it[field] || 0);
          }
          for (const a of it.batchAllocations || []) {
            const batchKey = String(a.batchId || a.batchNumber);
            acc.allocations.set(batchKey, (acc.allocations.get(batchKey) || 0) + Number(a.quantity));
          }
          earlierByItem.set(key, acc);
        }
      }

      const returnItems = [];
      for (const req of requested) {
        const item = invoice.items.id(req.itemId);
        if (!item) throw new AppError('An item to return is not on this invoice', HTTP_STATUS.BAD_REQUEST);
        const quantity = Number(req.quantity);
        const before = earlierByItem.get(String(item._id)) || { quantity: 0, paise: {}, allocations: new Map() };
        const left = Number(item.quantity) - before.quantity;
        if (!Number.isFinite(quantity) || quantity > left + 1e-9) {
          throw new AppError(`Only ${Math.max(0, left)} of "${item.productName}" can still be returned`, HTTP_STATUS.BAD_REQUEST);
        }
        if (returnItems.some((r) => String(r.invoiceItemId) === String(item._id))) {
          throw new AppError(`"${item.productName}" is listed twice`, HTTP_STATUS.BAD_REQUEST);
        }
        const amounts = lineReturnAmounts(item, quantity, before);

        // Back to the batches it was sold from, taking batches that still have unreturned units
        const batchAllocations = [];
        let toPlace = quantity;
        for (const a of item.batchAllocations || []) {
          if (toPlace <= 1e-9) break;
          const batchKey = String(a.batchId || a.batchNumber);
          const free = Number(a.quantity) - (before.allocations.get(batchKey) || 0);
          const take = Math.min(free, toPlace);
          if (take > 0) {
            batchAllocations.push({ batchId: a.batchId || null, batchNumber: a.batchNumber || '', quantity: take });
            toPlace -= take;
          }
        }

        returnItems.push({
          invoiceItemId: item._id,
          productId: item.productId,
          productName: item.productName,
          hsnCode: item.hsnCode || '',
          unitName: item.unitName || item.unit || 'Unit',
          quantity,
          unitPrice: item.unitPrice,
          discountAmount: fromPaise(amounts.discountAmount),
          billDiscountAmount: fromPaise(amounts.billDiscountAmount),
          taxableAmount: fromPaise(amounts.taxableAmount),
          gstRate: item.gstRate || 0,
          cgstAmount: fromPaise(amounts.cgstAmount),
          sgstAmount: fromPaise(amounts.sgstAmount),
          igstAmount: fromPaise(amounts.igstAmount),
          gstAmount: fromPaise(amounts.gstAmount),
          lineTotal: fromPaise(amounts.taxableAmount + amounts.gstAmount),
          batchAllocations,
          amounts,
        });
      }

      const sum = (field) => returnItems.reduce((s, r) => s + r.amounts[field], 0);
      const exactPaise = sum('taxableAmount') + sum('gstAmount');
      const invoiceTotalPaise = toPaise(invoice.totalAmount);
      const earlierTotalPaise = earlier.reduce((s, r) => s + toPaise(r.totalAmount), 0);
      const completesInvoice = invoice.items.every((it) => {
        const ret = returnItems.find((r) => String(r.invoiceItemId) === String(it._id));
        const done = (earlierByItem.get(String(it._id))?.quantity || 0) + (ret?.quantity || 0);
        return Math.abs(done - Number(it.quantity)) < 1e-9;
      });
      // Rounded to the rupee like the bill; returns together can never exceed what the bill charged
      const totalPaise = completesInvoice
        ? invoiceTotalPaise - earlierTotalPaise
        : Math.min(Math.floor((exactPaise + 50) / 100) * 100, invoiceTotalPaise - earlierTotalPaise);

      // The credit first reduces what is still open on this bill; paid money beyond that is refunded or kept as advance
      const openDuePaise = toPaise(invoice.dueAmount || 0);
      const adjustedPaise = Math.min(openDuePaise, totalPaise);
      const excessPaise = totalPaise - adjustedPaise;
      const isWalkIn = !invoice.customerId;
      if (wantedRefundPaise > excessPaise) {
        throw new AppError(
          excessPaise > 0
            ? `At most ₹${fromPaise(excessPaise)} can be refunded for this return`
            : 'This return only reduces what is still due on the bill; there is nothing to refund',
          HTTP_STATUS.BAD_REQUEST
        );
      }
      // A walk-in customer has no account to keep an advance in, so the excess is refunded
      const refundPaise = isWalkIn ? excessPaise : wantedRefundPaise;

      const [creditNote] = await SalesReturn.create([{
        userId,
        creditNoteNumber: await nextCreditNoteNumber(userId, session),
        date: new Date(),
        invoiceId: invoice._id,
        invoiceNumber: invoice.invoiceNumber,
        invoiceDate: invoice.date,
        customerId: invoice.customerId || null,
        customerType: invoice.customerType,
        customerName: invoice.customerName,
        customerMobile: invoice.customerMobile,
        reason,
        items: returnItems.map(({ amounts: _a, ...it }) => it),
        gstType: invoice.gstType || (sum('igstAmount') > 0 ? 'IGST' : 'CGST_SGST'),
        subtotal: fromPaise(returnItems.reduce((s, r) => s + toPaise(r.quantity * r.unitPrice), 0)),
        discountAmount: fromPaise(sum('discountAmount') + sum('billDiscountAmount')),
        taxableAmount: fromPaise(sum('taxableAmount')),
        cgstAmount: fromPaise(sum('cgstAmount')),
        sgstAmount: fromPaise(sum('sgstAmount')),
        igstAmount: fromPaise(sum('igstAmount')),
        taxAmount: fromPaise(sum('gstAmount')),
        roundOff: fromPaise(totalPaise - exactPaise),
        totalAmount: fromPaise(totalPaise),
        adjustedAgainstDue: fromPaise(adjustedPaise),
        refundAmount: fromPaise(refundPaise),
        refundMode,
        creditToAdvance: fromPaise(excessPaise - refundPaise),
        idempotencyKey,
        createdBy: data.createdBy || '',
      }], opt);

      // Stock goes back to the original batches; every movement is in the stock history
      for (const it of creditNote.items) {
        const product = it.productId
          ? await Product.findOneAndUpdate({ _id: it.productId, userId }, { $inc: { totalStock: it.quantity } }, { ...opt, returnDocument: 'after' })
          : null;
        const rows = it.batchAllocations.length > 0 ? it.batchAllocations : [{ batchId: null, batchNumber: '', quantity: it.quantity }];
        let running = product ? product.totalStock - it.quantity : 0;
        for (const a of rows) {
          if (a.batchId) {
            await ProductBatch.updateOne({ _id: a.batchId, userId }, { $inc: { currentStock: a.quantity }, $set: { isActive: true } }, opt);
          }
          if (product) {
            await StockLedger.create([{
              userId,
              transactionType: 'SALE_RETURN',
              referenceId: creditNote._id,
              referenceNumber: creditNote.creditNoteNumber,
              productId: it.productId,
              batchId: a.batchId || null,
              batchNumber: a.batchNumber || '',
              quantity: a.quantity,
              sellingPrice: it.unitPrice,
              previousStock: running,
              currentStock: running + a.quantity,
              reason: `Return against ${invoice.invoiceNumber}: ${reason}`,
              createdBy: 'System (Sales Return)',
              timestamp: creditNote.date,
            }], opt);
            running += a.quantity;
          }
        }
      }

      // The invoice itself stays as issued; it only records what was returned
      for (const it of creditNote.items) {
        const line = invoice.items.id(it.invoiceItemId);
        line.returnedQuantity = (Number(line.returnedQuantity) || 0) + it.quantity;
      }
      invoice.returnedAmount = fromPaise(earlierTotalPaise + totalPaise);
      invoice.returnStatus = completesInvoice ? 'FULL' : 'PARTIAL';
      if (isWalkIn) {
        invoice.dueAmount = fromPaise(openDuePaise - adjustedPaise);
        invoice.status = invoice.dueAmount > 0 ? (invoice.paidAmount > 0 ? 'Partial' : 'Due') : 'Paid';
        invoice.dueStatus = invoice.dueAmount > 0 ? invoice.dueStatus : 'No Due';
      }
      await invoice.save(opt);

      if (invoice.customerId) await customerService.calculateCustomerBalance(invoice.customerId, userId, session);
      logger.info(`↩️ Credit note ${creditNote.creditNoteNumber} for ${invoice.invoiceNumber}: ₹${creditNote.totalAmount}`);
      return creditNote;
    }));
  },

  async getReturnsForInvoice(invoiceId, userId) {
    if (!mongoose.isValidObjectId(invoiceId)) throw new AppError('Invalid invoice ID', HTTP_STATUS.BAD_REQUEST);
    return await SalesReturn.find({ userId, invoiceId }).sort({ date: 1 }).lean();
  },

  async getReturnById(id, userId) {
    if (!mongoose.isValidObjectId(id)) throw new AppError('Invalid credit note ID', HTTP_STATUS.BAD_REQUEST);
    const creditNote = await SalesReturn.findOne({ _id: id, userId }).lean();
    if (!creditNote) throw new AppError('Credit note not found', HTTP_STATUS.NOT_FOUND);
    return creditNote;
  },

  async listReturns(query = {}, userId) {
    const filter = { userId };
    if (query.customerId && mongoose.isValidObjectId(query.customerId)) filter.customerId = query.customerId;
    const limit = Math.min(200, Math.max(1, Number(query.limit) || 50));
    const page = Math.max(1, Number(query.page) || 1);
    const [creditNotes, total] = await Promise.all([
      SalesReturn.find(filter).sort({ date: -1 }).skip((page - 1) * limit).limit(limit).lean(),
      SalesReturn.countDocuments(filter),
    ]);
    return { creditNotes, total, page, limit };
  },
};
