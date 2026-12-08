/**
 * Customer and supplier ledger balances, with the models replaced by in-memory fakes.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import { customerService } from '../src/modules/customers/services/customer.service.js';
import { Customer } from '../src/modules/customers/models/customer.model.js';
import { CustomerPayment } from '../src/modules/customers/models/customerPayment.model.js';
import { SalesInvoice } from '../src/modules/sales/models/salesInvoice.model.js';
import { supplierService } from '../src/modules/suppliers/services/supplier.service.js';
import { Supplier } from '../src/modules/suppliers/models/supplier.model.js';
import { SupplierLedger } from '../src/modules/suppliers/models/supplierLedger.model.js';
import { query, createStubber } from './helpers/stubs.js';

const oid = () => new mongoose.Types.ObjectId();
const userId = oid();
const stubber = createStubber();

beforeEach(() => stubber.restoreAll());
afterEach(() => stubber.restoreAll());

// ---------------------------------------------------------------- customers

function setupCustomer({ customer = {}, invoices = [], payments = [] } = {}) {
  const doc = { _id: oid(), name: 'Ramesh', mobile: '9000000001', customerType: 'ADDED', ...customer };
  const saved = {};
  stubber.stub(Customer, 'findOne', () => query(doc));
  stubber.stub(Customer, 'updateOne', async (_filter, update) => Object.assign(saved, update.$set));
  stubber.stub(SalesInvoice, 'find', () => query(invoices));
  stubber.stub(CustomerPayment, 'find', () => query(payments));
  return { doc, saved };
}

const inv = (n, totalAmount, extra = {}) => ({
  _id: oid(),
  invoiceNumber: `INV-${n}`,
  date: new Date(`2026-11-0${n}T10:00:00Z`),
  totalAmount,
  paidAmount: 0,
  ...extra,
});

const pay = (amount, extra = {}) => ({ _id: oid(), amount, date: new Date('2026-11-09T10:00:00Z'), ...extra });

describe('customerService.calculateCustomerBalance', () => {
  it('outstanding is total billed minus total paid, and is saved on the customer', async () => {
    const i1 = inv(1, 1000);
    const i2 = inv(2, 500);
    const { saved } = setupCustomer({
      invoices: [i1, i2],
      payments: [pay(300, { invoiceId: i1._id, paymentType: 'INVOICE_PAYMENT' }), pay(200)],
    });

    const r = await customerService.calculateCustomerBalance(oid(), userId);
    assert.equal(r.totalPurchases, 1500);
    assert.equal(r.totalPaid, 500);
    assert.equal(r.outstandingBalance, 1000);
    assert.equal(r.advanceBalance, 0);
    assert.deepEqual(saved, { totalPurchases: 1500, totalPaid: 500, outstandingBalance: 1000, advanceBalance: 0 });
  });

  it('turns overpayment into an advance balance', async () => {
    setupCustomer({ invoices: [inv(1, 400)], payments: [pay(1000, { paymentType: 'ADVANCE' })] });
    const r = await customerService.calculateCustomerBalance(oid(), userId);
    assert.equal(r.outstandingBalance, 0);
    assert.equal(r.advanceBalance, 600);
  });

  it('links payments to invoices by id, invoice number or PAY-BILL- reference', async () => {
    const i1 = inv(1, 100);
    const i2 = inv(2, 200);
    const i3 = inv(3, 300);
    setupCustomer({
      invoices: [i1, i2, i3],
      payments: [pay(100, { invoiceId: i1._id }), pay(150, { invoiceNumber: 'INV-2' }), pay(300, { refNo: 'PAY-BILL-INV-3' })],
    });
    const r = await customerService.calculateCustomerBalance(oid(), userId);
    assert.equal(r.totalInvoicePaid, 550);
    assert.equal(r.totalInvoiceDue, 50);
    assert.equal(r.outstandingBalance, 50);
  });

  it("falls back to an invoice's own paidAmount when no payment record is linked (legacy data)", async () => {
    setupCustomer({ invoices: [inv(1, 1000, { paidAmount: 400 })] });
    const r = await customerService.calculateCustomerBalance(oid(), userId);
    assert.equal(r.totalPaid, 400);
    assert.equal(r.outstandingBalance, 600);
  });

  it('available credit is the limit minus outstanding plus advance', async () => {
    setupCustomer({ customer: { creditLimit: 10000 }, invoices: [inv(1, 3000)] });
    const r = await customerService.calculateCustomerBalance(oid(), userId);
    assert.equal(r.availableLimit, 7000);
  });

  it('skips walk-in (GENERAL) customers', async () => {
    setupCustomer({ customer: { customerType: 'GENERAL' } });
    assert.equal(await customerService.calculateCustomerBalance(oid(), userId), null);
  });

  it(
    'respects a credit limit of 0',
    { todo: 'BUG: `creditLimit || 50000` turns a limit of 0 into 50,000' },
    async () => {
      setupCustomer({ customer: { creditLimit: 0 }, invoices: [inv(1, 100)] });
      const r = await customerService.calculateCustomerBalance(oid(), userId);
      assert.equal(r.creditLimit, 0);
      assert.equal(r.availableLimit, 0);
    }
  );
});

describe('customerService.getCustomerById ledger', () => {
  it('running balance ends at outstanding minus advance, oldest first', async () => {
    const i1 = inv(1, 1000);
    const i2 = inv(2, 500);
    setupCustomer({
      invoices: [i1, i2],
      payments: [pay(300, { invoiceId: i1._id }), pay(1500, { date: new Date('2026-11-10T10:00:00Z') })],
    });
    const r = await customerService.getCustomerById(oid(), userId);
    // transactions come back newest first
    const chronological = [...r.transactions].reverse();
    assert.deepEqual(
      chronological.map((t) => [t.type, t.runningBalance]),
      [
        ['Invoice', 700], // 1000 billed, 300 paid against it
        ['Invoice', 1200],
        ['Payment', -300],
      ]
    );
    assert.equal(r.customer.advanceBalance, 300);
    assert.equal(r.transactions[0].formattedBalance, '₹ 300 Cr');
  });

  it(
    'shows an invoice settled from advance as Paid, as it was saved',
    { todo: 'BUG: createInvoice stores advance-covered bills as Paid with paidAmount 0, but the ledger recomputes them as Due' },
    async () => {
      const i1 = inv(2, 400, { paidAmount: 0, status: 'Paid', dueAmount: 0 });
      setupCustomer({
        invoices: [i1],
        payments: [pay(500, { paymentType: 'ADVANCE', date: new Date('2026-11-01T10:00:00Z') })],
      });
      const r = await customerService.getCustomerById(oid(), userId);
      const row = r.transactions.find((t) => t.type === 'Invoice');
      assert.equal(row.status, 'Paid');
    }
  );
});

// ---------------------------------------------------------------- suppliers

function setupSupplier(entries, supplier = {}) {
  const writes = { bulk: [], supplierUpdate: null };
  stubber.stub(SupplierLedger, 'find', () => query(entries));
  stubber.stub(SupplierLedger, 'bulkWrite', async (ops) => writes.bulk.push(...ops));
  stubber.stub(Supplier, 'findOneAndUpdate', async (_f, update) => {
    writes.supplierUpdate = update;
  });
  stubber.stub(Supplier, 'findOne', () => query({ _id: oid(), outstandingBalance: 0, ...supplier }));
  return writes;
}

let clock = 0;
const entry = (transactionType, fields = {}) => {
  clock += 1;
  return {
    _id: oid(),
    transactionType,
    date: new Date(Date.UTC(2026, 10, 1, 10, clock)),
    createdAt: new Date(Date.UTC(2026, 10, 1, 10, clock)),
    ...fields,
  };
};

describe('supplierService.calculateSupplierBalance', () => {
  it('adds purchases, takes off payments, returns and adds back refunds', async () => {
    const entries = [
      entry('PURCHASE', { purchaseAmount: 10000, paidAmount: 2000 }), // +8000
      entry('PAYMENT', { paidAmount: 3000, referenceNumber: 'PAY-123456' }), // -3000
      entry('RETURN', { returnAmount: 1500 }), // -1500
      entry('REFUND', { refundAmount: 500 }), // +500
      entry('ADJUSTMENT', { purchaseAmount: 100, paidAmount: 0 }), // +100
    ];
    const writes = setupSupplier(entries);

    const balance = await supplierService.calculateSupplierBalance(oid().toString(), userId);
    assert.equal(balance, 4100);
    assert.deepEqual(writes.supplierUpdate, { outstandingBalance: 4100 });
    assert.deepEqual(
      entries.map((e) => e.runningBalance),
      [8000, 5000, 3500, 4000, 4100]
    );
  });

  it('does not count a PAY-PUR- payment twice, since the purchase row already has it', async () => {
    const entries = [
      entry('PURCHASE', { purchaseAmount: 5000, paidAmount: 1000 }),
      entry('PAYMENT', { paidAmount: 1000, referenceNumber: 'PAY-PUR-0001' }),
    ];
    setupSupplier(entries);
    assert.equal(await supplierService.calculateSupplierBalance(oid().toString(), userId), 4000);
  });

  it('orders entries by date, not by the order they come back in', async () => {
    const later = entry('PAYMENT', { paidAmount: 1000, referenceNumber: 'PAY-1' });
    const earlier = entry('PURCHASE', { purchaseAmount: 3000, paidAmount: 0 });
    earlier.date = new Date(Date.UTC(2026, 9, 1, 10));
    earlier.createdAt = earlier.date;
    const entries = [later, earlier];
    setupSupplier(entries);

    await supplierService.calculateSupplierBalance(oid().toString(), userId);
    assert.equal(earlier.runningBalance, 3000);
    assert.equal(later.runningBalance, 2000);
  });

  it('only writes running balances that changed', async () => {
    const entries = [
      entry('PURCHASE', { purchaseAmount: 1000, paidAmount: 0, runningBalance: 1000 }),
      entry('PAYMENT', { paidAmount: 400, referenceNumber: 'PAY-1', runningBalance: 999 }),
    ];
    const writes = setupSupplier(entries);
    await supplierService.calculateSupplierBalance(oid().toString(), userId);
    assert.equal(writes.bulk.length, 1);
    assert.deepEqual(writes.bulk[0].updateOne.update, { $set: { runningBalance: 600 } });
  });

  it('can go negative when the shop has credit with the supplier', async () => {
    setupSupplier([entry('PURCHASE', { purchaseAmount: 1000, paidAmount: 1000 }), entry('RETURN', { returnAmount: 300 })]);
    assert.equal(await supplierService.calculateSupplierBalance(oid().toString(), userId), -300);
  });
});

describe('supplierService.recordSupplierPayment', () => {
  it('reduces the outstanding balance by the payment', async () => {
    const supplierId = oid().toString();
    let created = null;
    let update = null;
    stubber.stub(Supplier, 'findOne', () => query({ _id: supplierId, outstandingBalance: 5000 }));
    stubber.stub(Supplier, 'findOneAndUpdate', async (_f, u) => {
      update = u;
    });
    stubber.stub(SupplierLedger, 'create', async (doc) => {
      created = doc;
      return doc;
    });

    await supplierService.recordSupplierPayment(supplierId, { amount: 1200, paymentMode: 'UPI' }, userId);
    assert.equal(created.transactionType, 'PAYMENT');
    assert.equal(created.paidAmount, 1200);
    assert.equal(created.runningBalance, 3800);
    assert.deepEqual(update, { outstandingBalance: 3800 });
  });

  it('rejects zero or negative amounts', async () => {
    stubber.stub(Supplier, 'findOne', () => query({ _id: oid(), outstandingBalance: 0 }));
    await assert.rejects(supplierService.recordSupplierPayment(oid().toString(), { amount: 0 }, userId), /greater than zero/);
  });
});
