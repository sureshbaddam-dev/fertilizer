// Opening balances, customer and supplier ledgers, statements (screen, print, PDF, WhatsApp),
// bill GST validation and reports. Fictional data on the throwaway local test database only.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';

// The website's PDF module imports its logo as an image file (Vite turns it into a URL). Plain Node
// cannot load images, so image imports become an empty string here; the PDF code skips a missing logo.
register(`data:text/javascript,${encodeURIComponent(`
export async function load(url, context, next) {
  if (/\\.(webp|png|jpe?g|svg)$/.test(url)) return { format: 'module', source: 'export default "";', shortCircuit: true };
  return next(url, context);
}`)}`);
import { createShop } from './helpers/fixtures.mjs';

const { customerService } = await import('../src/modules/customers/services/customer.service.js');
const { supplierService } = await import('../src/modules/suppliers/services/supplier.service.js');
const { salesInvoiceService } = await import('../src/modules/sales/services/salesInvoice.service.js');
const { salesReturnService } = await import('../src/modules/sales/services/salesReturn.service.js');
const { reportsService } = await import('../src/modules/reports/services/reports.service.js');
const { shopSettingsService } = await import('../src/modules/settings/services/shopSettings.service.js');
const { invalidateShopSettingsCache } = await import('../src/utils/shopSettingsCache.utils.js');
const { settleCustomerAccount, customerTotalsForDisplay } = await import('../src/modules/customers/customerLedger.js');
const {
  calculateCustomerStatement, buildWhatsAppStatementMessage, ledgerRowKind, formatLedgerBalance, toChronologicalRows,
} = await import('../../frontend/src/utils/statementCalculator.js');
const { buildStatementPdfRows, formatPdfBalance, buildMonthlyStatementPdfDoc, buildLedgerPdfDoc } = await import('../../frontend/src/utils/pdfGenerator.js');

const model = (name) => mongoose.model(name);
let shop;
let urea;
let n = 0;
const mobile = (prefix = '76') => `${prefix}${String(++n).padStart(8, '0')}`;

before(async () => {
  await connectTestDb();
  shop = await createShop('OpeningLedger');
  urea = await shop.product('Fictional Urea');
  await shop.buy(urea, 2000);
});
after(closeTestDb);

const newCustomer = (extra = {}) => customerService.createCustomer({ name: `Fictional Farmer ${n + 1}`, mobile: mobile(), ...extra }, shop.userId);
const bill = (c, qty, paidAmount) => shop.sell(urea, qty, { customerId: String(c._id), customerName: c.name, customerMobile: c.mobile, customerType: 'ADDED', paidAmount });
const view = (c) => customerService.getCustomerById(c._id, shop.userId);
const statement = (transactions, statementType = 'FULL', extra = {}) => calculateCustomerStatement({ transactions, statementType, ...extra });
const signed = (cust) => Math.round((Number(cust.outstandingBalance) - Number(cust.advanceBalance)) * 100) / 100;

/** The website statement agrees with the backend balance, and the opening is not a purchase or a payment. */
const assertStatementMatchesBackend = (v) => {
  const full = statement(v.transactions);
  assert.equal(full.closingBalance, signed(v.customer), 'Full statement closing = backend outstanding − advance');
  assert.equal(full.closingDue, v.customer.outstandingBalance);
  assert.equal(full.closingAdvance, v.customer.advanceBalance);
  // Backend total purchases are the bills less returns; the opening is never inside them
  assert.equal(Math.round((full.newPurchases - full.returns) * 100) / 100, v.customer.totalPurchases, 'purchases are bills only');
  return full;
};

// ---------------------------------------------------------------- customers

test('customer 1: opening due only — balance is the opening; purchases and payments stay zero', async () => {
  const c = await newCustomer({ openingBalance: 2300, openingBalanceType: 'DUE', openingBalanceDate: '2026-04-01' });
  const v = await view(c);
  assert.deepEqual([v.customer.outstandingBalance, v.customer.advanceBalance, v.customer.totalPurchases, v.customer.totalPaid], [2300, 0, 0, 0]);
  assert.deepEqual([v.customer.openingDue, v.customer.openingAdvance], [2300, 0]);
  const opening = v.transactions.at(-1);
  assert.deepEqual([opening.type, opening.openingType, opening.particulars, opening.debit, opening.credit, opening.runningBalance], ['Opening Balance', 'DUE', 'Opening Due', 2300, 0, 2300]);
  assert.match(opening.formattedBalance, /2,300 Due/);
  const full = assertStatementMatchesBackend(v);
  assert.deepEqual([full.openingBalance, full.openingDue, full.payments, full.chronologicalTransactions[0].label], [2300, 2300, 0, 'Opening Due']);
});

