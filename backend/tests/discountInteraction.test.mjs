import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import './helpers/testEnv.mjs';
import { calculateInvoiceTotals, isShopDiscountActive, SHOP_DISCOUNT_APPLICABILITY } from '../../frontend/src/utils/pricing.js';
import { calculateBillWithShopDiscount } from '../src/utils/billCalculation.js';
import { toPaise } from '../src/utils/money.js';

const { default: mongoose } = await import('mongoose');
const { SalesInvoice } = await import('../src/modules/sales/models/salesInvoice.model.js');
const { Product } = await import('../src/modules/products/models/product.model.js');
const { ProductBatch } = await import('../src/modules/products/models/productBatch.model.js');
const { StockLedger } = await import('../src/modules/purchases/models/stockLedger.model.js');
const { Customer } = await import('../src/modules/customers/models/customer.model.js');
const { CustomerPayment } = await import('../src/modules/customers/models/customerPayment.model.js');
const { ShopSettings } = await import('../src/modules/settings/models/shopSettings.model.js');
const { shopDiscountService } = await import('../src/modules/settings/services/shopDiscount.service.js');
const { salesInvoiceService } = await import('../src/modules/sales/services/salesInvoice.service.js');
const { customerService } = await import('../src/modules/customers/services/customer.service.js');
const { settleCustomerAccount } = await import('../src/modules/customers/customerLedger.js');
const { redisService } = await import('../src/services/redis.service.js');
const { disconnectRedis } = await import('../src/config/redis.config.js');

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8').replaceAll('\r\n', '\n');

const patches = [];
function stub(obj, key, fn) {
  patches.push([obj, key, obj[key]]);
  obj[key] = fn;
}

const shopId = new mongoose.Types.ObjectId();
const catFertilizer = new mongoose.Types.ObjectId();
const catSeeds = new mongoose.Types.ObjectId();
const prodAId = new mongoose.Types.ObjectId();
const prodBId = new mongoose.Types.ObjectId();
const prodCId = new mongoose.Types.ObjectId();
const batchAId = new mongoose.Types.ObjectId();
const batchBId = new mongoose.Types.ObjectId();
const batchCId = new mongoose.Types.ObjectId();

let productDocs = [];
let batchDocs = [];
const invoiceStore = new Map();
const stockLedgerLogs = [];
let shopSettingsMock = { userId: shopId, gstType: 'CGST_SGST', isGstEnabled: true };
let activeShopDiscountMock = {
  userId: shopId,
  discountType: 'percentage',
  discountValue: 0,
  isEnabled: false,
  startDate: null,
  endDate: null,
  applicabilityMode: 'ALL_PRODUCTS',
  applicableCategories: [],
  notes: '',
};
let seqCounter = 1;

function makeQuery(result) {
  return {
    populate() { return this; },
    sort() { return this; },
    select() { return this; },
    session() { return this; },
    lean() { return this; },
    async exec() { return typeof result === 'function' ? result() : result; },
    then(resolve, reject) { return this.exec().then(resolve, reject); },
  };
}

function cloneDoc(val) {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (val instanceof Date) return new Date(val.getTime());
  if (val instanceof mongoose.Types.ObjectId) return new mongoose.Types.ObjectId(val.toString());
  if (Array.isArray(val)) return val.map(cloneDoc);
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    out[k] = cloneDoc(v);
  }
  return out;
}

function wrapInvoiceDoc(plain) {
  if (!plain) return null;
  return {
    ...plain,
    toObject() {
      return cloneDoc(this);
    },
    async save() {
      const cloned = cloneDoc(this);
      delete cloned.toObject;
      delete cloned.save;
      invoiceStore.set(String(this._id), cloned);
      return wrapInvoiceDoc(cloned);
    },
  };
}

