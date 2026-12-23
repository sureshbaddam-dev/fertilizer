import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';
import { startServer } from './helpers/http.mjs';

const { reportsService } = await import('../src/modules/reports/services/reports.service.js');
const { salesReturnService } = await import('../src/modules/sales/services/salesReturn.service.js');
const { customerService } = await import('../src/modules/customers/services/customer.service.js');
const { SalesInvoice } = await import('../src/modules/sales/models/salesInvoice.model.js');
const { CustomerPayment } = await import('../src/modules/customers/models/customerPayment.model.js');
const { istStartOf, istEndOf, parseIstDay, istDateParts } = await import('../src/utils/istDates.js');

let server;
before(async () => { await connectTestDb(); server = await startServer(); });
after(async () => { await server.close(); await closeTestDb(); });

const report = (shop, filters) => reportsService.getBIAnalytics(filters, String(shop.userId));
const custom = (startDate, endDate) => ({ dateRange: 'CUSTOM', startDate, endDate });
const setBillDate = (bill, iso) => SalesInvoice.updateOne({ _id: bill._id }, { $set: { date: new Date(iso) } });

test('Indian calendar days: boundaries do not depend on the server timezone', () => {
  assert.equal(istStartOf(2026, 11, 10).toISOString(), '2026-12-09T18:30:00.000Z');
  assert.equal(istEndOf(2026, 11, 10).toISOString(), '2026-12-10T18:29:59.999Z');
  assert.equal(istStartOf(2026, 0, 0).toISOString(), istStartOf(2025, 11, 31).toISOString(), 'day 0 is the last day of the month before');
  assert.deepEqual(istDateParts(new Date('2026-12-09T20:00:00Z')), { year: 2026, month: 11, day: 10 }, '1:30 am IST is already the next day');
  assert.equal(parseIstDay('2026-02-30'), null);
  assert.equal(parseIstDay('garbage'), null);
  assert.equal(parseIstDay('2026-11-15', { end: true }).toISOString(), '2026-11-15T18:29:59.999Z');
});

test('a custom range includes the whole end day, in Indian time', async () => {
  const s = await createShop('RepDates');
  const urea = await s.product('Urea');
  await s.buy(urea, 50);
  const late = await s.sell(urea, 1); // 100
  const early = await s.sell(urea, 2); // 200
  await setBillDate(late, '2026-11-15T17:00:00Z'); // 15 Nov 10:30 pm IST
  await setBillDate(early, '2026-11-15T20:00:00Z'); // 16 Nov 1:30 am IST

  assert.equal((await report(s, custom('2026-11-01', '2026-11-15'))).sales.totalSales, 100, 'the bill late on the end day is counted');
  assert.equal((await report(s, custom('2026-11-16', '2026-11-16'))).sales.totalSales, 200, 'a bill after midnight IST belongs to the next day');
  const daily = (await report(s, custom('2026-11-01', '2026-11-30'))).sales.charts.dailySalesTrend;
  assert.deepEqual(daily.map((d) => [d.date, d.sales]), [['2026-11-15', 100], ['2026-11-16', 200]], 'daily chart uses Indian days and the chosen period');
});

test('a backdated bill is reported on its bill date, not the day it was typed in', async () => {
  const s = await createShop('RepBackdate');
  const urea = await s.product('Urea');
  await s.buy(urea, 50);
  const bill = await s.sell(urea, 3);
  await setBillDate(bill, '2026-10-05T06:00:00Z');
  assert.equal((await report(s, custom('2026-10-01', '2026-10-31'))).sales.totalSales, 300);
  assert.equal((await report(s, { dateRange: 'TODAY' })).sales.totalSales, 0);
});

test('the monthly chart shows this year only, not the same month of other years added together', async () => {
  const s = await createShop('RepYears');
  const urea = await s.product('Urea');
  await s.buy(urea, 50);
  const { year, month } = istDateParts(new Date());
  const thisYear = await s.sell(urea, 1);
  const lastYear = await s.sell(urea, 5);
  await setBillDate(thisYear, istStartOf(year, month, 1).toISOString());
  await setBillDate(lastYear, new Date(istStartOf(year - 1, month, 1).getTime() + 3600e3).toISOString());
  const months = (await report(s, {})).sales.charts.monthlySalesTrend;
  const sum = months.reduce((t, m) => t + m.sales, 0);
  assert.equal(sum, 100, 'only this year\'s bill is in the monthly chart');
});