test('customer 2: opening due 2,300 + bill 900 paid 400 — the production QA case', async () => {
  const c = await newCustomer({ openingBalance: 2300, openingBalanceType: 'DUE', openingBalanceDate: '2026-04-01' });
  await bill(c, 9, 400);
  const v = await view(c);
  assert.deepEqual([v.customer.outstandingBalance, v.customer.totalPurchases, v.customer.totalPaid], [2800, 900, 400]);
  const full = assertStatementMatchesBackend(v);
  assert.deepEqual([full.openingBalance, full.newPurchases, full.payments, full.closingDue], [2300, 900, 400, 2800]);
  assert.deepEqual(full.chronologicalTransactions.map((t) => [t.label, t.debit, t.credit, t.runningBalance]), [
    ['Opening Due', 2300, 0, 2300],
    ['Purchase', 900, 400, 2800],
  ]);
  // The list shows the same, with the opening apart from purchases
  const list = await customerService.getAllCustomers({ search: c.mobile }, shop.userId);
  const row = list.customers.find((x) => String(x._id) === String(c._id));
  assert.deepEqual([row.totalPurchases, row.totalPaid, row.openingDue, row.outstandingBalance], [900, 400, 2300, 2800]);
});

test('customer 3: opening advance 1,000 + bill 900 + payment 200 — advance 300', async () => {
  const c = await newCustomer({ openingBalance: 1000, openingBalanceType: 'ADVANCE', openingBalanceDate: '2026-04-01' });
  await bill(c, 9, 0);
  await customerService.recordPayment(c._id, { amount: 200, paymentType: 'GENERAL_PAYMENT' }, shop.userId);
  const v = await view(c);
  assert.deepEqual([v.customer.outstandingBalance, v.customer.advanceBalance, v.customer.totalPurchases, v.customer.totalPaid], [0, 300, 900, 200]);
  assert.deepEqual([v.customer.openingDue, v.customer.openingAdvance], [0, 1000]);
  const full = assertStatementMatchesBackend(v);
  assert.deepEqual([full.openingBalance, full.openingAdvance, full.payments, full.closingAdvance], [-1000, 1000, 200, 300]);
  assert.equal(full.chronologicalTransactions[0].label, 'Opening Advance');
  assert.deepEqual([full.chronologicalTransactions[0].debit, full.chronologicalTransactions[0].credit], [0, 1000]);
  assert.equal(formatLedgerBalance(full.closingBalance), '₹300 Advance');
});

test('customer 4: opening advance bigger than the bills stays an advance', async () => {
  const c = await newCustomer({ openingBalance: 5000, openingBalanceType: 'ADVANCE' });
  await bill(c, 3, 0);
  const v = await view(c);
  assert.deepEqual([v.customer.outstandingBalance, v.customer.advanceBalance, v.customer.totalPurchases, v.customer.totalPaid], [0, 4700, 300, 0]);
  assertStatementMatchesBackend(v);
});

test('customer 5: opening due paid off with an opening-balance payment', async () => {
  const c = await newCustomer({ openingBalance: 750.55, openingBalanceType: 'DUE' });
  await customerService.recordPayment(c._id, { amount: 750.55, paymentType: 'OPENING_BALANCE_PAYMENT' }, shop.userId);
  const v = await view(c);
  assert.deepEqual([v.customer.outstandingBalance, v.customer.advanceBalance, v.customer.totalPurchases, v.customer.totalPaid], [0, 0, 0, 750.55]);
  const full = assertStatementMatchesBackend(v);
  assert.equal(full.closingBalance, 0);
  assert.equal(formatLedgerBalance(0), '₹0');
});