function resetStock() {
  productDocs = [
    {
      _id: prodAId,
      userId: shopId,
      name: 'Urea Gold',
      code: 'UR01',
      categoryId: { _id: catFertilizer, name: 'Fertilizers' },
      brandId: { name: 'IFFCO' },
      defaultUnitId: { shortName: 'Bag', allowDecimals: false },
      defaultSellingPrice: 2900,
      defaultPurchaseRate: 2000,
      discount: 10,
      discountType: 'Percentage',
      gstRate: 0,
      totalStock: 100,
    },
    {
      _id: prodBId,
      userId: shopId,
      name: 'Hybrid Cotton Seed',
      code: 'SD01',
      categoryId: { _id: catSeeds, name: 'Seeds' },
      brandId: { name: 'Kaveri' },
      defaultUnitId: { shortName: 'Pkt', allowDecimals: false },
      defaultSellingPrice: 1000,
      defaultPurchaseRate: 700,
      discount: 0,
      discountType: 'Percentage',
      gstRate: 18,
      totalStock: 100,
    },
    {
      _id: prodCId,
      userId: shopId,
      name: 'DAP 50Kg',
      code: 'DP01',
      categoryId: { _id: catFertilizer, name: 'Fertilizers' },
      brandId: { name: 'IFFCO' },
      defaultUnitId: { shortName: 'Bag', allowDecimals: true },
      defaultSellingPrice: 500,
      defaultPurchaseRate: 400,
      discount: 50,
      discountType: 'Amount',
      gstRate: 5,
      totalStock: 100,
    },
  ];
  batchDocs = [
    {
      _id: batchAId,
      userId: shopId,
      productId: prodAId,
      batchNumber: 'B-UREA-1',
      sellingPrice: 2900,
      purchaseRate: 2000,
      discount: 10,
      discountType: 'Percentage',
      gstRate: 0,
      isExplicitGstZero: true,
      currentStock: 100,
      isActive: true,
      isDeleted: false,
      createdAt: new Date('2026-01-01'),
    },
    {
      _id: batchBId,
      userId: shopId,
      productId: prodBId,
      batchNumber: 'B-SEED-1',
      sellingPrice: 1000,
      purchaseRate: 700,
      discount: 0,
      discountType: 'Percentage',
      isExplicitDiscountZero: true,
      gstRate: 18,
      currentStock: 100,
      isActive: true,
      isDeleted: false,
      createdAt: new Date('2026-01-01'),
    },
    {
      _id: batchCId,
      userId: shopId,
      productId: prodCId,
      batchNumber: 'B-DAP-1',
      sellingPrice: 500,
      purchaseRate: 400,
      discount: 50,
      discountType: 'Amount',
      gstRate: 5,
      currentStock: 100,
      isActive: true,
      isDeleted: false,
      createdAt: new Date('2026-01-01'),
    },
  ];
  invoiceStore.clear();
  stockLedgerLogs.length = 0;
}

/** Discount-only checks bill at 0 % GST, so their products and batches are set up at 0 %. */
function withoutGst() {
  for (const doc of [...productDocs, ...batchDocs]) doc.gstRate = 0;
}

