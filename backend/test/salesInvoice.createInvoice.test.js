/**
 * Invoice totals and stock deduction in salesInvoiceService.createInvoice.
 *
 * No database: every model method createInvoice touches is replaced with an
 * in-memory fake, and the writes it would make (batch and product stock
 * decrements, stock ledger rows, the saved invoice) are captured for asserts.
 */
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';

import { salesInvoiceService } from '../src/modules/sales/services/salesInvoice.service.js';
import { SalesInvoice } from '../src/modules/sales/models/salesInvoice.model.js';
import { Product } from '../src/modules/products/models/product.model.js';
import { ProductBatch } from '../src/modules/products/models/productBatch.model.js';
import { StockLedger } from '../src/modules/purchases/models/stockLedger.model.js';
import { ShopSettings } from '../src/modules/settings/models/shopSettings.model.js';
import { query, createStubber } from './helpers/stubs.js';

const oid = () => new mongoose.Types.ObjectId();
const userId = oid();

const stubber = createStubber();
let db;

/** Installs fakes for one createInvoice call and returns what it wrote. */
function setup({ products = [], batches = [] } = {}) {
  db = {
    products,
    batches,
    savedInvoice: null,
    batchOps: [],
    batchDeactivate: null,
    productOps: [],
    stockLedger: [],
  };

  stubber.stub(Product, 'find', () => query(db.products));
  stubber.stub(Product, 'findOne', () => query(null));
  // createInvoice mutates batch.currentStock while allocating, so hand it copies.
  stubber.stub(ProductBatch, 'find', () => query(db.batches.map((b) => ({ ...b }))));
  stubber.stub(ShopSettings, 'findOne', () => query({ shopName: 'Sri Lakshmi Traders' }));
  stubber.stub(SalesInvoice, 'find', () => query([]));
  stubber.stub(SalesInvoice, 'findOne', () => query(null));
  stubber.stub(SalesInvoice, 'create', async (doc) => {
    db.savedInvoice = { _id: oid(), ...doc };
    return db.savedInvoice;
  });
  stubber.stub(ProductBatch, 'bulkWrite', async (ops) => {
    db.batchOps.push(...ops);
  });
  stubber.stub(ProductBatch, 'updateMany', async (filter, update) => {
    db.batchDeactivate = { filter, update };
  });
  stubber.stub(Product, 'bulkWrite', async (ops) => {
    db.productOps.push(...ops);
  });
  stubber.stub(StockLedger, 'insertMany', async (rows) => {
    db.stockLedger.push(...rows);
  });
  return db;
}

function product(overrides = {}) {
  return {
    _id: oid(),
    name: 'Urea 45kg',
    totalStock: 100,
    gstRate: 5,
    defaultSellingPrice: 300,
    defaultPurchaseRate: 250,
    defaultUnitId: { shortName: 'Bag' },
    ...overrides,
  };
}

function batch(prod, overrides = {}) {
  return {
    _id: oid(),
    productId: prod._id,
    batchNumber: `B-${Math.random().toString(36).slice(2, 6)}`,
    currentStock: 50,
    purchaseRate: 250,
    sellingPrice: 300,
    ...overrides,
  };
}

/** Quantity each batch was decremented by, keyed by batch id. */
function batchDeductions() {
  return Object.fromEntries(
    db.batchOps.map((op) => [op.updateOne.filter._id.toString(), -op.updateOne.update.$inc.currentStock])
  );
}

const sumLines = (inv) => inv.items.reduce((s, i) => s + i.lineTotal, 0);

beforeEach(() => stubber.restoreAll());
afterEach(() => stubber.restoreAll());