test('customer 6: a return (credit note) reduces the balance on every statement', async () => {
  const c = await newCustomer();
  const b = await bill(c, 5, 0);
  const inv = await model('SalesInvoice').findById(b._id).lean();
  await salesReturnService.createReturn(String(inv._id), { reason: 'Fictional damaged bag', items: [{ itemId: String(inv.items[0]._id), quantity: 2 }] }, shop.userId);
  const v = await view(c);
  assert.equal(v.customer.outstandingBalance, 300);
  const full = assertStatementMatchesBackend(v);
  assert.deepEqual([full.newPurchases, full.returns, full.payments, full.closingDue], [500, 200, 0, 300]);
  assert.ok(full.chronologicalTransactions.some((t) => t.label === 'Return' && t.credit === 200));
});

test('customer 7: a refund paid back adds to the balance; paid bill, return and refund settle to zero', async () => {
  const c = await newCustomer();
  const b = await bill(c, 5, 500);
  const inv = await model('SalesInvoice').findById(b._id).lean();
  await salesReturnService.createReturn(String(inv._id), { reason: 'Fictional wrong product', items: [{ itemId: String(inv.items[0]._id), quantity: 2 }], refundMode: 'Cash', refundAmount: 200 }, shop.userId);
  const v = await view(c);
  assert.deepEqual([v.customer.outstandingBalance, v.customer.advanceBalance], [0, 0]);
  const full = assertStatementMatchesBackend(v);
  assert.deepEqual([full.returns, full.refunds, full.closingBalance], [200, 200, 0]);
  assert.ok(full.chronologicalTransactions.some((t) => t.label === 'Refund' && t.debit === 200));
});

test('customer 8: editing the customer and the opening balance never adds a second opening line', async () => {
  const c = await newCustomer({ openingBalance: 1200, openingBalanceType: 'DUE' });
  await customerService.updateCustomer(String(c._id), { name: 'Fictional Renamed', address: 'Fictional Village' }, shop.userId);
  await customerService.updateCustomer(String(c._id), { openingBalance: 1500, openingBalanceType: 'DUE' }, shop.userId);
  await customerService.updateCustomer(String(c._id), { openingBalance: 400, openingBalanceType: 'ADVANCE' }, shop.userId);
  const v = await view(c);
  const openings = v.transactions.filter((t) => t.type === 'Opening Balance');
  assert.equal(openings.length, 1);
  assert.deepEqual([openings[0].openingType, openings[0].credit], ['ADVANCE', 400]);
  assert.deepEqual([v.customer.outstandingBalance, v.customer.advanceBalance], [0, 400]);
  assertStatementMatchesBackend(v);
});

test('customer 9: zero opening — no opening line, normal bill and payment', async () => {
  const c = await newCustomer();
  await bill(c, 3, 100);
  const v = await view(c);
  assert.equal(v.transactions.some((t) => t.type === 'Opening Balance'), false);
  const full = assertStatementMatchesBackend(v);
  assert.deepEqual([full.openingBalance, full.closingDue], [0, 200]);
});

test('customer 10: monthly and custom statements bring earlier rows (with the opening) forward', async () => {
  const c = await newCustomer({ openingBalance: 1000, openingBalanceType: 'DUE', openingBalanceDate: '2026-04-01' });
  const old = await bill(c, 2, 0); // 200
  await model('SalesInvoice').updateOne({ _id: old._id }, { $set: { date: new Date('2026-05-10T06:00:00Z'), createdAt: new Date('2026-05-10T06:00:00Z') } });
  await bill(c, 3, 100); // this month: 300, paid 100
  const v = await view(c);
  const now = new Date();
  const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const month = statement(v.transactions, 'MONTHLY', { selectedMonth: ym });
  assert.deepEqual([month.broughtForward, month.openingBalance, month.newPurchases, month.payments, month.closingDue], [1200, 1200, 300, 100, 1400]);
  assert.equal(month.openingEntry, null, 'the opening is inside the brought-forward balance');
  assert.equal(month.closingBalance, signed(v.customer));

  const april = statement(v.transactions, 'MONTHLY', { selectedMonth: '2026-04' });
  assert.deepEqual([april.broughtForward, april.openingBalance, april.newPurchases, april.closingDue], [0, 1000, 0, 1000]);
  assert.equal(april.openingEntry?.label, 'Opening Due', 'the opening line is listed in its own month');

  const custom = statement(v.transactions, 'CUSTOM', { fromDate: '2026-05-01', toDate: '2026-05-31' });
  assert.deepEqual([custom.broughtForward, custom.newPurchases, custom.closingDue], [1000, 200, 1200]);
});

