import mongoose from 'mongoose';
import { SalesInvoice } from '../../sales/models/salesInvoice.model.js';
import { SalesReturn } from '../../sales/models/salesReturn.model.js';
import { Purchase } from '../../purchases/models/purchase.model.js';
import { PurchaseReturn } from '../../purchases/models/purchaseReturn.model.js';
import { salesInvoiceService } from '../../sales/services/salesInvoice.service.js';
import { keepSameTenant } from '../../../common/tenantScope.js';
import { fromPaise } from '../../../utils/money.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { istDateParts, istStartOf, istEndOf, parseIstDay } from '../../../utils/istDates.js';

/*
 * GST figures for reports, built only from what each document stored when it was saved.
 *
 * Tax heads (CGST / SGST / IGST) are read from the invoice, credit note or purchase itself.
 * They are never re-split with the shop's current GST setting, so changing that setting
 * (or buying from another state) does not rewrite history.
 *
 * Documented fallback, for tax that has no stored head:
 *   - documents saved before tax heads were recorded,
 *   - purchase lines where the GST amount was typed instead of a rate,
 *   - supplier returns (they store only the GST amount),
 * that tax is split by the document's OWN GST type (for a supplier return: its purchase's),
 * CGST = half rounded down to the paisa, SGST = the rest, as the credit-note code already does.
 * The number of documents that needed this is reported, so it is visible.
 *
 * All sums are done in paise (whole numbers) and converted to rupees at the end.
 */

const num = (expr) => ({ $toDouble: { $ifNull: [expr, 0] } });
const paise = (expr) => ({ $round: [{ $multiply: [num(expr), 100] }, 0] });
const isIgst = (typeExpr) => ({ $eq: [{ $ifNull: [typeExpr, 'CGST_SGST'] }, 'IGST'] });

/**
 * { c, s, i, t, fb } in paise for one document or line.
 * Stored heads are used as they are; any GST not covered by them is split by the document's own type.
 */
const headsOf = ({ cgst = 0, sgst = 0, igst = 0, tax, type }) => ({
  $let: {
    vars: { c: paise(cgst), s: paise(sgst), i: paise(igst), t: paise(tax), igstDoc: isIgst(type) },
    in: {
      $let: {
        vars: { rest: { $subtract: ['$$t', { $add: ['$$c', '$$s', '$$i'] }] } },
        in: {
          $cond: [
            { $lt: ['$$rest', 0] },
            // Stored heads larger than the GST total: trust the total and split it by type
            {
              c: { $cond: ['$$igstDoc', 0, { $floor: { $divide: ['$$t', 2] } }] },
              s: { $cond: ['$$igstDoc', 0, { $subtract: ['$$t', { $floor: { $divide: ['$$t', 2] } }] }] },
              i: { $cond: ['$$igstDoc', '$$t', 0] },
              t: '$$t',
              fb: { $cond: [{ $gt: ['$$t', 0] }, 1, 0] },
            },
            {
              c: { $add: ['$$c', { $cond: ['$$igstDoc', 0, { $floor: { $divide: ['$$rest', 2] } }] }] },
              s: { $add: ['$$s', { $cond: ['$$igstDoc', 0, { $subtract: ['$$rest', { $floor: { $divide: ['$$rest', 2] } }] }] }] },
              i: { $add: ['$$i', { $cond: ['$$igstDoc', '$$rest', 0] }] },
              t: '$$t',
              fb: { $cond: [{ $gt: ['$$rest', 0] }, 1, 0] },
            },
          ],
        },
      },
    },
  },
});

const sumGroup = (id) => ({
  $group: {
    _id: id,
    count: { $sum: 1 },
    taxable: { $sum: '$taxableP' },
    cgst: { $sum: '$h.c' },
    sgst: { $sum: '$h.s' },
    igst: { $sum: '$h.i' },
    tax: { $sum: '$h.t' },
    fallback: { $sum: '$h.fb' },
  },
});

const EMPTY = { count: 0, taxable: 0, cgst: 0, sgst: 0, igst: 0, tax: 0, fallback: 0 };
const pick = (row) => ({ ...EMPTY, ...(row || {}), _id: undefined });
const rateKey = (rate) => (rate === null || rate === undefined ? null : Number(rate));