test('credit notes reduce sales, taxable value, GST and profit of their period', async () => {
  const s = await createShop('RepReturns');
  const dap = await s.product('DAP', { gstRate: 5 });
  await s.buy(dap, 50); // cost 50 each
  const farmer = await s.customer('Ravi');
  const bill = (await (await import('../src/modules/sales/services/salesInvoice.service.js')).salesInvoiceService.createInvoice({
    customerId: String(farmer._id), customerName: 'Ravi', customerMobile: farmer.mobile, paymentMode: 'Cash', paidAmount: 1050,
    items: [{ productId: String(dap._id), qty: 10, price: 100, gstRate: 5 }],
  }, s.userId)).invoice;

  const before = await report(s, {});
  assert.equal(before.sales.totalSales, 1050);
  assert.equal(before.gstSummary.sales.totalTax, 50);
  const profitBefore = before.overallBusiness.grossProfit;

  await salesReturnService.createReturn(String(bill._id), { reason: 'Damaged bags', items: [{ itemId: String(bill.items[0]._id), quantity: 4 }], refundAmount: 0 }, s.userId);
  const afterReturn = await report(s, {});
  assert.equal(afterReturn.sales.grossSalesBeforeReturns, 1050);
  assert.deepEqual(
    { count: afterReturn.sales.salesReturns.count, total: afterReturn.sales.salesReturns.totalAmount, taxable: afterReturn.sales.salesReturns.taxableAmount, tax: afterReturn.sales.salesReturns.taxAmount, cost: afterReturn.sales.salesReturns.costOfGoods },
    { count: 1, total: 420, taxable: 400, tax: 20, cost: 200 }
  );
  assert.equal(afterReturn.sales.totalSales, 630, 'net sales = bill − credit note');
  assert.equal(afterReturn.gstSummary.sales.totalTax, 30, 'output GST = bill GST − credit note GST');
  assert.equal(afterReturn.gstSummary.sales.taxableAmount, 600);
  assert.equal(afterReturn.gstSummary.sales.cgst + afterReturn.gstSummary.sales.sgst, 30);
  assert.equal(afterReturn.overallBusiness.grossProfit, profitBefore - 200, 'the returned goods give back their margin (400 − 200)');

  // A credit note in another period does not change this period
  const { year, month, day } = istDateParts(new Date());
  const today = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  assert.equal((await report(s, custom('2020-01-01', '2020-01-31'))).sales.salesReturns.count, 0);
  assert.equal((await report(s, custom(today, today))).sales.salesReturns.count, 1);
});

test('collections count only payments that still exist, within the chosen period', async () => {
  const s = await createShop('RepCollect');
  const c = await s.customer('Lakshmi');
  const kept = await customerService.recordPayment(c._id, { amount: 300, paymentType: 'GENERAL_PAYMENT' }, s.userId);
  const removed = await customerService.recordPayment(c._id, { amount: 700, paymentType: 'GENERAL_PAYMENT' }, s.userId);
  await customerService.deletePayment(String(removed._id || removed.payment?._id), s.userId);
  assert.equal((await report(s, {})).sales.totalCollection, 300, 'a deleted payment is not a collection');

  await CustomerPayment.updateOne({ _id: kept._id || kept.payment?._id }, { $set: { date: new Date('2026-03-10T06:00:00Z') } });
  assert.equal((await report(s, custom('2026-03-01', '2026-03-31'))).sales.totalCollection, 300);
  assert.equal((await report(s, custom('2026-04-01', '2026-04-30'))).sales.totalCollection, 0, 'payments outside the period are not counted');
});

test('an impossible date range is refused with a clear message', async () => {
  const s = await createShop('RepBad');
  const call = await server.signIn(s.user);
  const bad = await call('GET', '/reports/bi-analytics?dateRange=CUSTOM&startDate=2026-02-30&endDate=2026-03-01');
  assert.equal(bad.status, 400);
  const reversed = await call('GET', '/reports/bi-analytics?dateRange=CUSTOM&startDate=2026-03-10&endDate=2026-03-01');
  assert.equal(reversed.status, 400);
  assert.match(reversed.json.message, /start date/i);
  assert.equal((await call('GET', '/reports/bi-analytics?dateRange=THIS_MONTH')).status, 200);
});