test('customer 11: whole-paise balances — no floating-point drift', async () => {
  const c = await newCustomer({ openingBalance: 0.3, openingBalanceType: 'DUE' });
  await customerService.recordPayment(c._id, { amount: 0.1, paymentType: 'OPENING_BALANCE_PAYMENT' }, shop.userId);
  await customerService.recordPayment(c._id, { amount: 0.2, paymentType: 'OPENING_BALANCE_PAYMENT' }, shop.userId);
  const v = await view(c);
  assert.equal(v.transactions[0].runningBalance, 0, 'backend running balance is exactly zero');
  assert.equal(v.customer.outstandingBalance, 0);
  const full = assertStatementMatchesBackend(v);
  assert.equal(full.closingBalance, 0);
  assert.equal(Object.is(full.closingBalance, 0) || full.closingBalance === 0, true);
});

test('customer 12: list totals — opening shown apart; old stored totals that included the opening are read correctly', async () => {
  const c = await newCustomer({ openingBalance: 2300, openingBalanceType: 'DUE' });
  await bill(c, 9, 400);
  // A record saved before this change counted the opening inside totalPurchases
  await model('Customer').updateOne({ _id: c._id }, { $set: { totalPurchases: 3200, totalPaid: 400 } });
  const list = await customerService.getAllCustomers({ search: c.mobile }, shop.userId);
  const row = list.customers.find((x) => String(x._id) === String(c._id));
  assert.deepEqual([row.totalPurchases, row.totalPaid, row.openingDue, row.outstandingBalance], [900, 400, 2300, 2800]);
  // The pure helpers agree
  const display = customerTotalsForDisplay({ openingBalance: 1000, openingBalanceType: 'ADVANCE', totalPurchases: 900, totalPaid: 1200, outstandingBalance: 0, advanceBalance: 300 });
  assert.deepEqual([display.totalPurchases, display.totalPaid, display.openingAdvance], [900, 200, 1000]);
  const settled = settleCustomerAccount({ customer: { openingBalance: 500, openingBalanceType: 'DUE' }, invoices: [], payments: [] });
  assert.deepEqual([settled.totalPurchases, settled.totalPaid, settled.openingDue], [0, 0, 500]);
});

test('customer 13: tenant isolation — another shop cannot read the ledger', async () => {
  const c = await newCustomer({ openingBalance: 100, openingBalanceType: 'DUE' });
  const other = await createShop('OtherOpening');
  assert.equal(await customerService.getCustomerById(c._id, other.userId), null, 'no ledger for another shop (the API answers 404)');
  assert.equal((await customerService.getAllCustomers({ search: c.mobile }, other.userId)).customers.length, 0);
});

// ---------------------------------------------------------------- statement outputs

const sampleRows = [
  { id: 'opening-x', type: 'Opening Balance', refNo: 'OPENING', openingType: 'DUE', rawDate: '2026-03-31T18:29:59.999Z', amount: 2300, debit: 2300, credit: 0, notes: 'Fictional old book' },
  { id: 'i1', type: 'Invoice', refNo: 'F261201', rawDate: '2026-12-05T05:00:00Z', amount: 900, paid: 400, debit: 900, credit: 400, items: [{ name: 'Fictional Urea', qty: 9, price: 100 }] },
  { id: 'c1', type: 'Credit Note', refNo: 'CN-1', rawDate: '2026-12-06T05:00:00Z', amount: 200, paid: 0, debit: 0, credit: 200 },
  { id: 'p1', type: 'Payment', refNo: 'PAY-1', rawDate: '2026-12-07T05:00:00Z', amount: 100, debit: 0, credit: 100, paymentMode: 'UPI' },
  { id: 'r1', type: 'Refund', refNo: 'RF-1', rawDate: '2026-12-08T05:00:00Z', amount: 50, debit: 50, credit: 0 },
];