// ── Sales invoices ────────────────────────────────────────────────────────────
const invoiceTaxable = {
  $cond: [{ $gt: [num('$taxableAmount'), 0] }, paise('$taxableAmount'), paise({ $subtract: [num('$totalAmount'), num('$taxAmount')] })],
};
const invoiceLineTax = { $cond: [{ $gt: [num('$items.taxAmount'), 0] }, '$items.taxAmount', '$items.gstAmount'] };
const invoiceLineTaxable = {
  $cond: [
    { $gt: [num('$items.taxableAmount'), 0] },
    paise('$items.taxableAmount'),
    paise({ $subtract: [num({ $ifNull: ['$items.totalAmount', '$items.lineTotal'] }), num(invoiceLineTax)] }),
  ],
};

const salesInvoiceFacet = () => ({
  $facet: {
    totals: [
      { $project: { taxableP: invoiceTaxable, h: headsOf({ cgst: '$cgstAmount', sgst: '$sgstAmount', igst: '$igstAmount', tax: '$taxAmount', type: '$gstType' }) } },
      sumGroup(null),
    ],
    rates: [
      { $unwind: '$items' },
      {
        $project: {
          rate: { $ifNull: ['$items.gstRate', 0] },
          taxableP: invoiceLineTaxable,
          h: headsOf({ cgst: '$items.cgstAmount', sgst: '$items.sgstAmount', igst: '$items.igstAmount', tax: invoiceLineTax, type: '$gstType' }),
        },
      },
      sumGroup('$rate'),
    ],
  },
});

// ── Credit notes (sales returns) ─────────────────────────────────────────────
const creditNoteFacet = () => ({
  $facet: {
    totals: [
      { $project: { taxableP: paise('$taxableAmount'), h: headsOf({ cgst: '$cgstAmount', sgst: '$sgstAmount', igst: '$igstAmount', tax: '$taxAmount', type: '$gstType' }) } },
      sumGroup(null),
    ],
    rates: [
      { $unwind: '$items' },
      {
        $project: {
          rate: { $ifNull: ['$items.gstRate', 0] },
          taxableP: paise('$items.taxableAmount'),
          h: headsOf({ cgst: '$items.cgstAmount', sgst: '$items.sgstAmount', igst: '$items.igstAmount', tax: '$items.gstAmount', type: '$gstType' }),
        },
      },
      sumGroup('$rate'),
    ],
  },
});

// ── Purchases ────────────────────────────────────────────────────────────────
const purchaseTaxable = {
  $cond: [{ $gt: [num('$taxableAmount'), 0] }, paise('$taxableAmount'), paise({ $subtract: [num('$totalInvoiceAmount'), num('$taxAmount')] })],
};
const breakdownSum = (field) => ({ $reduce: { input: { $ifNull: ['$gstBreakdown', []] }, initialValue: 0, in: { $add: ['$$value', paise(`$$this.${field}`)] } } });

const purchaseFacet = () => ({
  $facet: {
    totals: [
      { $project: { taxableP: purchaseTaxable, h: headsOf({ cgst: '$cgstAmount', sgst: '$sgstAmount', igst: '$igstAmount', tax: '$taxAmount', type: '$gstType' }) } },
      sumGroup(null),
    ],
    // Rate rows come from the rate-wise breakdown saved on the purchase. Whatever the breakdown
    // does not cover (0% lines, typed GST amounts, purchases saved before it existed) becomes one
    // extra row: rate 0 when it carries no GST, otherwise "rate not recorded".
    rates: [
      {
        $project: {
          gstType: 1,
          rows: {
            $concatArrays: [
              {
                $map: {
                  input: { $ifNull: ['$gstBreakdown', []] },
                  as: 'b',
                  in: { rate: '$$b.rate', taxable: '$$b.taxableAmount', cgst: '$$b.cgstAmount', sgst: '$$b.sgstAmount', igst: '$$b.igstAmount', tax: '$$b.taxAmount', inBreakdown: true },
                },
              },
              [{
                rate: { $cond: [{ $gt: [{ $subtract: [paise('$taxAmount'), breakdownSum('taxAmount')] }, 0] }, null, 0] },
                taxable: { $divide: [{ $subtract: [purchaseTaxable, breakdownSum('taxableAmount')] }, 100] },
                cgst: 0,
                sgst: 0,
                igst: 0,
                tax: { $divide: [{ $max: [0, { $subtract: [paise('$taxAmount'), breakdownSum('taxAmount')] }] }, 100] },
                inBreakdown: false,
              }],
            ],
          },
        },
      },
      { $unwind: '$rows' },
      { $match: { $or: [{ 'rows.inBreakdown': true }, { 'rows.taxable': { $gt: 0 } }, { 'rows.tax': { $gt: 0 } }] } },
      {
        $project: {
          rate: '$rows.rate',
          taxableP: paise('$rows.taxable'),
          h: headsOf({ cgst: '$rows.cgst', sgst: '$rows.sgst', igst: '$rows.igst', tax: '$rows.tax', type: '$gstType' }),
        },
      },
      sumGroup('$rate'),
    ],
  },
});