before(() => {
  resetStock();

  stub(redisService, 'get', async () => null);
  stub(redisService, 'set', async () => true);
  stub(redisService, 'del', async () => true);
  stub(mongoose, 'startSession', async () => ({
    async withTransaction(cb) {
      return await cb(null);
    },
    async endSession() {},
  }));

  stub(ShopSettings, 'findOne', () => makeQuery(() => shopSettingsMock));
  stub(shopDiscountService, 'getShopDiscount', async () => activeShopDiscountMock);

  stub(Product, 'find', (filter = {}) => {
    const ids = filter._id?.$in ? new Set(filter._id.$in.map(String)) : null;
    const matched = productDocs.filter((p) => String(p.userId) === String(filter.userId) && (!ids || ids.has(String(p._id))));
    return makeQuery(cloneDoc(matched));
  });

  stub(Product, 'findOne', (filter = {}) => {
    const p = productDocs.find((doc) => String(doc._id) === String(filter._id) && String(doc.userId) === String(filter.userId));
    return makeQuery(p ? cloneDoc(p) : null);
  });

  stub(Product, 'findOneAndUpdate', (filter = {}, update = {}) => {
    const p = productDocs.find((doc) => {
      if (String(doc._id) !== String(filter._id) || String(doc.userId) !== String(filter.userId)) return false;
      if (filter.totalStock?.$gte !== undefined && doc.totalStock < filter.totalStock.$gte) return false;
      return true;
    });
    if (p && update.$inc?.totalStock !== undefined) {
      p.totalStock += update.$inc.totalStock;
    }
    return makeQuery(p ? cloneDoc(p) : null);
  });

  stub(Product, 'bulkWrite', async (ops = []) => {
    for (const op of ops) {
      const f = op.updateOne.filter;
      const p = productDocs.find((d) => String(d._id) === String(f._id) && String(d.userId) === String(f.userId));
      if (!p) continue;
      if (f.totalStock?.$gte !== undefined && p.totalStock < f.totalStock.$gte) return { matchedCount: 0, modifiedCount: 0 };
      p.totalStock += op.updateOne.update.$inc.totalStock;
    }
    return { matchedCount: ops.length, modifiedCount: ops.length };
  });

  stub(ProductBatch, 'find', (filter = {}) => {
    const ids = filter.productId?.$in ? new Set(filter.productId.$in.map(String)) : null;
    const matched = batchDocs.filter((b) => String(b.userId) === String(filter.userId) && (!ids || ids.has(String(b.productId))) && b.currentStock > 0);
    return makeQuery(cloneDoc(matched));
  });

  stub(ProductBatch, 'findOne', (filter = {}) => {
    const b = batchDocs.find((d) => String(d._id) === String(filter._id) && String(d.userId) === String(filter.userId));
    return makeQuery(b ? cloneDoc(b) : null);
  });

  stub(ProductBatch, 'findOneAndUpdate', (filter = {}, update = {}) => {
    const b = batchDocs.find((d) => {
      if (String(d._id) !== String(filter._id) || String(d.userId) !== String(filter.userId)) return false;
      if (filter.currentStock?.$gte !== undefined && d.currentStock < filter.currentStock.$gte) return false;
      return true;
    });
    if (b && update.$inc?.currentStock !== undefined) {
      b.currentStock += update.$inc.currentStock;
    }
    return makeQuery(b ? cloneDoc(b) : null);
  });

  stub(ProductBatch, 'updateOne', (filter = {}, update = {}) => {
    const b = batchDocs.find((d) => String(d._id) === String(filter._id) && String(d.userId) === String(filter.userId));
    if (b) {
      if (update.$inc?.currentStock !== undefined) b.currentStock += update.$inc.currentStock;
      if (update.$set?.isActive !== undefined) b.isActive = update.$set.isActive;
      if (update.$set?.currentStock !== undefined) b.currentStock = update.$set.currentStock;
    }
    return makeQuery({ modifiedCount: b ? 1 : 0 });
  });

  stub(ProductBatch, 'updateMany', (filter = {}, update = {}) => {
    const ids = filter._id?.$in ? new Set(filter._id.$in.map(String)) : null;
    for (const b of batchDocs) {
      if (ids && !ids.has(String(b._id))) continue;
      if (filter.currentStock?.$lte !== undefined && b.currentStock > filter.currentStock.$lte) continue;
      if (update.$set) Object.assign(b, update.$set);
    }
    return makeQuery({ modifiedCount: 1 });
  });

  stub(ProductBatch, 'bulkWrite', async (ops = []) => {
    for (const op of ops) {
      const f = op.updateOne.filter;
      const b = batchDocs.find((d) => String(d._id) === String(f._id) && String(d.userId) === String(f.userId));
      if (!b) continue;
      if (f.currentStock?.$gte !== undefined && b.currentStock < f.currentStock.$gte) return { matchedCount: 0, modifiedCount: 0 };
      b.currentStock += op.updateOne.update.$inc.currentStock;
    }
    return { matchedCount: ops.length, modifiedCount: ops.length };
  });

  stub(StockLedger, 'insertMany', async (entries = []) => {
    stockLedgerLogs.push(...entries);
    return entries;
  });

  stub(Customer, 'findOne', () => makeQuery(null));
  stub(Customer, 'updateOne', () => makeQuery({ modifiedCount: 0 }));
  stub(CustomerPayment, 'find', () => makeQuery([]));
  stub(CustomerPayment, 'updateOne', () => makeQuery({ modifiedCount: 0 }));
  stub(customerService, 'calculateCustomerBalance', async () => null);

  stub(SalesInvoice.prototype, 'save', async function saveStub() {
    const plain = this.toObject();
    plain.isStockDeducted = true;
    plain.isDeleted = false;
    invoiceStore.set(String(plain._id), plain);
    return this;
  });

  stub(SalesInvoice, 'findOne', (filter = {}) => {
    const found = [...invoiceStore.values()].find((doc) => {
      if (filter._id && String(doc._id) !== String(filter._id)) return false;
      if (filter.invoiceNumber && doc.invoiceNumber !== filter.invoiceNumber) return false;
      if (filter.userId && String(doc.userId) !== String(filter.userId)) return false;
      if (filter.returnedAmount?.$gt !== undefined && !(Number(doc.returnedAmount || 0) > filter.returnedAmount.$gt)) return false;
      return true;
    });
    return makeQuery(found ? wrapInvoiceDoc(found) : null);
  });

  stub(SalesInvoice, 'findOneAndUpdate', (filter = {}, update = {}, opts = {}) => {
    const found = [...invoiceStore.values()].find((doc) => {
      if (filter._id && String(doc._id) !== String(filter._id)) return false;
      if (filter.userId && String(doc.userId) !== String(filter.userId)) return false;
      if (filter.status?.$ne && doc.status === filter.status.$ne) return false;
      if (filter.isDeleted?.$ne !== undefined && doc.isDeleted === filter.isDeleted.$ne) return false;
      if (filter.$or) {
        const anyMatch = filter.$or.some((cond) => {
          if (cond.isDeleted !== undefined) return doc.isDeleted === cond.isDeleted;
          if (cond.status !== undefined) return doc.status === cond.status;
          if (cond.isStockDeducted?.$ne !== undefined) return doc.isStockDeducted !== cond.isStockDeducted.$ne;
          return false;
        });
        if (!anyMatch) return false;
      }
      return true;
    });
    if (!found) return makeQuery(null);
    const beforeDoc = cloneDoc(found);
    Object.assign(found, update.$set || {});
    invoiceStore.set(String(found._id), found);
    // Mongoose 9 code passes returnDocument; the older `new` option is still understood
    const returnsBefore = opts.returnDocument ? opts.returnDocument === 'before' : opts.new === false;
    return makeQuery(returnsBefore ? wrapInvoiceDoc(beforeDoc) : wrapInvoiceDoc(found));
  });
});

