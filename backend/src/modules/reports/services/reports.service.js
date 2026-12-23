import mongoose from 'mongoose';
import { SalesInvoice } from '../../sales/models/salesInvoice.model.js';
import { Purchase } from '../../purchases/models/purchase.model.js';
import { Supplier } from '../../suppliers/models/supplier.model.js';
import { SupplierLedger } from '../../suppliers/models/supplierLedger.model.js';
import { Customer } from '../../customers/models/customer.model.js';
import { CustomerPayment } from '../../customers/models/customerPayment.model.js';
import { ProductBatch } from '../../products/models/productBatch.model.js';
import { StockLedger } from '../../purchases/models/stockLedger.model.js';
import { ShopSettings } from '../../settings/models/shopSettings.model.js';
import { productService } from '../../products/services/product.service.js';
import { createSafeSearchRegex } from '../../../utils/regex.utils.js';
import { keepSameTenant } from '../../../common/tenantScope.js';
import { SalesReturn } from '../../sales/models/salesReturn.model.js';
import { PurchaseReturn } from '../../purchases/models/purchaseReturn.model.js';
import { Product as ProductModel } from '../../products/models/product.model.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { istDateParts, istStartOf, istEndOf, parseIstDay, REPORT_TIMEZONE } from '../../../utils/istDates.js';
import { aggregateGst, netRateRows } from './gstReport.service.js';
import { fromPaise } from '../../../utils/money.js';