// ── Supplier returns (debit notes) ───────────────────────────────────────────
// They store only the GST amount: its head follows the original purchase's own GST split,
// and its rate comes from the purchase line it was returned from.
const supplierReturnStages = (userObjId) => [
  { $lookup: { from: 'purchases', localField: 'purchaseId', foreignField: '_id', as: 'purchase' } },
  keepSameTenant('purchase', userObjId),
  { $lookup: { from: 'purchaseitems', localField: 'purchaseItemId', foreignField: '_id', as: 'line' } },
  keepSameTenant('line', userObjId),
  {
    $addFields: {
      p: { $first: '$purchase' },
      lineRate: { $first: '$line.gstPercent' },
    },
  },
  {
    $addFields: {
      returnType: {
        $cond: [
          { $gt: [num('$p.igstAmount'), 0] },
          'IGST',
          { $cond: [{ $gt: [{ $add: [num('$p.cgstAmount'), num('$p.sgstAmount')] }, 0] }, 'CGST_SGST', { $ifNull: ['$p.gstType', 'CGST_SGST'] }] },
        ],
      },
    },
  },
  {
    $project: {
      rate: { $cond: [{ $gt: [num('$taxAmount'), 0] }, { $ifNull: ['$lineRate', null] }, 0] },
      taxableP: paise({ $subtract: [num('$returnValue'), num('$taxAmount')] }),
      // Supplier returns never store heads, so all of their GST is split by the purchase's type
      h: headsOf({ tax: '$taxAmount', type: '$returnType' }),
    },
  },
];

const supplierReturnFacet = () => ({
  $facet: {
    totals: [sumGroup(null)],
    rates: [sumGroup('$rate')],
  },
});

const firstOf = (result) => result?.[0] || { totals: [], rates: [] };
const facetResult = (result) => {
  const r = firstOf(result);
  return { totals: pick(r.totals?.[0]), rates: (r.rates || []).map((row) => ({ ...pick(row), rate: rateKey(row._id) })) };
};

/**
 * Raw GST sums (paise) for the given filters. Used by the GST report and by the business report,
 * so both show the same heads.
 *
 * @param {object} p
 * @param {object} p.userObjId              shop (tenant) id
 * @param {object} p.salesMatch             $match for sales invoices (must contain userId)
 * @param {Array}  p.creditNoteStages       stages that select the credit notes (must start with a userId $match)
 * @param {object} p.purchaseMatch          $match for purchases (must contain userId)
 * @param {object} [p.purchaseRange]        { from, to } on purchaseDate (createdAt when missing), or null for all time
 * @param {object} p.supplierReturnMatch    $match for supplier returns (must contain userId)
 */
export const aggregateGst = async ({ userObjId, salesMatch, creditNoteStages, purchaseMatch, purchaseRange = null, supplierReturnMatch }) => {
  const purchaseStages = [{ $match: purchaseMatch }];
  if (purchaseRange) {
    purchaseStages.push(
      { $addFields: { resolvedDate: { $ifNull: ['$purchaseDate', '$createdAt'] } } },
      { $match: { resolvedDate: { $gte: purchaseRange.from, $lte: purchaseRange.to } } }
    );
  }
  const [sales, creditNotes, purchases, supplierReturns] = await Promise.all([
    SalesInvoice.aggregate([{ $match: salesMatch }, salesInvoiceFacet()]),
    SalesReturn.aggregate([...creditNoteStages, creditNoteFacet()]),
    Purchase.aggregate([...purchaseStages, purchaseFacet()]),
    PurchaseReturn.aggregate([{ $match: supplierReturnMatch }, ...supplierReturnStages(userObjId), supplierReturnFacet()]),
  ]);
  return {
    sales: facetResult(sales),
    creditNotes: facetResult(creditNotes),
    purchases: facetResult(purchases),
    supplierReturns: facetResult(supplierReturns),
  };
};

// ── Shaping helpers (paise in, rupees out) ───────────────────────────────────
const minus = (a, b) => ({
  count: a.count,
  taxable: a.taxable - b.taxable,
  cgst: a.cgst - b.cgst,
  sgst: a.sgst - b.sgst,
  igst: a.igst - b.igst,
  tax: a.tax - b.tax,
});
export const toRupees = (row) => ({
  taxableAmount: fromPaise(row.taxable),
  cgst: fromPaise(row.cgst),
  sgst: fromPaise(row.sgst),
  igst: fromPaise(row.igst),
  totalTax: fromPaise(row.tax),
});