after(async () => {
  while (patches.length > 0) {
    const [obj, key, orig] = patches.pop();
    obj[key] = orig;
  }
  await disconnectRedis().catch(() => {});
});

async function runBackendInvoice(data) {
  seqCounter += 1;
  return await salesInvoiceService.calculateAndSaveInvoice(
    { customerName: 'Test Farmer', customerMobile: '9876543210', ...data },
    shopId,
    { session: null, getInvoiceNumber: async () => `INV-${String(seqCounter).padStart(4, '0')}` }
  );
}

test('backend and frontend billCalculation.js remain byte-for-byte identical', () => {
  assert.equal(read('../src/utils/billCalculation.js'), read('../../frontend/src/utils/billCalculation.js'));
});

test('1 & 4. Product discount 10% + Shop discount 15% exact screenshot example (2900 -> 290 -> 2610 -> 391.50 -> +0.50 -> 2219)', async () => {
  resetStock();
  activeShopDiscountMock = {
    userId: shopId,
    discountType: 'percentage',
    discountValue: 15,
    isEnabled: true,
    startDate: null,
    endDate: null,
    applicabilityMode: 'ALL_PRODUCTS',
    applicableCategories: [],
  };

  // Frontend calculation
  const screen = calculateInvoiceTotals({
    items: [{ id: String(prodAId), categoryId: String(catFertilizer), qty: 1, price: 2900, discVal: 10, discType: 'Percentage', gstRate: 0 }],
    shopDiscountData: activeShopDiscountMock,
    isGstEnabled: true,
    gstType: 'CGST_SGST',
  });

  assert.equal(screen.grossSubtotal, 2900);
  assert.equal(screen.productDiscountTotal, 290);
  assert.equal(screen.netAfterProductDiscount, 2610);
  assert.equal(screen.billDiscountAmount, 391.5);
  assert.equal(screen.shopDiscountAmount, 391.5);
  assert.equal(screen.totalDiscount, 681.5);
  assert.equal(screen.taxableSubtotal, 2218.5);
  assert.equal(screen.gstTotal, 0);
  assert.equal(screen.roundOff, 0.5);
  assert.equal(screen.grandTotal, 2219);
  assert.equal(screen.activeBillDiscount.source, 'shop');

  // Backend independent calculation even if client sends tampered or omitted billDiscountAmount
  const { invoice } = await runBackendInvoice({
    items: [{ productId: String(prodAId), qty: 1, price: 2900, discVal: 10, discType: 'Percentage', gstRate: 0 }],
    billDiscountSource: 'shop',
    billDiscountAmount: 999, // tampered value must be ignored by backend
    paidAmount: 2219,
  });

  assert.equal(invoice.subtotal, 2900);
  assert.equal(invoice.productDiscountAmount, 290);
  assert.equal(invoice.billDiscountAmount, 391.5);
  assert.equal(invoice.shopDiscountAmount, 391.5);
  assert.equal(invoice.billDiscountSource, 'shop');
  assert.equal(invoice.discountAmount, 681.5);
  assert.equal(invoice.taxableAmount, 2218.5);
  assert.equal(invoice.taxAmount, 0);
  assert.equal(invoice.roundOff, 0.5);
  assert.equal(invoice.totalAmount, 2219);
  assert.equal(invoice.grandTotal, 2219);
  assert.equal(invoice.items[0].unitPrice, 2900);
  assert.equal(invoice.items[0].discountAmount, 290);
  assert.equal(invoice.items[0].billDiscountAmount, 391.5);

  // Customer ledger uses exact final invoice total (2219)
  const ledger = settleCustomerAccount({ customer: {}, invoices: [invoice.toObject()], payments: [] });
  assert.equal(ledger.totalPurchases, 2219);
  assert.equal(ledger.totalInvoiceDue, 0);
  assert.equal(ledger.totalInvoicePaid, 2219);
  assert.equal(ledger.outstandingBalance, 0);
});