describe('createInvoice: totals', () => {
  it('prices a simple line with GST from the product', async () => {
    const p = product({ gstRate: 5 });
    setup({ products: [p], batches: [batch(p)] });

    const { invoice } = await salesInvoiceService.createInvoice(
      { items: [{ productId: p._id.toString(), qty: 2, price: 300 }], paidAmount: 630 },
      userId
    );

    assert.equal(invoice.subtotal, 600);
    assert.equal(invoice.taxAmount, 30);
    assert.equal(invoice.totalAmount, 630);
    assert.equal(invoice.dueAmount, 0);
    assert.equal(invoice.status, 'Paid');
    assert.equal(invoice.items[0].lineTotal, 630);
  });

  it('prefers the batch GST rate over the product rate', async () => {
    const p = product({ gstRate: 18 });
    setup({ products: [p], batches: [batch(p, { gstRate: 5 })] });

    const { invoice } = await salesInvoiceService.createInvoice(
      { items: [{ productId: p._id.toString(), qty: 1, price: 1000 }] },
      userId
    );
    assert.equal(invoice.taxAmount, 50);
  });

  it('uses the GST rate sent on the line over batch and product', async () => {
    const p = product({ gstRate: 18 });
    setup({ products: [p], batches: [batch(p, { gstRate: 5 })] });

    const { invoice } = await salesInvoiceService.createInvoice(
      { items: [{ productId: p._id.toString(), qty: 1, price: 1000, gstRate: 0 }] },
      userId
    );
    assert.equal(invoice.taxAmount, 0);
    assert.equal(invoice.totalAmount, 1000);
  });

  it('applies a percentage line discount before GST', async () => {
    const p = product({ gstRate: 5 });
    setup({ products: [p], batches: [batch(p)] });

    const { invoice } = await salesInvoiceService.createInvoice(
      { items: [{ productId: p._id.toString(), qty: 10, price: 300, discountPct: 10 }] },
      userId
    );
    assert.equal(invoice.subtotal, 3000);
    assert.equal(invoice.productDiscountAmount, 300);
    assert.equal(invoice.taxableAmount, 2700);
    assert.equal(invoice.taxAmount, 135);
    assert.equal(invoice.totalAmount, 2835);
  });

  it('uses the batch discount when the line sends none', async () => {
    const p = product({ gstRate: 0 });
    setup({ products: [p], batches: [batch(p, { discount: 20, discountType: 'Amount' })] });

    const { invoice } = await salesInvoiceService.createInvoice(
      { items: [{ productId: p._id.toString(), qty: 3, price: 300 }] },
      userId
    );
    assert.equal(invoice.productDiscountAmount, 60); // ₹20 per bag
    assert.equal(invoice.totalAmount, 840);
  });

  it('treats the part of discountAmount above line discounts as a bill discount spread across lines', async () => {
    const a = product({ gstRate: 0 });
    const b = product({ name: 'DAP', gstRate: 0 });
    setup({ products: [a, b], batches: [batch(a), batch(b, { sellingPrice: 1000 })] });

    const { invoice } = await salesInvoiceService.createInvoice(
      {
        items: [
          { productId: a._id.toString(), qty: 1, price: 300 },
          { productId: b._id.toString(), qty: 1, price: 1000 },
        ],
        discountAmount: 130,
      },
      userId
    );
    assert.equal(invoice.billDiscountAmount, 130);
    assert.equal(invoice.totalAmount, 1170);
    assert.deepEqual(invoice.items.map((i) => i.taxableAmount), [270, 900]);
    assert.equal(sumLines(invoice), invoice.totalAmount);
  });

  it('records a part payment as Partial with the rest due', async () => {
    const p = product({ gstRate: 0 });
    setup({ products: [p], batches: [batch(p)] });

    const { invoice, newBillDue } = await salesInvoiceService.createInvoice(
      { items: [{ productId: p._id.toString(), qty: 2, price: 300 }], paidAmount: 200 },
      userId
    );
    assert.equal(invoice.paidAmount, 200);
    assert.equal(invoice.dueAmount, 400);
    assert.equal(newBillDue, 400);
    assert.equal(invoice.status, 'Partial');
  });

  it('rejects a payment larger than the bill and writes nothing', async () => {
    const p = product({ gstRate: 0 });
    setup({ products: [p], batches: [batch(p)] });

    await assert.rejects(
      salesInvoiceService.createInvoice(
        { items: [{ productId: p._id.toString(), qty: 1, price: 300 }], paidAmount: 301 },
        userId
      ),
      /Payment cannot exceed/
    );
    assert.equal(db.savedInvoice, null);
    assert.equal(db.batchOps.length, 0);
  });

  it('numbers the invoice from the shop letter, year and month', async () => {
    const p = product();
    setup({ products: [p], batches: [batch(p)] });

    const { invoice } = await salesInvoiceService.createInvoice(
      { items: [{ productId: p._id.toString(), qty: 1, price: 300 }] },
      userId
    );
    const now = new Date();
    const yymm = `${String(now.getFullYear()).slice(-2)}${String(now.getMonth() + 1).padStart(2, '0')}`;
    assert.equal(invoice.invoiceNumber, `S${yymm}01`);
  });

  it(
    'line totals add up to the invoice total when a bill discount is spread',
    { todo: 'BUG: per-line rounding of the bill discount can take off more than the bill discount itself' },
    async () => {
      const prods = Array.from({ length: 4 }, () => product({ gstRate: 0 }));
      setup({ products: prods, batches: prods.map((p) => batch(p, { sellingPrice: 10 })) });

      const { invoice } = await salesInvoiceService.createInvoice(
        { items: prods.map((p) => ({ productId: p._id.toString(), qty: 1, price: 10 })), discountAmount: 2 },
        userId
      );
      assert.equal(invoice.totalAmount, 38);
      assert.equal(sumLines(invoice), invoice.totalAmount); // lines currently sum to 37
    }
  );
});