/** Rate rows of documents and of their returns, side by side, with the net (documents − returns). */
export const netRateRows = (docRows, returnRows) => {
  const keys = [...new Set([...docRows, ...returnRows].map((r) => r.rate))];
  return keys
    .map((rate) => {
      const doc = docRows.find((r) => r.rate === rate) || EMPTY;
      const ret = returnRows.find((r) => r.rate === rate) || EMPTY;
      const net = minus(doc, ret);
      return {
        rate,
        rateRecorded: rate !== null,
        lines: doc.count,
        gross: toRupees(doc),
        returns: toRupees(ret),
        net: { ...toRupees(net), grossAmount: fromPaise(net.taxable + net.tax) },
      };
    })
    .sort((a, b) => (a.rate === null ? 1 : b.rate === null ? -1 : a.rate - b.rate));
};

/** Net of documents minus their returns, as rupees, with the document and return parts. */
export const netSection = (docs, returns) => ({
  documents: { count: docs.count, ...toRupees(docs) },
  returns: { count: returns.count, ...toRupees(returns) },
  net: toRupees(minus(docs, returns)),
});

// ── Periods ──────────────────────────────────────────────────────────────────
export const GST_PERIODS = ['THIS_MONTH', 'LAST_MONTH', 'THIS_FINANCIAL_YEAR', 'CUSTOM'];
const pad = (n) => String(n).padStart(2, '0');
const istDay = (date) => {
  const { year, month, day } = istDateParts(date);
  return `${year}-${pad(month + 1)}-${pad(day)}`;
};
const MAX_CUSTOM_DAYS = 3 * 366;

/** Period for the GST report, in Indian calendar days. Default: last month. */
export const resolveGstPeriod = (query = {}, now = new Date()) => {
  const period = String(query.period || 'LAST_MONTH').toUpperCase();
  const { year, month, day } = istDateParts(now);
  let from;
  let to;
  if (period === 'THIS_MONTH') {
    from = istStartOf(year, month, 1);
    to = istEndOf(year, month, day);
  } else if (period === 'LAST_MONTH') {
    from = istStartOf(year, month - 1, 1);
    to = istEndOf(year, month, 0);
  } else if (period === 'THIS_FINANCIAL_YEAR') {
    // Indian financial year: 1 April to 31 March
    const fyStart = month >= 3 ? year : year - 1;
    from = istStartOf(fyStart, 3, 1);
    to = istEndOf(year, month, day);
  } else if (period === 'CUSTOM') {
    from = parseIstDay(query.startDate);
    to = parseIstDay(query.endDate, { end: true });
    if (!from || !to || !/^\d{4}-\d{2}-\d{2}$/.test(String(query.startDate).trim()) || !/^\d{4}-\d{2}-\d{2}$/.test(String(query.endDate).trim())) {
      throw new AppError('Please choose valid start and end dates (YYYY-MM-DD).', HTTP_STATUS.BAD_REQUEST);
    }
    if (from > to) throw new AppError('The start date must be on or before the end date.', HTTP_STATUS.BAD_REQUEST);
    if ((to - from) / 86400000 > MAX_CUSTOM_DAYS) {
      throw new AppError('Please choose a period of at most 3 years.', HTTP_STATUS.BAD_REQUEST);
    }
  } else {
    throw new AppError(`Unknown GST report period. Use one of: ${GST_PERIODS.join(', ')}.`, HTTP_STATUS.BAD_REQUEST);
  }
  return { period, from, to, startDate: istDay(from), endDate: istDay(to) };
};

// ── Document summaries ───────────────────────────────────────────────────────
const NUMERIC_ORDER = { locale: 'en', numericOrdering: true };
const numberRange = async (Model, match, field) => {
  const [first, last] = await Promise.all([1, -1].map((dir) => Model.findOne(match).select(field)
    .sort({ [field]: dir }).collation(NUMERIC_ORDER).lean().exec()));
  return { fromNumber: first?.[field] ?? null, toNumber: last?.[field] ?? null };
};

const MAX_CANCELLED_LISTED = 100;