test('statement: row kinds, labels and the oldest-first order used by print and PDF', () => {
  assert.deepEqual(sampleRows.map(ledgerRowKind), ['OPENING_DUE', 'INVOICE', 'CREDIT_NOTE', 'PAYMENT', 'REFUND']);
  const shuffled = [sampleRows[3], sampleRows[0], sampleRows[4], sampleRows[1], sampleRows[2]];
  assert.deepEqual(toChronologicalRows(shuffled).map((r) => r.id), ['opening-x', 'i1', 'c1', 'p1', 'r1']);
  // An opening dated after a bill still comes first
  const late = [{ ...sampleRows[0], rawDate: '2026-12-31T00:00:00Z' }, sampleRows[1]];
  const s = statement(late);
  assert.deepEqual(s.chronologicalTransactions.map((t) => t.label), ['Opening Due', 'Purchase']);
  assert.equal(s.closingDue, 2800);
});

test('PDF rows: opening, return and refund named correctly; balances say Due or Advance; b/f line', () => {
  const full = statement(sampleRows);
  assert.equal(full.closingBalance, 2550);
  const rows = buildStatementPdfRows(full.transactions);
  assert.equal(rows.length, 5);
  assert.match(rows[0][1], /^Opening Due \(balance brought forward\)/);
  assert.equal(rows[0][2], '2,300');
  assert.match(rows[1][1], /^Purchase - 1 Item, F261201/);
  assert.match(rows[2][1], /^Return CN-1/);
  assert.equal(rows[2][3], '200');
  assert.match(rows[4][1], /^Refund paid to customer/);
  assert.equal(rows[4][2], '50');
  assert.equal(rows.at(-1)[4], '2,550 Due');
  assert.equal(formatPdfBalance(-300), '300 Advance');

  const month = statement(sampleRows, 'MONTHLY', { selectedMonth: '2026-12' });
  const monthRows = buildStatementPdfRows(month.chronologicalTransactions, { broughtForward: month.broughtForward });
  assert.deepEqual(monthRows[0], ['', 'Balance brought forward', '—', '—', '2,300 Due']);
  assert.equal(monthRows.some((r) => /Opening Due/.test(r[1])), false, 'the opening is inside b/f, not repeated');
});

test('PDF documents: monthly statement shows the opening balance, the Advance label and labelled rows', async () => {
  const advRows = [
    { id: 'opening-a', type: 'Opening Balance', refNo: 'OPENING', openingType: 'ADVANCE', rawDate: '2026-12-01T00:00:00Z', amount: 1000, debit: 0, credit: 1000 },
    { id: 'i2', type: 'Invoice', refNo: 'F261202', rawDate: '2026-12-03T05:00:00Z', amount: 900, paid: 0, debit: 900, credit: 0, items: [] },
  ];
  const month = statement(advRows, 'MONTHLY', { selectedMonth: '2026-12' });
  assert.deepEqual([month.openingBalance, month.closingAdvance], [-1000, 100]);
  const doc = await buildMonthlyStatementPdfDoc({ name: 'Fictional Farmer', mobile: '7000000000' }, { shopName: 'Fictional Agro' }, month);
  const pdf = doc.output();
  for (const text of ['OPENING BALANCE:', '1,000 Advance', 'ADVANCE:', 'Opening Advance', 'balance brought forward', 'Balance brought forward']) {
    assert.ok(pdf.includes(text), `monthly PDF shows "${text}"`);
  }
  assert.equal(pdf.includes('DUE / OUTSTANDING:'), false, 'an advance is not printed as a due');

  const full = statement(sampleRows);
  const ledger = (await buildLedgerPdfDoc({ name: 'Fictional Farmer' }, { shopName: 'Fictional Agro' }, full.transactions, full, 'Full History')).output();
  for (const text of ['Opening Balance:', '2,300 Due', 'Closing Due:', 'Returns:', 'Refunds:', 'Return CN-1', 'Refund paid to customer']) {
    assert.ok(ledger.includes(text), `ledger PDF shows "${text}"`);
  }
});