test('2 & 10. Product discount only vs Shop discount only vs Disabled discount', async () => {
  resetStock();

  // Product discount only (shop discount disabled)
  activeShopDiscountMock = { ...activeShopDiscountMock, isEnabled: false, discountValue: 15 };
  const prodOnly = calculateInvoiceTotals({
    items: [{ id: String(prodAId), qty: 1, price: 2900, discVal: 10, discType: 'Percentage', gstRate: 0 }],
    shopDiscountData: activeShopDiscountMock,
  });
  assert.deepEqual([prodOnly.productDiscountTotal, prodOnly.billDiscountAmount, prodOnly.grandTotal], [290, 0, 2610]);

  const { invoice: backendProdOnly } = await runBackendInvoice({
    items: [{ productId: String(prodAId), qty: 1, price: 2900, discVal: 10, discType: 'Percentage', gstRate: 0 }],
    billDiscountSource: 'shop',
    billDiscountAmount: 500, // client tried applying disabled shop discount -> rejected cleanly to 0
    paidAmount: 2610,
  });
  assert.equal(backendProdOnly.billDiscountAmount, 0);
  assert.equal(backendProdOnly.totalAmount, 2610);

  // Shop discount only (0% product discount)
  activeShopDiscountMock = { ...activeShopDiscountMock, isEnabled: true, discountType: 'percentage', discountValue: 15 };
  const shopOnly = calculateInvoiceTotals({
    items: [{ id: String(prodBId), qty: 1, price: 1000, discVal: 0, discType: 'Percentage', gstRate: 0 }],
    shopDiscountData: activeShopDiscountMock,
  });
  assert.deepEqual([shopOnly.productDiscountTotal, shopOnly.billDiscountAmount, shopOnly.grandTotal], [0, 150, 850]);
});