const documentSummaries = async (userObjId, from, to, startDate, endDate) => {
  const creditNoteMatch = { userId: userObjId, date: { $gte: from, $lte: to } };
  const purchaseMatch = {
    userId: userObjId,
    isDeleted: { $ne: true },
    $or: [{ purchaseDate: { $gte: from, $lte: to } }, { purchaseDate: null, createdAt: { $gte: from, $lte: to } }],
  };
  const returnMatch = { userId: userObjId, returnDate: { $gte: from, $lte: to } };
  const [invoices, creditNoteCount, creditNoteRange, purchaseCount, purchaseWithGst, returnCount, returnWithGst, returnRange] = await Promise.all([
    salesInvoiceService.getGstDocumentSummary(String(userObjId), { dateFrom: startDate, dateTo: endDate }),
    SalesReturn.countDocuments(creditNoteMatch),
    numberRange(SalesReturn, creditNoteMatch, 'creditNoteNumber'),
    Purchase.countDocuments(purchaseMatch),
    Purchase.countDocuments({ ...purchaseMatch, taxAmount: { $gt: 0 } }),
    PurchaseReturn.countDocuments(returnMatch),
    PurchaseReturn.countDocuments({ ...returnMatch, taxAmount: { $gt: 0 } }),
    numberRange(PurchaseReturn, returnMatch, 'returnNumber'),
  ]);
  return {
    salesInvoices: {
      fromNumber: invoices.fromSerialNo,
      toNumber: invoices.toSerialNo,
      totalIssued: invoices.totalIssued,
      cancelledCount: invoices.cancelledCount,
      netIssued: invoices.netIssued,
      cancelledInvoices: invoices.cancelledInvoices.slice(0, MAX_CANCELLED_LISTED),
    },
    creditNotes: { count: creditNoteCount, ...creditNoteRange },
    purchaseBills: { count: purchaseCount, withGstCount: purchaseWithGst },
    supplierReturns: { count: returnCount, withGstCount: returnWithGst, ...returnRange },
  };
};

// ── The GST report ───────────────────────────────────────────────────────────
export const gstReportService = {
  /**
   * GST report of one shop for a period (default: last month).
   * Read-only: no invoice, purchase or return is changed.
   */
  async getGstReport(userId, query = {}) {
    if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) throw new AppError('Shop not found', HTTP_STATUS.UNAUTHORIZED);
    const userObjId = new mongoose.Types.ObjectId(String(userId));
    const { period, from, to, startDate, endDate } = resolveGstPeriod(query);

    const [gst, documents] = await Promise.all([
      aggregateGst({
        userObjId,
        salesMatch: { userId: userObjId, status: { $ne: 'Cancelled' }, date: { $gte: from, $lte: to } },
        creditNoteStages: [{ $match: { userId: userObjId, date: { $gte: from, $lte: to } } }],
        purchaseMatch: { userId: userObjId, isDeleted: { $ne: true } },
        purchaseRange: { from, to },
        supplierReturnMatch: { userId: userObjId, returnDate: { $gte: from, $lte: to } },
      }),
      documentSummaries(userObjId, from, to, startDate, endDate),
    ]);

    const output = netSection(gst.sales.totals, gst.creditNotes.totals);
    const input = netSection(gst.purchases.totals, gst.supplierReturns.totals);
    const outNet = minus(gst.sales.totals, gst.creditNotes.totals);
    const inNet = minus(gst.purchases.totals, gst.supplierReturns.totals);
    const difference = minus(outNet, inNet);

    return {
      period: { key: period, startDate, endDate },
      outputTax: output,
      inputTax: input,
      netSummary: {
        // Output GST minus input GST, head by head. Indicative only: the legal set-off order
        // between IGST, CGST and SGST is not applied, and it is not a GSTR-3B computation.
        isIndicative: true,
        byHead: { cgst: fromPaise(difference.cgst), sgst: fromPaise(difference.sgst), igst: fromPaise(difference.igst), totalTax: fromPaise(difference.tax) },
        indicativePayable: fromPaise(Math.max(0, difference.tax)),
        indicativeCredit: fromPaise(Math.max(0, -difference.tax)),
      },
      rateWise: {
        sales: netRateRows(gst.sales.rates, gst.creditNotes.rates),
        purchases: netRateRows(gst.purchases.rates, gst.supplierReturns.rates),
      },
      documents,
      dataQuality: {
        // Documents whose GST (or part of it) had no stored head and was split by the document's own GST type
        salesInvoicesSplitByOwnType: gst.sales.totals.fallback,
        creditNotesSplitByOwnType: gst.creditNotes.totals.fallback,
        purchasesSplitByOwnType: gst.purchases.totals.fallback,
        supplierReturnsSplitByPurchaseType: gst.supplierReturns.totals.fallback,
      },
      notes: [
        'Tax heads are taken from each saved document, not from the current shop setting.',
        'Net GST is indicative: it does not apply the GST set-off order and is not a GSTR-1 or GSTR-3B return.',
        'Supplier returns store only the GST amount; it is split the way the original purchase was taxed.',
        'Please have the figures verified by your CA before filing.',
      ],
    };
  },
};