describe('createInvoice: stock deduction', () => {
  it('decrements the batch and product stock and writes a SALE stock ledger row', async () => {
    const p = product({ totalStock: 40 });
    const b = batch(p, { currentStock: 40 });
    setup({ products: [p], batches: [b] });

    const { invoice } = await salesInvoiceService.createInvoice(
      { items: [{ productId: p._id.toString(), qty: 7, price: 300 }] },
      userId
    );

    assert.deepEqual(batchDeductions(), { [b._id.toString()]: 7 });
    // The batch update is guarded so it cannot go below zero.
    assert.deepEqual(db.batchOps[0].updateOne.filter.currentStock, { $gte: 7 });

    assert.equal(db.productOps.length, 1);
    assert.equal(db.productOps[0].updateOne.update.$inc.totalStock, -7);

    assert.equal(db.stockLedger.length, 1);
    const row = db.stockLedger[0];
    assert.equal(row.transactionType, 'SALE');
    assert.equal(row.quantity, -7);
    assert.equal(row.previousStock, 40);
    assert.equal(row.currentStock, 33);
    assert.equal(row.referenceNumber, invoice.invoiceNumber);
  });

  it('takes stock from the oldest batch first and spills into the next (FIFO)', async () => {
    const p = product({ totalStock: 15 });
    const older = batch(p, { currentStock: 10 });
    const newer = batch(p, { currentStock: 5 });
    setup({ products: [p], batches: [older, newer] });

    const { invoice } = await salesInvoiceService.createInvoice(
      { items: [{ productId: p._id.toString(), qty: 12, price: 300 }] },
      userId
    );

    assert.deepEqual(batchDeductions(), { [older._id.toString()]: 10, [newer._id.toString()]: 2 });
    // Same price, so it stays one invoice line with both allocations on it.
    assert.equal(invoice.items.length, 1);
    assert.deepEqual(invoice.items[0].batchAllocations.map((a) => a.quantity), [10, 2]);
    assert.equal(db.productOps[0].updateOne.update.$inc.totalStock, -12);
    // Batches that hit zero are switched off afterwards.
    assert.deepEqual(db.batchDeactivate.update, { $set: { isActive: false, currentStock: 0 } });
  });

  it('splits a line per batch when batches have different selling prices and no price is sent', async () => {
    const p = product({ gstRate: 0 });
    const older = batch(p, { currentStock: 2, sellingPrice: 300 });
    const newer = batch(p, { currentStock: 10, sellingPrice: 320 });
    setup({ products: [p], batches: [older, newer] });

    const { invoice } = await salesInvoiceService.createInvoice(
      { items: [{ productId: p._id.toString(), qty: 5 }] },
      userId
    );

    assert.deepEqual(
      invoice.items.map((i) => [i.quantity, i.unitPrice, i.lineTotal]),
      [
        [2, 300, 600],
        [3, 320, 960],
      ]
    );
    assert.equal(invoice.totalAmount, 1560);
  });

  it('adds up lines for the same product when checking stock', async () => {
    const p = product();
    setup({ products: [p], batches: [batch(p, { currentStock: 5 })] });

    await assert.rejects(
      salesInvoiceService.createInvoice(
        {
          items: [
            { productId: p._id.toString(), qty: 3, price: 300 },
            { productId: p._id.toString(), qty: 3, price: 300 },
          ],
        },
        userId
      ),
      /Insufficient stock .*Available stock: 5 .*Total requested: 6/
    );
    assert.equal(db.savedInvoice, null);
    assert.equal(db.batchOps.length, 0);
    assert.equal(db.productOps.length, 0);
  });

  it('deducts both lines of the same product from stock', async () => {
    const p = product({ totalStock: 10 });
    const b = batch(p, { currentStock: 10 });
    setup({ products: [p], batches: [b] });

    await salesInvoiceService.createInvoice(
      {
        items: [
          { productId: p._id.toString(), qty: 3, price: 300 },
          { productId: p._id.toString(), qty: 4, price: 300 },
        ],
      },
      userId
    );
    const totalFromBatch = db.batchOps.reduce((s, op) => s - op.updateOne.update.$inc.currentStock, 0);
    assert.equal(totalFromBatch, 7);
    assert.equal(db.productOps[0].updateOne.update.$inc.totalStock, -7);
    assert.equal(db.stockLedger[0].currentStock, 3);
  });

  it('rejects an unknown product', async () => {
    setup({ products: [], batches: [] });
    await assert.rejects(
      salesInvoiceService.createInvoice({ items: [{ productId: oid().toString(), qty: 1, price: 10 }] }, userId),
      /not found/
    );
  });

  it(
    'does not deduct stock for a line with quantity 0',
    { todo: 'BUG: the stock check reads qty 0 as 0, but pricing and deduction read it as 1' },
    async () => {
      const p = product({ gstRate: 0 });
      setup({ products: [p], batches: [batch(p)] });

      const { invoice } = await salesInvoiceService.createInvoice(
        { items: [{ productId: p._id.toString(), qty: 0, price: 300 }] },
        userId
      );
      assert.equal(db.batchOps.length, 0); // currently 1 unit is deducted
      assert.equal(invoice.totalAmount, 0); // currently billed as 1 x 300
    }
  );

  it(
    'sells a product that has stock but no batches',
    { todo: 'BUG: the stock check falls back to product.totalStock, but allocation then fails with "Insufficient batch stock"' },
    async () => {
      const p = product({ totalStock: 20 });
      setup({ products: [p], batches: [] });

      await salesInvoiceService.createInvoice({ items: [{ productId: p._id.toString(), qty: 2, price: 300 }] }, userId);
      assert.equal(db.productOps[0].updateOne.update.$inc.totalStock, -2);
    }
  );

  it(
    'applies a line discountAmount once when the line is split across batches',
    { todo: 'BUG: on a price-split line, the full discountAmount is applied to every batch slice' },
    async () => {
      const p = product({ gstRate: 0 });
      setup({
        products: [p],
        batches: [batch(p, { currentStock: 2, sellingPrice: 300 }), batch(p, { currentStock: 10, sellingPrice: 320 })],
      });

      const { invoice } = await salesInvoiceService.createInvoice(
        { items: [{ productId: p._id.toString(), qty: 5, discountAmount: 50 }], discountAmount: 50 },
        userId
      );
      assert.equal(invoice.discountAmount, 50); // currently 100
      assert.equal(invoice.totalAmount, 1510);
    }
  );
});