export const reportsService = {
  async getBIAnalytics(filters = {}, userId) {
    if (!userId) throw new Error('userId is required');
    const userObjId = new mongoose.Types.ObjectId(userId);

    // Days, months and years are Indian calendar days, whatever the server's timezone.
    const now = new Date();
    const { year: currentYear, month: currentMonth, day: currentDay } = istDateParts(now);

    const startOfToday = istStartOf(currentYear, currentMonth, currentDay);
    const endOfToday = istEndOf(currentYear, currentMonth, currentDay);

    const startOfWeek = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

    const startOfMonth = istStartOf(currentYear, currentMonth, 1);
    const startOfPrevMonth = istStartOf(currentYear, currentMonth - 1, 1);
    const endOfPrevMonth = istEndOf(currentYear, currentMonth, 0);

    const startOfYear = istStartOf(currentYear, 0, 1);

    // Parse date period filters if supplied
    let periodStartDate = null;
    let periodEndDate = null;
    if (filters.dateRange === 'TODAY') {
      periodStartDate = startOfToday;
      periodEndDate = endOfToday;
    } else if (filters.dateRange === 'THIS_WEEK') {
      periodStartDate = startOfWeek;
      periodEndDate = endOfToday;
    } else if (filters.dateRange === 'THIS_MONTH') {
      periodStartDate = startOfMonth;
      periodEndDate = endOfToday;
    } else if (filters.dateRange === 'THIS_YEAR') {
      // Calendar year (1 January); THIS_FINANCIAL_YEAR is the Indian April–March year
      periodStartDate = startOfYear;
      periodEndDate = endOfToday;
    } else if (filters.dateRange === 'LAST_MONTH') {
      periodStartDate = startOfPrevMonth;
      periodEndDate = endOfPrevMonth;
    } else if (filters.dateRange === 'THIS_FINANCIAL_YEAR') {
      periodStartDate = istStartOf(currentMonth >= 3 ? currentYear : currentYear - 1, 3, 1);
      periodEndDate = endOfToday;
    } else if (filters.startDate && filters.endDate) {
      periodStartDate = parseIstDay(filters.startDate);
      periodEndDate = parseIstDay(filters.endDate, { end: true });
      if (!periodStartDate || !periodEndDate) {
        throw new AppError('Please choose valid start and end dates.', HTTP_STATUS.BAD_REQUEST);
      }
      if (periodStartDate > periodEndDate) {
        throw new AppError('The start date must be on or before the end date.', HTTP_STATUS.BAD_REQUEST);
      }
    }

    // Build base SalesInvoice match query excluding cancelled/void invoices
    const salesMatch = {
      userId: userObjId,
      status: { $ne: 'Cancelled' },
    };

    if (periodStartDate && periodEndDate) {
      salesMatch.date = { $gte: periodStartDate, $lte: periodEndDate };
    }

    if (filters.customer && filters.customer !== 'ALL') {
      if (mongoose.Types.ObjectId.isValid(filters.customer)) {
        salesMatch.customerId = new mongoose.Types.ObjectId(filters.customer);
      } else {
        const custRegex = createSafeSearchRegex(filters.customer, 'i', 100, 'Customer filter');
        if (custRegex) salesMatch.customerName = custRegex;
      }
    }

    // Build base Purchase match query excluding deleted purchases
    const purchaseMatch = {
      userId: userObjId,
      isDeleted: { $ne: true },
    };

    if (filters.category && filters.category !== 'ALL') {
      const { Product } = await import('../../products/models/product.model.js');
      let catFilter = {};
      if (mongoose.Types.ObjectId.isValid(filters.category)) {
        catFilter = { userId: userObjId, categoryId: new mongoose.Types.ObjectId(filters.category), isDeleted: { $ne: true } };
      } else {
        const { Category } = await import('../../masters/models/category.model.js');
        const catRegex = createSafeSearchRegex(filters.category, 'i', 100, 'Category filter');
        const catDocs = catRegex ? await Category.find({
          userId: userObjId,
          $or: [{ name: catRegex }, { slug: catRegex }],
          isDeleted: { $ne: true },
        }).select('_id').lean().exec() : [];
        const catIds = catDocs.map((c) => c._id);
        catFilter = { userId: userObjId, categoryId: { $in: catIds }, isDeleted: { $ne: true } };
      }
      const matchedProducts = await Product.find(catFilter).select('_id').lean().exec();
      const matchedProductIds = matchedProducts.map((p) => p._id);
      salesMatch['items.productId'] = { $in: matchedProductIds };

      const { PurchaseItem } = await import('../../purchases/models/purchaseItem.model.js');
      const matchedPurchaseItems = await PurchaseItem.find({
        userId: userObjId,
        productId: { $in: matchedProductIds },
        isDeleted: { $ne: true },
      }).select('purchaseId').lean().exec();
      const matchedPurchaseIds = matchedPurchaseItems.map((pi) => pi.purchaseId);
      purchaseMatch._id = { $in: matchedPurchaseIds };
    }

    if (filters.paymentMode && filters.paymentMode !== 'ALL') {
      salesMatch.paymentMode = filters.paymentMode;
    }

    if (filters.supplier && filters.supplier !== 'ALL') {
      if (mongoose.Types.ObjectId.isValid(filters.supplier)) {
        purchaseMatch.supplierId = new mongoose.Types.ObjectId(filters.supplier);
      } else {
        const supRegex = createSafeSearchRegex(filters.supplier, 'i', 100, 'Supplier filter');
        const matchingSuppliers = supRegex ? await Supplier.find({
          userId: userObjId,
          $or: [
            { name: supRegex },
            { companyName: supRegex },
          ],
        }).select('_id').lean().exec() : [];
        const supIds = matchingSuppliers.map((s) => s._id);
        purchaseMatch.supplierId = supIds.length > 0 ? { $in: supIds } : new mongoose.Types.ObjectId();
      }
    }

    // Build CustomerPayment match query
    const paymentMatch = {
      userId: userObjId,
      isDeleted: { $ne: true },
    };
    if (periodStartDate && periodEndDate) {
      paymentMatch.date = { $gte: periodStartDate, $lte: periodEndDate };
    }

    if (filters.paymentMode && filters.paymentMode !== 'ALL') {
      paymentMatch.paymentMode = filters.paymentMode;
    }

    if (filters.customer && filters.customer !== 'ALL' && mongoose.Types.ObjectId.isValid(filters.customer)) {
      paymentMatch.customer = new mongoose.Types.ObjectId(filters.customer);
    }

    // Credit notes (sales returns) reduce sales, GST and profit of the period they are issued in.
    const returnMatch = { userId: userObjId };
    if (periodStartDate && periodEndDate) returnMatch.date = { $gte: periodStartDate, $lte: periodEndDate };
    if (salesMatch.customerId) returnMatch.customerId = salesMatch.customerId;
    else if (salesMatch.customerName) returnMatch.customerName = salesMatch.customerName;
    if (salesMatch['items.productId']) returnMatch['items.productId'] = salesMatch['items.productId'];
    // Supplier returns of the period that gave GST back: they reduce the purchase GST (input tax)
    const purchaseReturnMatch = { userId: userObjId, taxAmount: { $gt: 0 } };
    if (periodStartDate && periodEndDate) purchaseReturnMatch.returnDate = { $gte: periodStartDate, $lte: periodEndDate };
    if (purchaseMatch.supplierId) purchaseReturnMatch.supplierId = purchaseMatch.supplierId;
    if (purchaseMatch._id) purchaseReturnMatch.purchaseId = purchaseMatch._id;
    const returnBase = [{ $match: returnMatch }];
    if (salesMatch.paymentMode) {
      returnBase.push(
        { $lookup: { from: 'salesinvoices', localField: 'invoiceId', foreignField: '_id', as: 'bill' } },
        keepSameTenant('bill', userObjId),
        { $match: { 'bill.0.paymentMode': salesMatch.paymentMode } }
      );
    }
    const returnPipeline = [...returnBase];
    returnPipeline.push({
      $facet: {
        totals: [
          {
            $group: {
              _id: null,
              count: { $sum: 1 },
              total: { $sum: '$totalAmount' },
              taxable: { $sum: '$taxableAmount' },
              tax: { $sum: '$taxAmount' },
            },
          },
        ],
        // Credit notes of the same periods as the sales cards, so those cards show sales net of returns
        todayReturns: [
          { $match: { date: { $gte: startOfToday, $lte: endOfToday } } },
          { $group: { _id: null, total: { $sum: '$totalAmount' } } },
        ],
        weeklyReturns: [
          { $match: { date: { $gte: startOfWeek } } },
          { $group: { _id: null, total: { $sum: '$totalAmount' } } },
        ],
        monthlyReturns: [
          { $match: { date: { $gte: startOfMonth } } },
          { $group: { _id: null, total: { $sum: '$totalAmount' } } },
        ],
        prevMonthlyReturns: [
          { $match: { date: { $gte: startOfPrevMonth, $lte: endOfPrevMonth } } },
          { $group: { _id: null, total: { $sum: '$totalAmount' } } },
        ],
        yearlyReturns: [
          { $match: { date: { $gte: startOfYear } } },
          { $group: { _id: null, total: { $sum: '$totalAmount' } } },
        ],
        // What the returned goods cost, so profit gives back only the margin
        cost: [
          { $unwind: '$items' },
          { $unwind: '$items.batchAllocations' },
          { $lookup: { from: 'productbatches', localField: 'items.batchAllocations.batchId', foreignField: '_id', as: 'batch' } },
          keepSameTenant('batch', userObjId),
          {
            $group: {
              _id: null,
              cost: { $sum: { $multiply: ['$items.batchAllocations.quantity', { $ifNull: [{ $first: '$batch.purchaseRate' }, 0] }] } },
            },
          },
        ],
      },
    });

    // Old bill lines may have no batch cost. Their cost falls back to the product's
    // first batch (opening stock first, then oldest), then to the product's default
    // purchase rate. These two small tables are built once, only for the products
    // that need them. A lookup per bill line took 97% of the report time.
    const fallbackProductIds = (await SalesInvoice.aggregate([
      { $match: salesMatch },
      { $unwind: '$items' },
      { $match: { 'items.batchAllocations': { $not: { $elemMatch: { purchaseRate: { $gt: 0 } } } } } },
      { $group: { _id: '$items.productId' } },
    ])).map((x) => x._id).filter(Boolean);
    const [fallbackProducts, fallbackBatches] = fallbackProductIds.length
      ? await Promise.all([
        ProductModel.find({ userId: userObjId, _id: { $in: fallbackProductIds } }).select('defaultPurchaseRate').lean().exec(),
        ProductBatch.aggregate([
          { $match: { userId: userObjId, productId: { $in: fallbackProductIds }, purchaseRate: { $gt: 0 } } },
          { $sort: { isOpeningStock: -1, createdAt: 1 } },
          { $group: { _id: '$productId', purchaseRate: { $first: '$purchaseRate' } } },
        ]),
      ])
      : [[], []];
    // Value for this line's product from a table, or nothing when the product is not in it.
    const pickForLineProduct = (ids, values) => ({
      $let: {
        vars: { i: { $indexOfArray: [{ $literal: ids }, '$items.productId'] } },
        in: { $cond: [{ $gte: ['$$i', 0] }, { $arrayElemAt: [{ $literal: values }, '$$i'] }, '$$REMOVE'] },
      },
    });

    const [
      salesHeaderFacetResult,
      salesItemFacetResult,
      purchaseFacetResult,
      productServiceResult,
      customerBalanceResult,
      supplierBalanceResult,
      validPaymentResult,
      openingStockBatchResult,
      openingStockLedgerResult,
      shopSettingsResult,
      salesReturnResult,
      purchaseReturnResult,
      gstHeads,
    ] = await Promise.all([
      // 1a. SalesInvoice Header-Level MongoDB Facet Aggregation Pipeline
      SalesInvoice.aggregate([
        { $match: salesMatch },
        {
          $facet: {
            todaySales: [
              { $match: { date: { $gte: startOfToday, $lte: endOfToday } } },
              { $group: { _id: null, total: { $sum: '$totalAmount' } } },
            ],
            weeklySales: [
              { $match: { date: { $gte: startOfWeek } } },
              { $group: { _id: null, total: { $sum: '$totalAmount' } } },
            ],
            monthlySales: [
              { $match: { date: { $gte: startOfMonth } } },
              { $group: { _id: null, total: { $sum: '$totalAmount' } } },
            ],
            prevMonthlySales: [
              { $match: { date: { $gte: startOfPrevMonth, $lte: endOfPrevMonth } } },
              { $group: { _id: null, total: { $sum: '$totalAmount' } } },
            ],
            yearlySales: [
              { $match: { date: { $gte: startOfYear } } },
              { $group: { _id: null, total: { $sum: '$totalAmount' } } },
            ],
            totalSales: [
              {
                $group: {
                  _id: null,
                  taxableSalesVal: { $sum: { $ifNull: ['$taxableAmount', { $ifNull: ['$subtotal', { $subtract: ['$totalAmount', '$taxAmount'] }] }] } },
                  taxableWithGstVal: {
                    $sum: {
                      $cond: [
                        { $gt: [{ $ifNull: ['$taxAmount', 0] }, 0] },
                        { $ifNull: ['$taxableAmount', { $ifNull: ['$subtotal', { $subtract: ['$totalAmount', '$taxAmount'] }] }] },
                        0,
                      ],
                    },
                  },
                  totalGstCollected: { $sum: { $ifNull: ['$taxAmount', 0] } },
                  grossSalesWithGstVal: {
                    $sum: {
                      $cond: [
                        { $gt: [{ $ifNull: ['$taxAmount', 0] }, 0] },
                        { $ifNull: ['$totalAmount', '$subtotal'] },
                        0,
                      ],
                    },
                  },
                  grandTotalVal: { $sum: '$totalAmount' },
                  totalSalesVal: { $sum: { $ifNull: ['$totalAmount', '$subtotal'] } },
                  totalPaid: { $sum: '$paidAmount' },
                  // Walk-in bills have no payment record; their money exists only on the bill
                  walkInPaid: { $sum: { $cond: [{ $ifNull: ['$customerId', false] }, 0, { $ifNull: ['$paidAmount', 0] }] } },
                  totalDue: { $sum: '$dueAmount' },
                  totalInvoices: { $sum: 1 },
                },
              },
            ],
            topCustomers: [
              {
                $group: {
                  _id: { $ifNull: ['$customerName', 'Walk-in Customer'] },
                  name: { $first: { $ifNull: ['$customerName', 'Walk-in Customer'] } },
                  revenue: { $sum: { $ifNull: ['$totalAmount', '$subtotal'] } },
                  paid: { $sum: '$paidAmount' },
                  dues: { $sum: '$dueAmount' },
                  billsCount: { $sum: 1 },
                },
              },
              { $sort: { revenue: -1 } },
              { $limit: 10 },
            ],
            recentSales: [
              { $sort: { date: -1, createdAt: -1 } },
              { $limit: 10 },
              {
                $project: {
                  id: '$_id',
                  docNo: { $ifNull: ['$invoiceNumber', 'INV-000'] },
                  date: { $dateToString: { format: '%Y-%m-%d', date: '$date', timezone: REPORT_TIMEZONE } },
                  party: { $ifNull: ['$customerName', 'Walk-in Customer'] },
                  amount: { $ifNull: ['$totalAmount', '$subtotal'] },
                  status: { $ifNull: ['$status', 'Paid'] },
                },
              },
            ],
            dailySalesTrend: [
              ...(periodStartDate && periodEndDate
                ? [{ $match: { date: { $gte: periodStartDate, $lte: periodEndDate } } }]
                : [{ $match: { date: { $gte: startOfMonth, $lte: endOfToday } } }]),
              {
                $group: {
                  _id: { $dateToString: { format: '%Y-%m-%d', date: '$date', timezone: REPORT_TIMEZONE } },
                  sales: { $sum: '$totalAmount' },
                  count: { $sum: 1 },
                },
              },
              { $sort: { _id: 1 } },
            ],
          },
        },
      ]),

      // 1b. SalesInvoice Item-Level Single-Unwind Aggregation Pipeline
      SalesInvoice.aggregate([
        { $match: salesMatch },
        { $unwind: { path: '$items', preserveNullAndEmptyArrays: false } },
        {
          $addFields: {
            productDoc: [{ defaultPurchaseRate: pickForLineProduct(fallbackProducts.map((p) => p._id), fallbackProducts.map((p) => p.defaultPurchaseRate ?? 0)) }],
            matchedBatchDoc: [{ purchaseRate: pickForLineProduct(fallbackBatches.map((b) => b._id), fallbackBatches.map((b) => b.purchaseRate)) }],
          },
        },
        {
          $addFields: {
            batchAllocTotalCost: {
              $reduce: {
                input: { $ifNull: ['$items.batchAllocations', []] },
                initialValue: 0,
                in: {
                  $add: [
                    '$$value',
                    {
                      $multiply: [
                        { $toDouble: { $ifNull: ['$$this.quantity', 0] } },
                        { $toDouble: { $ifNull: ['$$this.purchaseRate', 0] } },
                      ],
                    },
                  ],
                },
              },
            },
          },
        },
        {
          $addFields: {
            resolvedPurchaseCostRate: {
              $cond: [
                { $gt: ['$batchAllocTotalCost', 0] },
                {
                  $divide: [
                    '$batchAllocTotalCost',
                    { $cond: [{ $gt: [{ $toDouble: { $ifNull: ['$items.quantity', 1] } }, 0] }, { $toDouble: '$items.quantity' }, 1] },
                  ],
                },
                {
                  $cond: [
                    { $gt: [{ $toDouble: { $ifNull: ['$items.purchaseCostRate', 0] } }, 0] },
                    { $toDouble: '$items.purchaseCostRate' },
                    {
                      $cond: [
                        { $gt: [{ $toDouble: { $ifNull: [{ $arrayElemAt: ['$matchedBatchDoc.purchaseRate', 0] }, 0] } }, 0] },
                        { $toDouble: { $arrayElemAt: ['$matchedBatchDoc.purchaseRate', 0] } },
                        { $toDouble: { $ifNull: [{ $arrayElemAt: ['$productDoc.defaultPurchaseRate', 0] }, 0] } },
                      ],
                    },
                  ],
                },
              ],
            },
          },
        },
        {
          $addFields: {
            resolvedItemCost: {
              $cond: [
                { $gt: ['$batchAllocTotalCost', 0] },
                '$batchAllocTotalCost',
                {
                  $multiply: [
                    { $toDouble: { $ifNull: ['$items.quantity', 0] } },
                    '$resolvedPurchaseCostRate',
                  ],
                },
              ],
            },
            resolvedItemRevenue: {
              $cond: [
                { $gt: [{ $toDouble: { $ifNull: ['$items.taxableAmount', 0] } }, 0] },
                { $toDouble: '$items.taxableAmount' },
                {
                  $multiply: [
                    { $toDouble: { $ifNull: ['$items.quantity', 0] } },
                    { $toDouble: { $ifNull: ['$items.unitPrice', 0] } },
                  ],
                },
              ],
            },
          },
        },
        {
          $addFields: {
            resolvedLineProfit: {
              $subtract: ['$resolvedItemRevenue', '$resolvedItemCost'],
            },
          },
        },
        {
          $facet: {
            totalProfit: [
              {
                $group: {
                  _id: null,
                  totalGrossProfit: {
                    $sum: '$resolvedLineProfit',
                  },
                  totalCOGS: {
                    $sum: '$resolvedItemCost',
                  },
                },
              },
            ],
            topProducts: [
              {
                $group: {
                  _id: { $ifNull: ['$items.productId', '$items.productName'] },
                  name: { $first: { $ifNull: ['$items.productName', 'Product'] } },
                  quantitySold: { $sum: { $toDouble: { $ifNull: ['$items.quantity', 0] } } },
                  salesValue: {
                    $sum: '$resolvedItemRevenue',
                  },
                  profit: {
                    $sum: '$resolvedLineProfit',
                  },
                },
              },
              { $sort: { salesValue: -1, _id: 1 } },
              { $limit: 10 },
            ],
            monthlySalesTrend: [
              { $match: { date: { $gte: startOfYear, $lte: endOfToday } } },
              {
                $group: {
                  _id: { $month: { date: '$date', timezone: REPORT_TIMEZONE } },
                  sales: {
                    $sum: '$resolvedItemRevenue',
                  },
                  profit: {
                    $sum: '$resolvedLineProfit',
                  },
                },
              },
              { $sort: { _id: 1 } },
            ],
            yearlySalesTrend: [
              {
                $group: {
                  _id: { $year: { date: '$date', timezone: REPORT_TIMEZONE } },
                  sales: {
                    $sum: '$resolvedItemRevenue',
                  },
                  profit: {
                    $sum: '$resolvedLineProfit',
                  },
                },
              },
              { $sort: { _id: 1 } },
            ],
          },
        },
      ]),

      // 2. Purchase MongoDB Facet Aggregation Pipeline
      Purchase.aggregate([
        { $match: purchaseMatch },
        {
          $addFields: {
            resolvedDate: { $ifNull: ['$purchaseDate', '$createdAt'] },
          },
        },
        {
          $lookup: {
            from: 'suppliers',
            localField: 'supplierId',
            foreignField: '_id',
            as: 'supplierDoc',
          },
        },
        keepSameTenant('supplierDoc', userObjId),
        {
          $addFields: {
            resolvedSupplierName: {
              $ifNull: [
                { $arrayElemAt: ['$supplierDoc.companyName', 0] },
                { $ifNull: [{ $arrayElemAt: ['$supplierDoc.name', 0] }, 'Supplier'] },
              ],
            },
          },
        },
        {
          $facet: {
            todayPurchase: [
              { $match: { resolvedDate: { $gte: startOfToday, $lte: endOfToday } } },
              { $group: { _id: null, total: { $sum: '$totalInvoiceAmount' } } },
            ],
            weeklyPurchase: [
              { $match: { resolvedDate: { $gte: startOfWeek, $lte: endOfToday } } },
              { $group: { _id: null, total: { $sum: '$totalInvoiceAmount' } } },
            ],
            monthlyPurchase: [
              { $match: { resolvedDate: { $gte: startOfMonth, $lte: endOfToday } } },
              { $group: { _id: null, total: { $sum: '$totalInvoiceAmount' } } },
            ],
            prevMonthlyPurchase: [
              { $match: { resolvedDate: { $gte: startOfPrevMonth, $lte: endOfPrevMonth } } },
              { $group: { _id: null, total: { $sum: '$totalInvoiceAmount' } } },
            ],
            yearlyPurchase: [
              { $match: { resolvedDate: { $gte: startOfYear, $lte: endOfToday } } },
              { $group: { _id: null, total: { $sum: '$totalInvoiceAmount' } } },
            ],
            allTimePurchase: [
              {
                $group: {
                  _id: null,
                  totalPurchaseVal: { $sum: '$totalInvoiceAmount' },
                  totalPaid: { $sum: '$paidAmount' },
                  totalDue: { $sum: '$dueAmount' },
                  totalBills: { $sum: 1 },
                  taxablePurchaseVal: { $sum: { $subtract: ['$totalInvoiceAmount', { $ifNull: ['$taxAmount', 0] }] } },
                  taxableWithGstVal: {
                    $sum: {
                      $cond: [
                        { $gt: [{ $ifNull: ['$taxAmount', 0] }, 0] },
                        { $subtract: ['$totalInvoiceAmount', { $ifNull: ['$taxAmount', 0] }] },
                        0,
                      ],
                    },
                  },
                  totalGstPaid: { $sum: { $ifNull: ['$taxAmount', 0] } },
                  grossPurchaseWithGstVal: {
                    $sum: {
                      $cond: [
                        { $gt: [{ $ifNull: ['$taxAmount', 0] }, 0] },
                        '$totalInvoiceAmount',
                        0,
                      ],
                    },
                  },
                },
              },
            ],
            periodPurchase: [
              ...(periodStartDate && periodEndDate
                ? [{ $match: { resolvedDate: { $gte: periodStartDate, $lte: periodEndDate } } }]
                : []),
              {
                $group: {
                  _id: null,
                  totalPurchaseVal: { $sum: '$totalInvoiceAmount' },
                  totalPaid: { $sum: '$paidAmount' },
                  totalDue: { $sum: '$dueAmount' },
                  totalBills: { $sum: 1 },
                  taxablePurchaseVal: { $sum: { $subtract: ['$totalInvoiceAmount', { $ifNull: ['$taxAmount', 0] }] } },
                  taxableWithGstVal: {
                    $sum: {
                      $cond: [
                        { $gt: [{ $ifNull: ['$taxAmount', 0] }, 0] },
                        { $subtract: ['$totalInvoiceAmount', { $ifNull: ['$taxAmount', 0] }] },
                        0,
                      ],
                    },
                  },
                  totalGstPaid: { $sum: { $ifNull: ['$taxAmount', 0] } },
                  grossPurchaseWithGstVal: {
                    $sum: {
                      $cond: [
                        { $gt: [{ $ifNull: ['$taxAmount', 0] }, 0] },
                        '$totalInvoiceAmount',
                        0,
                      ],
                    },
                  },
                },
              },
            ],
            topSuppliers: [
              ...(periodStartDate && periodEndDate
                ? [{ $match: { resolvedDate: { $gte: periodStartDate, $lte: periodEndDate } } }]
                : []),
              {
                $group: {
                  _id: '$supplierId',
                  supplierName: { $first: '$resolvedSupplierName' },
                  totalPurchased: { $sum: '$totalInvoiceAmount' },
                  totalPaid: { $sum: '$paidAmount' },
                  balance: { $sum: '$dueAmount' },
                },
              },
              { $sort: { totalPurchased: -1 } },
              { $limit: 10 },
            ],
            recentPurchases: [
              { $sort: { resolvedDate: -1, createdAt: -1 } },
              { $limit: 10 },
              {
                $project: {
                  id: '$_id',
                  docNo: { $ifNull: ['$purchaseNumber', { $ifNull: ['$supplierInvoiceNumber', 'PUR-000'] }] },
                  date: { $dateToString: { format: '%Y-%m-%d', date: '$resolvedDate', timezone: REPORT_TIMEZONE } },
                  party: '$resolvedSupplierName',
                  amount: { $ifNull: ['$totalInvoiceAmount', 0] },
                  status: { $cond: [{ $gt: ['$dueAmount', 0] }, 'Due', 'Paid'] },
                },
              },
            ],
            monthlyPurchaseTrend: [
              { $match: { resolvedDate: { $gte: startOfYear, $lte: endOfToday } } },
              {
                $group: {
                  _id: { $month: { date: '$resolvedDate', timezone: REPORT_TIMEZONE } },
                  purchase: { $sum: '$totalInvoiceAmount' },
                  paid: { $sum: '$paidAmount' },
                },
              },
              { $sort: { _id: 1 } },
            ],
            dailyPurchaseTrend: [
              ...(periodStartDate && periodEndDate
                ? [{ $match: { resolvedDate: { $gte: periodStartDate, $lte: periodEndDate } } }]
                : [{ $match: { resolvedDate: { $gte: startOfMonth, $lte: endOfToday } } }]),
              {
                $group: {
                  _id: { $dateToString: { format: '%Y-%m-%d', date: '$resolvedDate', timezone: REPORT_TIMEZONE } },
                  purchase: { $sum: '$totalInvoiceAmount' },
                  count: { $sum: 1 },
                },
              },
              { $sort: { _id: 1 } },
            ],
          },
        },
      ]),

      // 3. Lean Product Inventory Snapshot (skips unnecessary populate/count/GST formatting overhead)
      productService.getProductsInventorySnapshot(userId),

      // 4. Customer MongoDB Aggregation Pipeline
      Customer.aggregate([
        { $match: { userId: userObjId, isActive: true } },
        {
          $group: {
            _id: null,
            totalOutstanding: { $sum: '$outstandingBalance' },
            totalAdvance: { $sum: '$advanceBalance' },
          },
        },
      ]),

      // 5. Supplier MongoDB Aggregation Pipeline
      Supplier.aggregate([
        { $match: { userId: userObjId, isActive: true } },
        {
          $group: {
            _id: null,
            totalOutstanding: { $sum: '$outstandingBalance' },
          },
        },
      ]),

      // 6. Valid CustomerPayment Aggregation Pipeline (Excludes orphaned/cancelled payments)
      CustomerPayment.aggregate([
        { $match: paymentMatch },
        {
          $lookup: {
            from: 'salesinvoices',
            localField: 'invoiceId',
            foreignField: '_id',
            as: 'linkedInvoice',
          },
        },
        keepSameTenant('linkedInvoice', userObjId),
        {
          $match: {
            $or: [
              { invoiceId: { $exists: false } },
              { invoiceId: null },
              {
                'linkedInvoice.0': { $exists: true },
                'linkedInvoice.0.status': { $ne: 'Cancelled' },
              },
            ],
          },
        },
        {
          $group: {
            _id: null,
            cashCollection: {
              $sum: {
                $cond: [{ $eq: ['$paymentMode', 'Cash'] }, '$amount', 0],
              },
            },
            totalCollection: { $sum: '$amount' },
          },
        },
      ]),

      // 7. Business-Level Opening Stock Valuation from ProductBatch
      ProductBatch.aggregate([
        {
          $match: {
            userId: userObjId,
            isOpeningStock: true,
            isDeleted: { $ne: true },
          },
        },
        {
          $group: {
            _id: null,
            totalOpeningStockValue: {
              $sum: {
                $multiply: [
                  { $toDouble: { $ifNull: ['$initialQuantity', '$currentStock'] } },
                  { $toDouble: { $ifNull: ['$purchaseRate', 0] } },
                ],
              },
            },
            totalOpeningStockQty: {
              $sum: { $toDouble: { $ifNull: ['$initialQuantity', '$currentStock'] } },
            },
          },
        },
      ]),

      // 8. Business-Level Opening Stock Valuation from StockLedger (Fallback audit)
      StockLedger.aggregate([
        {
          $match: {
            userId: userObjId,
            transactionType: 'OPENING_STOCK',
            isDeleted: { $ne: true },
          },
        },
        {
          $group: {
            _id: null,
            totalOpeningStockValue: {
              $sum: {
                $multiply: [
                  { $toDouble: { $ifNull: ['$quantity', 0] } },
                  { $toDouble: { $ifNull: ['$purchaseRate', 0] } },
                ],
              },
            },
          },
        },
      ]),

      // 9. Shop Settings for Tax Model & State Resolution
      ShopSettings.findOne({ userId: userObjId }).select('gstType isGstEnabled gstNumber state').lean().exec(),

      // 10. Credit notes of the period
      SalesReturn.aggregate(returnPipeline),

      // 11. Supplier returns of the period that carried GST
      PurchaseReturn.aggregate([
        { $match: purchaseReturnMatch },
        { $group: { _id: null, value: { $sum: '$returnValue' }, tax: { $sum: '$taxAmount' } } },
      ]),

      // 12. GST heads as stored on each document (never re-split with today's shop setting)
      aggregateGst({
        userObjId,
        salesMatch,
        creditNoteStages: returnBase,
        purchaseMatch,
        purchaseRange: periodStartDate && periodEndDate ? { from: periodStartDate, to: periodEndDate } : null,
        supplierReturnMatch: purchaseReturnMatch,
      }),
    ]);

    const returnTotals = salesReturnResult?.[0]?.totals?.[0] || {};
    const toMoney = (v) => Math.round(Number(v || 0) * 100) / 100;
    const salesReturns = {
      count: returnTotals.count || 0,
      totalAmount: toMoney(returnTotals.total),
      taxableAmount: toMoney(returnTotals.taxable),
      taxAmount: toMoney(returnTotals.tax),
      costOfGoods: toMoney(salesReturnResult?.[0]?.cost?.[0]?.cost),
    };

    const salesDataObj = { ...(salesHeaderFacetResult[0] || {}), ...(salesItemFacetResult[0] || {}) };
    const purchaseDataObj = purchaseFacetResult[0] || {};
    const allProductsList = productServiceResult?.products || [];
    const gstType = shopSettingsResult?.gstType || 'CGST_SGST';

    const totalInvoicesCount = salesDataObj.totalSales?.[0]?.totalInvoices || 0;

    // Every sales card is net of the credit notes issued in its own period, like Total Sales
    const periodReturns = (key) => Number(salesReturnResult?.[0]?.[key]?.[0]?.total || 0);
    const todaySales = Math.round((totalInvoicesCount > 0 ? (salesDataObj.todaySales?.[0]?.total || 0) : 0) - periodReturns('todayReturns'));
    const weeklySales = Math.round((totalInvoicesCount > 0 ? (salesDataObj.weeklySales?.[0]?.total || 0) : 0) - periodReturns('weeklyReturns'));
    const monthlySales = Math.round((totalInvoicesCount > 0 ? (salesDataObj.monthlySales?.[0]?.total || 0) : 0) - periodReturns('monthlyReturns'));
    const prevMonthlySales = Math.round((salesDataObj.prevMonthlySales?.[0]?.total || 0) - periodReturns('prevMonthlyReturns'));
    const yearlySales = Math.round((totalInvoicesCount > 0 ? (salesDataObj.yearlySales?.[0]?.total || 0) : 0) - periodReturns('yearlyReturns'));
    const grossSalesBeforeReturns = Math.round(totalInvoicesCount > 0 ? (salesDataObj.totalSales?.[0]?.totalSalesVal || 0) : 0);
    const totalSalesVal = Math.round(grossSalesBeforeReturns - salesReturns.totalAmount);

    const todayPurchase = Math.round(purchaseDataObj.todayPurchase?.[0]?.total || 0);
    const weeklyPurchase = Math.round(purchaseDataObj.weeklyPurchase?.[0]?.total || 0);
    const monthlyPurchase = Math.round(purchaseDataObj.monthlyPurchase?.[0]?.total || 0);
    const prevMonthlyPurchase = Math.round(purchaseDataObj.prevMonthlyPurchase?.[0]?.total || 0);
    const yearlyPurchase = Math.round(purchaseDataObj.yearlyPurchase?.[0]?.total || 0);
    const allTimePurchaseVal = Math.round(purchaseDataObj.allTimePurchase?.[0]?.totalPurchaseVal || 0);

    const isPeriodFiltered = Boolean(periodStartDate && periodEndDate);
    const totalPurchaseVal = isPeriodFiltered
      ? Math.round(purchaseDataObj.periodPurchase?.[0]?.totalPurchaseVal || 0)
      : allTimePurchaseVal;
    // Money paid to suppliers: what was paid on the bills (with the bill, or later against it) plus
    // payments made without naming a bill, dated in the period. Automatic PAY-PUR- rows repeat the money
    // paid with a bill, so they are left out. A category filter cannot apply to unlinked payments.
    let generalSupplierPaid = 0;
    if (!purchaseMatch._id) {
      const generalPayMatch = {
        userId: userObjId,
        transactionType: 'PAYMENT',
        isDeleted: { $ne: true },
        purchaseId: null,
        referenceNumber: { $not: /^PAY-PUR-/ },
      };
      if (purchaseMatch.supplierId) generalPayMatch.supplierId = purchaseMatch.supplierId;
      if (isPeriodFiltered) generalPayMatch.date = { $gte: periodStartDate, $lte: periodEndDate };
      const [generalPaid] = await SupplierLedger.aggregate([
        { $match: generalPayMatch },
        { $group: { _id: null, total: { $sum: { $ifNull: ['$paidAmount', 0] } } } },
      ]);
      generalSupplierPaid = Number(generalPaid?.total || 0);
    }
    const totalPurchasePaid = Math.round((isPeriodFiltered
      ? (purchaseDataObj.periodPurchase?.[0]?.totalPaid || 0)
      : (purchaseDataObj.allTimePurchase?.[0]?.totalPaid || 0)) + generalSupplierPaid);

    // Authoritative Current Stock Valuation exactly matching Inventory Page
    const currentStockVal = Math.round(
      allProductsList.reduce((sum, p) => sum + Number(p.stockValue ?? p.totalStockValue ?? 0), 0)
    );
    const totalProductsCount = allProductsList.length;
    const lowStockCount = allProductsList.filter((p) => {
      const stock = Number(p.totalStock ?? p.currentStock ?? 0);
      const minAlert = Number(p.minimumStockAlert ?? p.lowStockAlert ?? 10);
      return stock > 0 && stock <= minAlert;
    }).length;
    const outOfStockCount = allProductsList.filter((p) => Number(p.totalStock ?? p.currentStock ?? 0) <= 0).length;
    const mostPurchasedProducts = allProductsList
      .map((p) => ({
        name: p.name,
        stock: Number(p.totalStock || 0),
        value: Number(p.stockValue ?? p.totalStockValue ?? 0),
      }))
      .sort((a, b) => b.value - a.value)
      .slice(0, 10);

    const totalAdvanceCollections = Math.round(customerBalanceResult[0]?.totalAdvance || 0);
    const finalSupplierOutstanding = Math.round(supplierBalanceResult[0]?.totalOutstanding || 0);

    // Fetch individual customer balances and unpaid invoices to accurately compute Opening Balance Dues vs Current Invoice Dues
    const [activeCustomers, activeInvoices] = await Promise.all([
      Customer.find({ userId: userObjId, isActive: { $ne: false } })
        .select('_id name mobile customerType openingBalance openingBalanceType outstandingBalance advanceBalance')
        .lean()
        .exec(),
      SalesInvoice.find({
        userId: userObjId,
        status: { $ne: 'Cancelled' },
        isDeleted: { $ne: true },
        dueAmount: { $gt: 0 },
      })
        .select('_id invoiceNumber customerId customerName customerMobile dueAmount')
        .lean()
        .exec(),
    ]);

    let totalCustomerDues = 0;
    const customerReceivablesList = [];

    const addedMobiles = new Set();
    const addedIds = new Set();

    activeCustomers
      .filter((c) => c.customerType === 'ADDED' || !c.customerType)
      .forEach((c) => {
        const cIdStr = c._id.toString();
        addedIds.add(cIdStr);
        if (c.mobile) addedMobiles.add(c.mobile.trim());

        const totalDue = Math.round(Number(c.outstandingBalance) || 0);
        totalCustomerDues += totalDue;

        if (totalDue > 0) {
          customerReceivablesList.push({
            id: cIdStr,
            name: c.name || 'Unnamed Customer',
            mobile: c.mobile || '-',
            dues: totalDue,
            totalDue,
            customerType: 'ADDED',
          });
        }
      });

    // Process General Customers with unpaid invoice balances
    const generalDueInvoices = activeInvoices.filter(
      (i) =>
        (!i.customerId || !addedIds.has(i.customerId.toString())) &&
        (!i.customerMobile || !addedMobiles.has(i.customerMobile.trim())) &&
        (Number(i.dueAmount) || 0) > 0
    );

    const generalCustomerMap = {};
    generalDueInvoices.forEach((inv) => {
      const name = (inv.customerName || 'General Customer').trim();
      const mobile = (inv.customerMobile || '-').trim();
      const key = `${name.toLowerCase()}_${mobile}`;

      if (!generalCustomerMap[key]) {
        generalCustomerMap[key] = {
          id: inv._id.toString(),
          name,
          mobile,
          dues: 0,
          totalDue: 0,
          customerType: 'GENERAL',
        };
      }

      const invDue = Math.round(Number(inv.dueAmount) || 0);
      generalCustomerMap[key].dues += invDue;
      generalCustomerMap[key].totalDue += invDue;
    });

    Object.values(generalCustomerMap).forEach((g) => {
      totalCustomerDues += g.totalDue;
      customerReceivablesList.push(g);
    });

    customerReceivablesList.sort((a, b) => b.totalDue - a.totalDue);

    // Total Collections is calculated dynamically from valid CustomerPayment records or valid bill payments
    const validPaymentsCollection = Math.round(validPaymentResult[0]?.totalCollection || 0);
    // Money received = payment records (customer accounts, including money paid at
    // billing) + money paid on walk-in bills. Taking the larger of the two, as before,
    // dropped one of them.
    const walkInPaid = totalInvoicesCount > 0 ? Number(salesDataObj.totalSales?.[0]?.walkInPaid || 0) : 0;
    const totalCollection = Math.round(validPaymentsCollection + walkInPaid);

    // Accurate COGS and Gross Profit calculation using FIFO layers
    const billCOGS = Number(salesDataObj.totalProfit?.[0]?.totalCOGS || 0);
    const billGrossProfit = Number(salesDataObj.totalProfit?.[0]?.totalGrossProfit ?? (grossSalesBeforeReturns - billCOGS));
    const totalGrossProfit = totalInvoicesCount > 0
      ? Math.round(billGrossProfit - (salesReturns.taxableAmount - salesReturns.costOfGoods))
      : 0;

    // Total Business Opening Stock Value derived from authoritative product batches or batch aggregates
    let openingStockValFromProducts = 0;
    allProductsList.forEach((p) => {
      (p.batches || []).forEach((b) => {
        if (b.isOpeningStock) {
          const qty = Number(b.initialQuantity ?? b.quantityPurchased ?? b.currentStock ?? 0);
          const rate = Number(b.purchaseRate ?? p.defaultPurchaseRate ?? 0);
          openingStockValFromProducts += qty * rate;
        }
      });
    });

    const batchOpeningVal = Math.round(openingStockBatchResult?.[0]?.totalOpeningStockValue || 0);
    const ledgerOpeningVal = Math.round(openingStockLedgerResult?.[0]?.totalOpeningStockValue || 0);
    const totalOpeningStockVal = openingStockValFromProducts > 0
      ? Math.round(openingStockValFromProducts)
      : (batchOpeningVal > 0 ? batchOpeningVal : ledgerOpeningVal);

    // Safe Sales Growth % calculation
    let salesGrowthPct = 0;
    if (prevMonthlySales > 0) {
      salesGrowthPct = Number((((monthlySales - prevMonthlySales) / prevMonthlySales) * 100).toFixed(1));
    } else if (monthlySales > 0) {
      salesGrowthPct = 100;
    }

    // Safe Purchase Growth % calculation
    let purchaseGrowthPct = 0;
    if (prevMonthlyPurchase > 0) {
      purchaseGrowthPct = Number((((monthlyPurchase - prevMonthlyPurchase) / prevMonthlyPurchase) * 100).toFixed(1));
    } else if (monthlyPurchase > 0) {
      purchaseGrowthPct = 100;
    }

    const avgBillValue = totalInvoicesCount > 0 ? Math.round(totalSalesVal / totalInvoicesCount) : 0;
    const profitPctVal = totalSalesVal > 0 ? Number(((totalGrossProfit / totalSalesVal) * 100).toFixed(1)) : 0;

    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const monthlySalesMap = {};
    const monthlyProfitMap = {};
    (salesDataObj.monthlySalesTrend || []).forEach((m) => {
      monthlySalesMap[m._id] = m.sales || 0;
      monthlyProfitMap[m._id] = m.profit || 0;
    });
    const monthlyPurchaseMap = {};
    (purchaseDataObj.monthlyPurchaseTrend || []).forEach((m) => {
      monthlyPurchaseMap[m._id] = m.purchase || 0;
    });

    const monthlySalesTrend = [];
    for (let m = 1; m <= 12; m++) {
      const sVal = monthlySalesMap[m] || 0;
      const pVal = monthlyPurchaseMap[m] || 0;
      const profVal = monthlyProfitMap[m] || 0;
      monthlySalesTrend.push({
        month: monthNames[m - 1],
        sales: sVal,
        purchase: pVal,
        profit: profVal,
        cashFlow: sVal - pVal,
      });
    }

    const dailySalesTrend = (salesDataObj.dailySalesTrend || []).map((d) => ({
      date: d._id,
      sales: d.sales || 0,
      count: d.count || 0,
    }));

    const yearlySalesTrend = (salesDataObj.yearlySalesTrend || []).map((y) => ({
      year: `${y._id}`,
      sales: y.sales || 0,
      purchase: 0,
      profit: y.profit || 0,
    }));

    // Dynamic Business Health Engine (0-100 Score with 5 Deterministic Pillars)
    const isSupplierDuesExceedStock = finalSupplierOutstanding > currentStockVal;

    // Pillar 1: Profit Margin (0-20 pts)
    let pillarProfit = 15;
    if (totalSalesVal > 0) {
      if (profitPctVal >= 20) pillarProfit = 20;
      else if (profitPctVal >= 15) pillarProfit = 16;
      else if (profitPctVal >= 10) pillarProfit = 12;
      else if (profitPctVal >= 5) pillarProfit = 8;
      else if (profitPctVal > 0) pillarProfit = 4;
      else pillarProfit = 0;
    }

    // Pillar 2: Sales Activity & Growth (0-20 pts)
    let pillarSales = 15;
    if (salesGrowthPct >= 15) pillarSales = 20;
    else if (salesGrowthPct >= 0) pillarSales = 16;
    else if (salesGrowthPct >= -10) pillarSales = 12;
    else if (salesGrowthPct >= -25) pillarSales = 8;
    else pillarSales = 4;

    // Pillar 3: Supplier Coverage / Working Capital (0-20 pts)
    let pillarSupplier = 20;
    if (finalSupplierOutstanding > 0) {
      if (currentStockVal >= finalSupplierOutstanding * 2) pillarSupplier = 20;
      else if (currentStockVal >= finalSupplierOutstanding) pillarSupplier = 15;
      else if (currentStockVal >= finalSupplierOutstanding * 0.5) pillarSupplier = 10;
      else pillarSupplier = 4;
    }

    // Pillar 4: Customer Receivables Exposure (0-20 pts)
    let pillarReceivables = 20;
    if (totalCustomerDues > 0) {
      if (totalSalesVal > 0) {
        const dueRatio = totalCustomerDues / totalSalesVal;
        if (dueRatio <= 0.2) pillarReceivables = 20;
        else if (dueRatio <= 0.4) pillarReceivables = 16;
        else if (dueRatio <= 0.7) pillarReceivables = 12;
        else if (dueRatio <= 1.0) pillarReceivables = 8;
        else pillarReceivables = 4;
      } else {
        pillarReceivables = 12;
      }
    }

    // Pillar 5: Inventory & Out-of-Stock Health (0-20 pts)
    let pillarInventory = 20;
    if (totalProductsCount > 0) {
      if (outOfStockCount === 0 && lowStockCount === 0) pillarInventory = 20;
      else if (outOfStockCount === 0 && lowStockCount <= 2) pillarInventory = 16;
      else {
        const penalty = outOfStockCount * 4 + lowStockCount * 1;
        pillarInventory = Math.max(5, 20 - penalty);
      }
    }

    const businessHealthScore = Math.min(100, Math.max(0, pillarProfit + pillarSales + pillarSupplier + pillarReceivables + pillarInventory));

    let businessHealthStatus = 'Good';
    if (businessHealthScore >= 90) businessHealthStatus = 'Excellent';
    else if (businessHealthScore >= 75) businessHealthStatus = 'Good';
    else if (businessHealthScore >= 50) businessHealthStatus = 'Fair';
    else if (businessHealthScore >= 25) businessHealthStatus = 'Needs Attention';
    else businessHealthStatus = 'Critical';

    const businessInsights = [
      {
        id: 1,
        type: isSupplierDuesExceedStock ? 'WARNING' : 'HEALTHY',
        title: isSupplierDuesExceedStock ? 'Supplier Dues Exceed Inventory Value' : 'Inventory Comfortably Covers Supplier Dues',
        description: isSupplierDuesExceedStock
          ? `Supplier outstanding (₹${finalSupplierOutstanding.toLocaleString('en-IN')}) is higher than current inventory value (₹${currentStockVal.toLocaleString('en-IN')}).`
          : `Current physical stock value (₹${currentStockVal.toLocaleString('en-IN')}) fully covers supplier dues (₹${finalSupplierOutstanding.toLocaleString('en-IN')}).`,
      },
      {
        id: 2,
        type: salesGrowthPct >= 0 ? 'SUCCESS' : 'WARNING',
        title: salesGrowthPct >= 0 ? `Sales Grew by ${salesGrowthPct}% This Month` : `Sales Declined by ${Math.abs(salesGrowthPct)}%`,
        description: `Monthly sales reached ₹${monthlySales.toLocaleString('en-IN')} compared to ₹${prevMonthlySales.toLocaleString('en-IN')} in the previous period.`,
      },
      {
        id: 3,
        type: profitPctVal >= 15 ? 'SUCCESS' : profitPctVal > 0 ? 'INFO' : 'WARNING',
        title: `Profit Margin Holds at ${profitPctVal}%`,
        description: `Gross profit of ₹${totalGrossProfit.toLocaleString('en-IN')} generated on ₹${totalSalesVal.toLocaleString('en-IN')} total sales.`,
      },
      {
        id: 4,
        type: outOfStockCount > 0 ? 'WARNING' : lowStockCount > 0 ? 'INFO' : 'SUCCESS',
        title: outOfStockCount > 0 ? `${outOfStockCount} Products Out of Stock` : lowStockCount > 0 ? `${lowStockCount} Products Near Low Stock Threshold` : 'Inventory Reorder Level Healthy',
        description: `${lowStockCount} items require reorder replenishment while ${outOfStockCount} items are completely out of stock.`,
      },
    ];

    const billSalesTax = Number(salesDataObj.totalSales?.[0]?.totalGstCollected || 0);
    const totalSalesTax = Math.round((billSalesTax - salesReturns.taxAmount) * 100) / 100;
    const billTaxableVal = billSalesTax > 0
      ? Number(salesDataObj.totalSales?.[0]?.taxableWithGstVal || salesDataObj.totalSales?.[0]?.taxableSalesVal || 0)
      : Number(salesDataObj.totalSales?.[0]?.taxableSalesVal || 0);
    const salesTaxableVal = Math.round((billTaxableVal - salesReturns.taxableAmount) * 100) / 100;
    const salesGrossVal = billSalesTax > 0
      ? Math.round((Number(salesDataObj.totalSales?.[0]?.grossSalesWithGstVal || (billTaxableVal + billSalesTax)) - salesReturns.totalAmount) * 100) / 100
      : totalSalesVal;

    // GST given back on supplier returns is deducted, as credit notes are for sales
    const purchaseReturnTax = toMoney(purchaseReturnResult?.[0]?.tax);
    const purchaseReturnNet = toMoney(Number(purchaseReturnResult?.[0]?.value || 0) - Number(purchaseReturnResult?.[0]?.tax || 0));
    const billPurchaseTax = isPeriodFiltered
      ? Math.round(Number(purchaseDataObj.periodPurchase?.[0]?.totalGstPaid || 0) * 100) / 100
      : Math.round(Number(purchaseDataObj.allTimePurchase?.[0]?.totalGstPaid || 0) * 100) / 100;
    const totalPurchaseTax = Math.max(0, Math.round((billPurchaseTax - purchaseReturnTax) * 100) / 100);
    const billPurchaseTaxableVal = isPeriodFiltered
      ? (billPurchaseTax > 0
          ? Math.round(Number(purchaseDataObj.periodPurchase?.[0]?.taxableWithGstVal || purchaseDataObj.periodPurchase?.[0]?.taxablePurchaseVal || 0) * 100) / 100
          : Math.round(Number(purchaseDataObj.periodPurchase?.[0]?.taxablePurchaseVal || 0) * 100) / 100)
      : (billPurchaseTax > 0
          ? Math.round(Number(purchaseDataObj.allTimePurchase?.[0]?.taxableWithGstVal || purchaseDataObj.allTimePurchase?.[0]?.taxablePurchaseVal || 0) * 100) / 100
          : Math.round(Number(purchaseDataObj.allTimePurchase?.[0]?.taxablePurchaseVal || 0) * 100) / 100);
    // Returns that gave GST back also reduce the taxable and gross purchases that carried GST
    const purchaseTaxableVal = billPurchaseTax > 0
      ? Math.max(0, Math.round((billPurchaseTaxableVal - purchaseReturnNet) * 100) / 100)
      : billPurchaseTaxableVal;
    const billPurchaseGrossWithGst = Number((isPeriodFiltered ? purchaseDataObj.periodPurchase : purchaseDataObj.allTimePurchase)?.[0]?.grossPurchaseWithGstVal || 0);
    const purchaseGrossVal = billPurchaseTax > 0
      ? Math.max(0, Math.round(((billPurchaseGrossWithGst || (billPurchaseTaxableVal + billPurchaseTax)) - purchaseReturnNet - purchaseReturnTax) * 100) / 100)
      : (isPeriodFiltered ? totalPurchaseVal : allTimePurchaseVal);

    // Tax heads exactly as stored on each invoice, credit note, purchase and supplier return.
    // The shop's current GST type is NOT used to split them (a shop may have changed it, and
    // purchases from another state are IGST even when the shop sells locally).
    const headsNet = (docs, returns) => ({
      cgst: fromPaise(docs.cgst - returns.cgst),
      sgst: fromPaise(docs.sgst - returns.sgst),
      igst: fromPaise(docs.igst - returns.igst),
    });
    const salesHeads = headsNet(gstHeads.sales.totals, gstHeads.creditNotes.totals);
    const purchaseHeadsRaw = headsNet(gstHeads.purchases.totals, gstHeads.supplierReturns.totals);
    const salesCgst = salesHeads.cgst;
    const salesSgst = salesHeads.sgst;
    const salesIgst = salesHeads.igst;
    const purchaseCgst = Math.max(0, purchaseHeadsRaw.cgst);
    const purchaseSgst = Math.max(0, purchaseHeadsRaw.sgst);
    const purchaseIgst = Math.max(0, purchaseHeadsRaw.igst);

    const hasSalesTax = totalSalesTax > 0;
    const hasPurchaseTax = totalPurchaseTax > 0;
    const hasTaxData = hasSalesTax || hasPurchaseTax;

    // Which head columns the printed/exported report needs
    const hasIgstHead = salesIgst > 0 || purchaseIgst > 0;
    const hasLocalHeads = salesCgst + salesSgst + purchaseCgst + purchaseSgst > 0;
    const isIgst = hasTaxData ? hasIgstHead && !hasLocalHeads : gstType === 'IGST';
    const hasMixedHeads = hasIgstHead && hasLocalHeads;

    const netTaxLiability = hasSalesTax && !hasPurchaseTax
      ? totalSalesTax
      : (hasSalesTax && hasPurchaseTax ? Math.max(0, Math.round((totalSalesTax - totalPurchaseTax) * 100) / 100) : 0);
    const itcSurplus = hasPurchaseTax && !hasSalesTax
      ? totalPurchaseTax
      : (hasSalesTax && hasPurchaseTax ? Math.max(0, Math.round((totalPurchaseTax - totalSalesTax) * 100) / 100) : 0);

    // Rate-wise sales GST, net of the credit notes of the same period and rate
    const salesRatesBreakdown = netRateRows(gstHeads.sales.rates, gstHeads.creditNotes.rates)
      .filter((r) => r.net.totalTax !== 0 || r.returns.totalTax !== 0 || Number(r.rate || 0) > 0)
      .map((r) => ({
        rate: r.rate === null ? null : Number(r.rate),
        taxableAmount: r.net.taxableAmount,
        cgst: r.net.cgst,
        sgst: r.net.sgst,
        igst: r.net.igst,
        totalTax: r.net.totalTax,
        grossAmount: r.net.grossAmount,
        creditNoteTax: r.returns.totalTax,
        itemsCount: r.lines,
      }));

    const gstSummary = {
      hasTaxData,
      hasSalesTax,
      hasPurchaseTax,
      gstType,
      isIgst,
      hasMixedHeads,
      sales: {
        taxableAmount: salesTaxableVal,
        cgst: salesCgst,
        sgst: salesSgst,
        igst: salesIgst,
        totalTax: totalSalesTax,
        grossAmount: salesGrossVal,
        ratesBreakdown: salesRatesBreakdown,
        creditNotes: salesReturns,
      },
      purchases: {
        taxableAmount: purchaseTaxableVal,
        cgst: purchaseCgst,
        sgst: purchaseSgst,
        igst: purchaseIgst,
        totalTax: totalPurchaseTax,
        grossAmount: purchaseGrossVal,
        // Supplier returns that gave GST back (already deducted above)
        supplierReturns: { taxableAmount: purchaseReturnNet, taxAmount: purchaseReturnTax },
      },
      netTaxLiability,
      itcSurplus,
    };

    return {
      gstSummary,
      sales: {
        todaySales,
        weeklySales,
        monthlySales,
        yearlySales,
        totalSales: totalSalesVal,
        grossSalesBeforeReturns,
        salesReturns,
        totalCollection,
        outstandingCollection: totalCustomerDues,
        salesGrowth: salesGrowthPct,
        avgBillValue,
        gstSummary,
        charts: {
          dailySalesTrend,
          monthlySalesTrend,
          yearlySalesTrend,
        },
        tables: {
          topCustomers: totalInvoicesCount > 0 ? (salesDataObj.topCustomers || []) : [],
          topSellingProducts: totalInvoicesCount > 0 ? (salesDataObj.topProducts || []) : [],
          recentSales: totalInvoicesCount > 0 ? (salesDataObj.recentSales || []) : [],
          outstandingCustomers: (customerReceivablesList || []).map((c) => ({
            id: c.id,
            name: c.name,
            mobile: c.mobile,
            dues: c.totalDue,
            customerType: c.customerType,
          })),
        },
      },
      purchases: {
        todayPurchase,
        weeklyPurchase,
        monthlyPurchase,
        yearlyPurchase,
        totalPurchase: totalPurchaseVal,
        amountPaid: totalPurchasePaid,
        outstandingPayables: finalSupplierOutstanding,
        purchaseGrowth: purchaseGrowthPct,
        gstSummary,
        charts: {
          purchaseTrend: (purchaseDataObj.dailyPurchaseTrend || []).map((d) => ({
            date: d._id,
            purchase: d.purchase || 0,
            count: d.count || 0,
          })),
          monthlyPurchase: monthlySalesTrend,
          supplierPurchaseTrend: (purchaseDataObj.topSuppliers || []).map((s) => ({ name: s.supplierName, amount: s.totalPurchased })),
        },
        tables: {
          topSuppliers: purchaseDataObj.topSuppliers || [],
          recentPurchases: purchaseDataObj.recentPurchases || [],
          outstandingSuppliers: (purchaseDataObj.topSuppliers || []).filter((s) => s.balance > 0),
          mostPurchasedProducts: mostPurchasedProducts || [],
        },
      },
      overallBusiness: {
        totalSales: totalSalesVal,
        totalPurchase: totalPurchaseVal,
        openingStockValue: totalOpeningStockVal,
        grossProfit: totalGrossProfit,
        profitPct: profitPctVal,
        inventoryValue: currentStockVal,
        currentStockValue: currentStockVal,
        cashCollection: totalCollection,
        customerOutstanding: totalCustomerDues,
        customerDues: totalCustomerDues,
        customerReceivables: totalCustomerDues,
        totalCustomerDues,
        customerReceivablesList,
        supplierOutstanding: finalSupplierOutstanding,
        supplierDues: finalSupplierOutstanding,
        advanceCollections: totalAdvanceCollections,
        gstSummary,
        businessHealth: {
          status: businessHealthStatus,
          score: businessHealthScore,
          supplierDuesExceedStock: isSupplierDuesExceedStock,
        },
        insights: businessInsights,
        charts: {
          salesVsPurchase: monthlySalesTrend,
          profitTrend: monthlySalesTrend.map((m) => ({ month: m.month, profit: m.profit })),
          inventoryTrend: monthlySalesTrend.map((m) => ({ month: m.month, value: Math.round(currentStockVal) })),
          cashFlow: monthlySalesTrend.map((m) => ({ month: m.month, cashFlow: m.cashFlow })),
          businessGrowth: yearlySalesTrend,
        },
        tables: {
          topProfitableProducts: totalInvoicesCount > 0 ? (salesDataObj.topProducts || []) : [],
          fastMovingProducts: totalInvoicesCount > 0 ? (salesDataObj.topProducts || []) : [],
          slowMovingProducts: [],
          deadStock: [],
        },
      },
    };
  },
};