test('5 & 6. Fixed product discount + percentage shop discount, and multiple products with different discount percentages', async () => {
  resetStock();
  withoutGst();
  activeShopDiscountMock = {
    userId: shopId,
    isEnabled: true,
    discountType: 'percentage',
    discountValue: 10,
    applicabilityMode: 'ALL_PRODUCTS',
    applicableCategories: [],
  };

  // DAP: qty 2 * 500 = 1000 gross, Rs 50/unit off = 100 product disc -> 900 net
  // Urea: qty 1 * 1000 = 1000 gross, 20% off = 200 product disc -> 800 net
  // Total Net after product disc = 1700; 10% shop discount = 170 (90 on DAP, 80 on Urea); Taxable = 1530
  const lines = [
    { id: String(prodCId), categoryId: String(catFertilizer), qty: 2, price: 500, discVal: 50, discType: 'Amount', gstRate: 0 },
    { id: String(prodAId), categoryId: String(catFertilizer), qty: 1, price: 1000, discVal: 20, discType: 'Percentage', gstRate: 0 },
  ];
  const screen = calculateInvoiceTotals({ items: lines, shopDiscountData: activeShopDiscountMock });
  assert.equal(screen.grossSubtotal, 2000);
  assert.equal(screen.productDiscountTotal, 300);
  assert.equal(screen.netAfterProductDiscount, 1700);
  assert.equal(screen.billDiscountAmount, 170);
  assert.equal(screen.grandTotal, 1530);

  const { invoice } = await runBackendInvoice({
    items: [
      { productId: String(prodCId), qty: 2, price: 500, priceEdited: true, discVal: 50, discType: 'Amount', gstRate: 0 },
      { productId: String(prodAId), qty: 1, price: 1000, priceEdited: true, discVal: 20, discType: 'Percentage', gstRate: 0 },
    ],
    paidAmount: 1530,
  });
  assert.equal(invoice.productDiscountAmount, 300);
  assert.equal(invoice.billDiscountAmount, 170);
  assert.equal(invoice.totalAmount, 1530);
});

test('7. Applicability modes: Selected Categories and Exclude Products Already Having Product Discount', async () => {
  resetStock();
  withoutGst();

  // Case A: SELECTED_CATEGORIES = [catSeeds] -> Only prodBId gets 15% shop discount
  activeShopDiscountMock = {
    userId: shopId,
    isEnabled: true,
    discountType: 'percentage',
    discountValue: 15,
    applicabilityMode: SHOP_DISCOUNT_APPLICABILITY.SELECTED_CATEGORIES,
    applicableCategories: [String(catSeeds)],
  };

  const screenCat = calculateInvoiceTotals({
    items: [
      { id: String(prodAId), categoryId: String(catFertilizer), qty: 1, price: 2900, discVal: 10, discType: 'Percentage', gstRate: 0 }, // excluded (Fertilizer), net = 2610
      { id: String(prodBId), categoryId: String(catSeeds), qty: 1, price: 1000, discVal: 0, discType: 'Percentage', gstRate: 0 }, // eligible (Seeds), 15% of 1000 = 150
    ],
    shopDiscountData: activeShopDiscountMock,
  });

  assert.equal(screenCat.productDiscountTotal, 290);
  assert.equal(screenCat.billDiscountAmount, 150);
  assert.equal(screenCat.shopDiscountInfo.eligibleItemsCount, 1);
  assert.equal(screenCat.shopDiscountInfo.excludedItemsCount, 1);
  assert.equal(screenCat.items[0].billDiscountAmount, 0);
  assert.equal(screenCat.items[1].billDiscountAmount, 150);
  assert.equal(screenCat.grandTotal, 3460);

  const { invoice: catInv } = await runBackendInvoice({
    items: [
      { productId: String(prodAId), qty: 1, price: 2900, discVal: 10, discType: 'Percentage', gstRate: 0 },
      { productId: String(prodBId), qty: 1, price: 1000, discVal: 0, discType: 'Percentage', gstRate: 0 },
    ],
    paidAmount: 3460,
  });
  assert.equal(catInv.billDiscountAmount, 150);
  assert.equal(catInv.items[0].shopDiscountEligible, false);
  assert.equal(catInv.items[0].billDiscountAmount, 0);
  assert.equal(catInv.items[1].shopDiscountEligible, true);
  assert.equal(catInv.items[1].billDiscountAmount, 150);
  assert.equal(catInv.totalAmount, 3460);

  // Case B: EXCLUDE_PRODUCT_DISCOUNT -> Item with 10% product discount gets 0 shop discount; item with 0% gets 15%
  activeShopDiscountMock = {
    ...activeShopDiscountMock,
    applicabilityMode: SHOP_DISCOUNT_APPLICABILITY.EXCLUDE_PRODUCT_DISCOUNT,
    applicableCategories: [],
  };

  const screenExcl = calculateInvoiceTotals({
    items: [
      { id: String(prodAId), categoryId: String(catFertilizer), qty: 1, price: 2000, discVal: 10, discType: 'Percentage', gstRate: 0 }, // net 1800, excluded
      { id: String(prodBId), categoryId: String(catSeeds), qty: 1, price: 1000, discVal: 0, discType: 'Percentage', gstRate: 0 }, // net 1000, 15% = 150
    ],
    shopDiscountData: activeShopDiscountMock,
  });
  assert.equal(screenExcl.productDiscountTotal, 200);
  assert.equal(screenExcl.billDiscountAmount, 150);
  assert.equal(screenExcl.grandTotal, 2650);
});