test('WhatsApp statement: opening line, Due kept, Advance shown and no payment link for an advance', () => {
  const due = buildWhatsAppStatementMessage({ monthLabel: 'December 2026', openingBalance: 2300, totalPurchases: 900, payments: 400, due: 2800, shopSettings: { shopName: 'Fictional Agro', upiId: 'fictional@upi' } });
  assert.match(due, /Opening Due: ₹2,300\n/);
  assert.match(due, /Total Purchases: ₹900\n/);
  assert.match(due, /Due: ₹2,800\n/);
  assert.match(due, /upi:\/\/pay\?pa=fictional@upi&pn=Fictional%20Agro&am=2800&cu=INR/);

  const adv = buildWhatsAppStatementMessage({ openingBalance: -1000, totalPurchases: 900, payments: 200, due: 0, advance: 300, shopSettings: { upiId: 'fictional@upi' } });
  assert.match(adv, /Opening Advance: ₹1,000\n/);
  assert.match(adv, /Advance: ₹300\n/);
  assert.doesNotMatch(adv, /\nDue:/);
  assert.doesNotMatch(adv, /upi:\/\//);

  const paise = buildWhatsAppStatementMessage({ totalPurchases: 100.5, payments: 0, due: 100.5, returns: 20, refunds: 5 });
  assert.match(paise, /Due: ₹100\.50\n/);
  assert.match(paise, /Returns: ₹20\n/);
  assert.match(paise, /Refunds: ₹5\n/);
  // From the billing drawer the bill line stays as before
  assert.match(buildWhatsAppStatementMessage({ invoiceNumber: 'F261201', newPurchases: 200, totalPurchases: 500, due: 150, isFromBillDrawer: true }), /Bill No: F261201 \(₹200\)/);
});

// ---------------------------------------------------------------- suppliers

const newSupplier = (extra = {}) => supplierService.createSupplier({ name: `Fictional Supplier ${n + 1}`, mobile: mobile('86'), ...extra }, shop.userId);
const ledger = (s, query = {}) => supplierService.getSupplierLedger(String(s._id), query, shop.userId);
const openingRows = (s) => model('SupplierLedger').find({ supplierId: s._id, transactionType: 'ADJUSTMENT', referenceNumber: 'OPENING', isDeleted: { $ne: true } }).lean();
const listRow = async (s) => (await supplierService.getAllSuppliers({}, shop.userId)).suppliers.find((x) => String(x._id) === String(s._id));

test('supplier 1: opening payable — balance only; not a purchase, not a payment', async () => {
  const s = await newSupplier({ openingBalance: 5000 });
  await supplierService.recordSupplierPayment(String(s._id), { amount: 1000 }, shop.userId);
  const l = await ledger(s);
  assert.deepEqual([l.summary.closingBalance, l.summary.totalPurchases, l.summary.totalPayments, l.summary.openingPayable, l.summary.openingAdvance], [4000, 0, 1000, 5000, 0]);
  const row = await listRow(s);
  assert.deepEqual([row.totalPurchases, row.totalPayments, row.openingPayable, row.outstandingBalance], [0, 1000, 5000, 4000]);
});

test('supplier 2: opening advance — not counted as a payment or as the last payment', async () => {
  const s = await newSupplier({ openingBalance: 2000, openingBalanceType: 'ADVANCE' });
  const l = await ledger(s);
  assert.deepEqual([l.summary.closingBalance, l.summary.totalPayments, l.summary.lastPaymentAmount, l.summary.lastPaymentDate, l.summary.openingAdvance], [-2000, 0, 0, null, 2000]);
  assert.equal(l.paymentsList.length, 0);
  const row = await listRow(s);
  assert.deepEqual([row.totalPayments, row.lastPaymentAmount, row.lastPaymentDate, row.openingAdvance], [0, 0, null, 2000]);
});

test('supplier 3: opening payable + purchase + payment add up', async () => {
  const s = await newSupplier({ openingBalance: 1000 });
  await shop.buy(urea, 10, { purchase: { supplierId: s._id, paidAmount: 0 } }); // 10 × 50 = 500
  await supplierService.recordSupplierPayment(String(s._id), { amount: 700 }, shop.userId);
  const l = await ledger(s);
  assert.deepEqual([l.summary.totalPurchases, l.summary.totalPayments, l.summary.openingPayable, l.summary.closingBalance], [500, 700, 1000, 800]);
  assert.equal(l.ledgerEntries.find((e) => e.transactionType === 'ADJUSTMENT').runningBalance, 1000, 'opening is the first line');
});

test('supplier 4: the opening is edited in place — never a second row', async () => {
  const s = await newSupplier({ openingBalance: 5000 });
  await supplierService.recordSupplierPayment(String(s._id), { amount: 1000 }, shop.userId);
  const [first] = await openingRows(s);

  let updated = await supplierService.updateSupplier(String(s._id), { openingBalance: 3000 }, shop.userId);
  assert.equal(updated.outstandingBalance, 2000);
  updated = await supplierService.updateSupplier(String(s._id), { openingBalance: 2500, openingBalanceType: 'ADVANCE' }, shop.userId);
  assert.equal(updated.outstandingBalance, -3500);
  updated = await supplierService.updateSupplier(String(s._id), { openingBalance: 0 }, shop.userId);
  assert.equal(updated.outstandingBalance, -1000);
  assert.equal((await ledger(s)).ledgerEntries.some((e) => e.transactionType === 'ADJUSTMENT'), false, 'a zero opening is not listed');
  updated = await supplierService.updateSupplier(String(s._id), { openingBalance: 1500, openingBalanceType: 'DUE', name: 'Fictional Renamed Supplier' }, shop.userId);
  assert.deepEqual([updated.outstandingBalance, updated.name], [500, 'Fictional Renamed Supplier']);

  const rows = await openingRows(s);
  assert.equal(rows.length, 1);
  assert.equal(String(rows[0]._id), String(first._id), 'the same row was updated');
  assert.deepEqual([rows[0].purchaseAmount, rows[0].paidAmount], [1500, 0]);
});

test('supplier 5: a supplier created without an opening gets exactly one row, even with edits at the same time', async () => {
  const s = await newSupplier();
  await Promise.allSettled([700, 800, 900].map((v) => supplierService.updateSupplier(String(s._id), { openingBalance: v }, shop.userId)));
  const rows = await openingRows(s);
  assert.equal(rows.length, 1);
  const balance = (await model('Supplier').findById(s._id)).outstandingBalance;
  assert.equal(balance, rows[0].purchaseAmount, 'balance follows the single row');
  await supplierService.updateSupplier(String(s._id), { openingBalance: 650 }, shop.userId);
  assert.equal((await openingRows(s)).length, 1);
});

test('supplier 6: invalid opening values and duplicate rows are refused; other shops cannot edit', async () => {
  const s = await newSupplier({ openingBalance: 100 });
  await assert.rejects(supplierService.updateSupplier(String(s._id), { openingBalance: -5 }, shop.userId), /zero or more/);
  await assert.rejects(supplierService.updateSupplier(String(s._id), { openingBalance: 5, openingBalanceType: 'OWED' }, shop.userId), /DUE or ADVANCE/);
  await assert.rejects(supplierService.updateSupplier(String(s._id), { openingBalanceDate: 'not-a-date' }, shop.userId), /valid date/);
  await assert.rejects(supplierService.updateSupplier(String(s._id), { outstandingBalance: 0 }, shop.userId), /Disallowed/);
  const other = await createShop('OtherSupplierShop');
  await assert.rejects(supplierService.updateSupplier(String(s._id), { openingBalance: 999 }, other.userId), /not found/);
  assert.equal((await openingRows(s))[0].purchaseAmount, 100);

  // A ledger that somehow already holds two opening rows is not touched
  const [row] = await openingRows(s);
  await model('SupplierLedger').create({ ...row, _id: undefined, createdAt: undefined, updatedAt: undefined });
  await assert.rejects(supplierService.updateSupplier(String(s._id), { openingBalance: 300 }, shop.userId), /more than one opening/);
});

// ---------------------------------------------------------------- bill GST

const settings = async (patch) => {
  await shopSettingsService.updateSettings(shop.userId, patch);
  await invalidateShopSettingsCache(shop.userId);
};
let gstCustomer;
const gstBill = async (product, gstRate, extra = {}) => salesInvoiceService.createInvoice({
  customerId: String((gstCustomer ||= await newCustomer())._id), customerType: 'ADDED', paidAmount: 0,
  items: [{ productId: String(product._id), qty: 1, price: 100, ...(gstRate === undefined ? {} : { gstRate }) }], ...extra,
}, shop.userId);

test('bill GST: the rate must be one set up for the product; GST switched off means 0 %', async () => {
  const dap = await shop.product('Fictional DAP 5', { gstRate: 5 });
  await shop.buy(dap, 50);
  await settings({ isGstEnabled: true, defaultGst: 0 });

  const ok = (await gstBill(dap, 5)).invoice;
  assert.equal(ok.items[0].gstRate, 5);
  const fromProduct = (await gstBill(dap, undefined)).invoice;
  assert.equal(fromProduct.items[0].gstRate, 5, 'no rate sent: the product rate is used');
  await assert.rejects(gstBill(dap, 18), /GST rate 18% is not set up for "Fictional DAP 5"/);
  await assert.rejects(gstBill(dap, 0), /not set up/);
  await assert.rejects(gstBill(dap, -1), /between 0 and 100/);

  await settings({ defaultGst: 12 });
  assert.equal((await gstBill(dap, 12)).invoice.items[0].gstRate, 12, "the shop's default GST rate is allowed");

  await settings({ isGstEnabled: false, defaultGst: 0 });
  const off = (await gstBill(dap, 5)).invoice;
  assert.deepEqual([off.items[0].gstRate, off.taxAmount ?? 0, off.totalAmount], [0, 0, 100], 'GST off: no tax charged');
  await settings({ isGstEnabled: true });
});

// ---------------------------------------------------------------- reports

test('reports: opening balances never inflate sales, purchases, GST or profit; dues include them', async () => {
  const s = await createShop('OpeningReports');
  const p = await s.product('Fictional Potash', { gstRate: 0 });
  await s.buy(p, 100, { purchase: { paidAmount: 5000 } }); // 100 × 50 = 5,000 paid
  const before = await reportsService.getBIAnalytics({}, String(s.userId));

  const farmer = await customerService.createCustomer({ name: 'Fictional Report Farmer', mobile: mobile(), openingBalance: 2000, openingBalanceType: 'DUE' }, s.userId);
  const advFarmer = await customerService.createCustomer({ name: 'Fictional Report Advance', mobile: mobile(), openingBalance: 700, openingBalanceType: 'ADVANCE' }, s.userId);
  await supplierService.createSupplier({ name: 'Fictional Report Supplier', mobile: mobile('86'), openingBalance: 9000 }, s.userId);
  await supplierService.createSupplier({ name: 'Fictional Report Supplier Adv', mobile: mobile('86'), openingBalance: 400, openingBalanceType: 'ADVANCE' }, s.userId);
  const withOpenings = await reportsService.getBIAnalytics({}, String(s.userId));
  assert.equal(withOpenings.sales.totalSales, before.sales.totalSales, 'opening due is not a sale');
  assert.equal(withOpenings.purchases.totalPurchase, before.purchases.totalPurchase, 'opening payable is not a purchase');
  assert.equal(withOpenings.overallBusiness.grossProfit, before.overallBusiness.grossProfit, 'no profit from opening balances');
  assert.equal(withOpenings.gstSummary.sales.totalTax, before.gstSummary.sales.totalTax, 'no GST on opening balances');
  assert.equal(withOpenings.sales.totalCollection, before.sales.totalCollection, 'an opening advance is not a collection');
  assert.equal(withOpenings.sales.outstandingCollection, before.sales.outstandingCollection + 2000, 'receivables include the opening due');
  assert.equal(withOpenings.purchases.outstandingPayables, before.purchases.outstandingPayables + 8600, 'payables include the opening payable less the opening advance');

  await s.sell(p, 9, { customerId: String(farmer._id), customerName: farmer.name, customerMobile: farmer.mobile, customerType: 'ADDED', paidAmount: 400 });
  await s.sell(p, 3, { customerId: String(advFarmer._id), customerName: advFarmer.name, customerMobile: advFarmer.mobile, customerType: 'ADDED', paidAmount: 0 });
  const after = await reportsService.getBIAnalytics({}, String(s.userId));
  assert.equal(after.sales.totalSales, before.sales.totalSales + 1200, 'sales are the bills only (900 + 300)');
  assert.equal(after.overallBusiness.grossProfit, before.overallBusiness.grossProfit + 600, 'profit = 12 bags × (100 − 50)');
  assert.equal(after.sales.outstandingCollection, before.sales.outstandingCollection + 2500, 'opening due 2,000 + bill due 500');
});