test('the dashboard counts a backdated bill on its bill date only, never on two days', async () => {
  const { dashboardService } = await import('../src/modules/dashboard/services/dashboard.service.js');
  const s = await createShop('Dash');
  const urea = await s.product('Urea');
  await s.buy(urea, 50);
  await s.sell(urea, 1); // today, 100
  const backdated = await s.sell(urea, 4); // typed today, dated yesterday, 400
  const { year, month, day } = istDateParts(new Date());
  await setBillDate(backdated, new Date(istStartOf(year, month, day - 1).getTime() + 10 * 3600e3).toISOString());
  const summary = (await dashboardService.getDashboardSummary(String(s.userId))).todaySummary;
  assert.equal(summary.rawTotalSales, 100, 'today has only the bill dated today');
  assert.equal(summary.totalBills, 1);
  assert.equal(summary.salesGrowth !== undefined, true);
  assert.equal((await report(s, { dateRange: 'TODAY' })).sales.totalSales, 100, 'dashboard and reports agree');
});

test('old bill lines without batch costs still get a cost: first batch, else the product default', async () => {
  const { ProductBatch } = await import('../src/modules/products/models/productBatch.model.js');
  const { Product } = await import('../src/modules/products/models/product.model.js');
  const s = await createShop('RepFallback');
  const [p, q] = [await s.product('P'), await s.product('Q')];
  await s.buy(p, 10); // batch cost 50
  await s.buy(q, 10);
  const billP = await s.sell(p, 2); // 200
  const billQ = await s.sell(q, 2); // 200
  // Make both look like bills saved before batch costs were recorded
  await SalesInvoice.updateMany({ _id: { $in: [billP._id, billQ._id] } }, { $unset: { 'items.$[].batchAllocations': '', 'items.$[].purchaseCostRate': '' } });
  // Q's batches have no usable cost, so Q falls back to the product default (30)
  await ProductBatch.updateMany({ userId: s.userId, productId: q._id }, { $set: { purchaseRate: 0 } });
  await Product.updateOne({ _id: q._id }, { $set: { defaultPurchaseRate: 30 } });
  const res = await report(s, {});
  assert.equal(res.overallBusiness.grossProfit, (200 - 2 * 50) + (200 - 2 * 30));
});

test('collections add walk-in bill payments to payment records instead of taking the larger one', async () => {
  const s = await createShop('RepWalkIn');
  const urea = await s.product('Urea');
  await s.buy(urea, 50);
  const c = await s.customer('Advance payer');
  await customerService.recordPayment(c._id, { amount: 5000, paymentType: 'ADVANCE' }, s.userId);
  await s.sell(urea, 10); // walk-in, paid 1000 at the counter, no payment record
  const c2 = await s.customer('Account buyer'); // no advance
  const { salesInvoiceService } = await import('../src/modules/sales/services/salesInvoice.service.js');
  await salesInvoiceService.createInvoice({
    customerId: String(c2._id), customerName: c2.name, customerMobile: c2.mobile, paymentMode: 'Cash', paidAmount: 300,
    items: [{ productId: String(urea._id), qty: 3, price: 100, gstRate: 0 }],
  }, s.userId); // account bill: its 300 is a payment record
  assert.equal((await report(s, {})).sales.totalCollection, 5000 + 1000 + 300);
});

test('Last Month and This Financial Year (April to March) periods, in Indian days', async () => {
  const s = await createShop('RepFY');
  const urea = await s.product('Urea');
  await s.buy(urea, 50);
  const { year, month } = istDateParts(new Date());
  const fyStartYear = month >= 3 ? year : year - 1;
  const lastMonth = await s.sell(urea, 1); // 100, middle of last month
  const fyFirstDay = await s.sell(urea, 2); // 200, 1 April of this financial year
  const beforeFy = await s.sell(urea, 4); // 400, 31 March just before it
  await SalesInvoice.updateOne({ _id: lastMonth._id }, { $set: { date: istStartOf(year, month - 1, 15) } });
  await SalesInvoice.updateOne({ _id: fyFirstDay._id }, { $set: { date: istStartOf(fyStartYear, 3, 1) } });
  await SalesInvoice.updateOne({ _id: beforeFy._id }, { $set: { date: istEndOf(fyStartYear, 2, 31) } });

  assert.equal((await report(s, { dateRange: 'LAST_MONTH' })).sales.totalSales, 100 + (month === 3 ? 400 : 0));
  // Last month's bill is inside this financial year unless this month is April
  assert.equal((await report(s, { dateRange: 'THIS_FINANCIAL_YEAR' })).sales.totalSales, 200 + (month === 3 ? 0 : 100));
});