test('8 & 9. GST (CGST+SGST & IGST) vs Zero-GST, Decimal amounts, Final-only Round Off, and Negative prevention', () => {
  const shopDisc = {
    isEnabled: true,
    discountType: 'percentage',
    discountValue: 15,
    applicabilityMode: 'ALL_PRODUCTS',
  };

  // CGST+SGST 18% after sequential product discount (10%) + shop discount (15%)
  // 2000 -> -200 (10%) = 1800 net -> -270 (15%) = 1530 taxable -> 18% GST = 275.40 (CGST 137.70 + SGST 137.70)
  // Exact total = 1805.40 -> Round Off = -0.40 -> Grand Total = 1805
  const gstBill = calculateBillWithShopDiscount({
    lines: [{ quantity: 2, unitPrice: 1000, discountType: 'Percentage', discountValue: 10, gstRate: 18 }],
    shopDiscount: shopDisc,
    gstType: 'CGST_SGST',
  });
  assert.equal(gstBill.taxableAmount, 1530);
  assert.equal(gstBill.cgstAmount, 137.7);
  assert.equal(gstBill.sgstAmount, 137.7);
  assert.equal(gstBill.gstAmount, 275.4);
  assert.equal(gstBill.totalBeforeRoundOff, 1805.4);
  assert.equal(gstBill.roundOff, -0.4);
  assert.equal(gstBill.grandTotal, 1805);

  // IGST 18%
  const igstBill = calculateBillWithShopDiscount({
    lines: [{ quantity: 2, unitPrice: 1000, discountType: 'Percentage', discountValue: 10, gstRate: 18 }],
    shopDiscount: shopDisc,
    gstType: 'IGST',
  });
  assert.equal(igstBill.igstAmount, 275.4);
  assert.equal(igstBill.cgstAmount, 0);
  assert.equal(igstBill.grandTotal, 1805);

  // Oversized fixed shop discount Rs 5000 on Rs 500 item never produces negative total
  const cappedBill = calculateBillWithShopDiscount({
    lines: [{ quantity: 1, unitPrice: 500, discountType: 'Amount', discountValue: 100, gstRate: 18 }],
    shopDiscount: { isEnabled: true, discountType: 'amount', discountValue: 5000 },
    gstType: 'CGST_SGST',
  });
  assert.equal(cappedBill.billDiscountAmount, 400);
  assert.equal(cappedBill.taxableAmount, 0);
  assert.equal(cappedBill.grandTotal, 0);

  // Invariants check across paise
  const sumLines = gstBill.lines.reduce((s, l) => s + toPaise(l.lineTotal), 0);
  assert.equal(sumLines + toPaise(gstBill.roundOff), toPaise(gstBill.grandTotal));
});

test('11. Invalid or expired shop discount never applies on frontend or backend', async () => {
  resetStock();

  // Expired endDate
  const expiredShopDiscount = {
    userId: shopId,
    isEnabled: true,
    discountType: 'percentage',
    discountValue: 15,
    startDate: new Date('2025-01-01T00:00:00.000+05:30'),
    endDate: new Date('2025-01-31T23:59:59.999+05:30'),
    applicabilityMode: 'ALL_PRODUCTS',
  };
  assert.equal(isShopDiscountActive(expiredShopDiscount, new Date('2026-04-10T10:00:00.000+05:30')), false);

  // Future startDate
  const futureShopDiscount = {
    userId: shopId,
    isEnabled: true,
    discountType: 'percentage',
    discountValue: 15,
    startDate: new Date('2027-01-01T00:00:00.000+05:30'),
    endDate: null,
  };
  assert.equal(isShopDiscountActive(futureShopDiscount, new Date('2026-04-10T10:00:00.000+05:30')), false);

  // Malformed date fails closed
  assert.equal(isShopDiscountActive({ isEnabled: true, discountValue: 15, endDate: 'bad-date' }), false);

  // Backend refuses to apply expired discount even if client asks for billDiscountSource: 'shop'
  activeShopDiscountMock = expiredShopDiscount;
  const { invoice } = await runBackendInvoice({
    date: '2026-04-10T10:00:00.000+05:30',
    items: [{ productId: String(prodAId), qty: 1, price: 2900, discVal: 10, discType: 'Percentage', gstRate: 0 }],
    billDiscountSource: 'shop',
    billDiscountAmount: 391.5,
    paidAmount: 2610,
  });
  assert.equal(invoice.shopDiscountAmount, 0);
  assert.equal(invoice.billDiscountAmount, 0);
  assert.equal(invoice.totalAmount, 2610);
});

test('12. Invoice cancellation and restoration preserve product + shop discounts, totals, and stock integrity', async () => {
  resetStock();
  activeShopDiscountMock = {
    userId: shopId,
    isEnabled: true,
    discountType: 'percentage',
    discountValue: 15,
    applicabilityMode: 'ALL_PRODUCTS',
    applicableCategories: [],
  };

  const { invoice } = await runBackendInvoice({
    items: [{ productId: String(prodAId), qty: 1, price: 2900, discVal: 10, discType: 'Percentage', gstRate: 0 }],
    billDiscountSource: 'shop',
    paidAmount: 2219,
  });

  const prodAfterSale = productDocs.find((p) => String(p._id) === String(prodAId));
  assert.equal(prodAfterSale.totalStock, 99);
  assert.equal(invoice.totalAmount, 2219);
  assert.equal(invoice.shopDiscountAmount, 391.5);
  assert.equal(invoice.productDiscountAmount, 290);

  // Cancel invoice -> stock returns to 100
  const cancelRes = await salesInvoiceService.cancelInvoice(String(invoice._id), shopId, 'Wrong billing entry');
  assert.equal(cancelRes.success, true);
  assert.equal(prodAfterSale.totalStock, 100);
  assert.equal(invoiceStore.get(String(invoice._id)).status, 'Cancelled');
  assert.equal(invoiceStore.get(String(invoice._id)).isDeleted, true);

  // Restore invoice -> stock returns to 99, discounts and final total remain identical!
  const restoreRes = await salesInvoiceService.restoreInvoice(String(invoice._id), shopId);
  assert.equal(restoreRes.success, true);
  assert.equal(prodAfterSale.totalStock, 99);
  const restored = restoreRes.invoice;
  assert.equal(restored.productDiscountAmount, 290);
  assert.equal(restored.billDiscountAmount, 391.5);
  assert.equal(restored.shopDiscountAmount, 391.5);
  assert.equal(restored.roundOff, 0.5);
  assert.equal(restored.totalAmount, 2219);
  assert.equal(restored.status, 'Paid');

  // Metadata edit (notes/customerName) leaves discount breakdown & total unchanged
  const updated = await salesInvoiceService.updateInvoice(
    String(invoice._id),
    { notes: 'Verified metadata update' },
    shopId
  );
  assert.equal(updated.notes, 'Verified metadata update');
  assert.equal(updated.productDiscountAmount, 290);
  assert.equal(updated.billDiscountAmount, 391.5);
  assert.equal(updated.totalAmount, 2219);

  // Ensure StockLedger has SALE, INVOICE_CANCEL_REVERSAL, INVOICE_RESTORE_DEDUCTION entries
  const types = stockLedgerLogs.map((l) => l.transactionType);
  assert.ok(types.includes('SALE'));
  assert.ok(types.includes('INVOICE_CANCEL_REVERSAL'));
  assert.ok(types.includes('INVOICE_RESTORE_DEDUCTION'));
});
