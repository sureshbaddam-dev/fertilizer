// The price on a product card must be the price the bill charges. The card uses the website's
// getSalePrice() on the product list the server sends; these tests compare it with the bill itself.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';
import { getSalePrice } from '../../frontend/src/utils/productPrice.js';

const { salesInvoiceService } = await import('../src/modules/sales/services/salesInvoice.service.js');
const { productService } = await import('../src/modules/products/services/product.service.js');
const model = (name) => mongoose.model(name);
let shop;
before(async () => { await connectTestDb(); shop = await createShop('Price consistency'); });
after(closeTestDb);

const DAY = 24 * 60 * 60 * 1000;
const inDays = (n) => new Date(Date.now() + n * DAY);
// A purchase makes one batch; its price, expiry and age are then set directly
const addBatch = async (product, quantity, set) => {
  const { purchase } = await shop.buy(product, quantity, { item: { sellingPrice: set.sellingPrice } });
  await model('ProductBatch').collection.updateOne({ purchaseId: purchase._id, productId: product._id }, { $set: set });
  return model('ProductBatch').findOne({ purchaseId: purchase._id, productId: product._id }).lean();
};
const line = (product, extra = {}) => ({ productId: String(product._id), qty: 1, ...extra });

// Every place that shows a price before the product is on a bill, and the bill itself
const pricesFor = async (product) => {
  const id = String(product._id);
  const inList = (await productService.getAllProducts({}, shop.userId)).products.find((p) => String(p._id) === id);
  const inSearch = (await productService.getTopSellingProducts({}, shop.userId)).products.find((p) => String(p._id) === id);
  const details = await productService.getProductById(id, shop.userId);
  const detail = details.product || details;
  const preview = (await salesInvoiceService.previewInvoice({ items: [line(product)] }, shop.userId)).items[0];
  return {
    card: getSalePrice(JSON.parse(JSON.stringify(inList))),
    search: getSalePrice(JSON.parse(JSON.stringify(inSearch))),
    productsPage: inList.currentSellingPrice,
    detailsPage: detail.currentSellingPrice,
    detailsBatch: detail.currentActiveBatch?.batchNumber,
    bill: preview.unitPrice,
    billBatch: preview.batchNumber,
  };
};
const assertAllEqual = (p, price, batchNumber) => {
  assert.deepEqual(
    [p.card.price, p.search.price, p.productsPage, p.detailsPage, p.bill],
    [price, price, price, price, price]
  );
  assert.deepEqual([p.card.batchNumber, p.search.batchNumber, p.detailsBatch, p.billBatch], [batchNumber, batchNumber, batchNumber, batchNumber]);
};

test('reported case: default price 270, stock batch price 390: the card shows 390, as billed', async () => {
  const urea = await shop.product('Urea 45kg', { defaultSellingPrice: 270, gstRate: 5 });
  const batch = await addBatch(urea, 200, { sellingPrice: 390 });
  const p = await pricesFor(urea);
  assertAllEqual(p, 390, batch.batchNumber);

  const { invoice } = await salesInvoiceService.createInvoice({ customerName: 'G', customerMobile: '9', paidAmount: 0, items: [line(urea, { qty: 2 })] }, shop.userId);
  assert.deepEqual([invoice.items[0].unitPrice, invoice.taxableAmount, invoice.taxAmount ?? invoice.gstAmount, invoice.totalAmount], [390, 780, 39, 819]);
  assert.equal((await model('Product').findById(urea._id)).defaultSellingPrice, 270, 'the default price itself is not changed');
});

test('several batches: the one that expires first sets the price, not the one bought first', async () => {
  const dap = await shop.product('DAP', { defaultSellingPrice: 1350 });
  await addBatch(dap, 10, { sellingPrice: 1400, expiryDate: inDays(300), createdAt: inDays(-20) });
  const soon = await addBatch(dap, 10, { sellingPrice: 1290.5, expiryDate: inDays(30), createdAt: inDays(-1) });
  assertAllEqual(await pricesFor(dap), 1290.5, soon.batchNumber);
});

test('an expired batch never sets the price', async () => {
  const p = await shop.product('Pesticide', { defaultSellingPrice: 450 });
  await addBatch(p, 10, { sellingPrice: 400, expiryDate: inDays(-5), createdAt: inDays(-50) });
  const good = await addBatch(p, 10, { sellingPrice: 480, expiryDate: inDays(90) });
  assertAllEqual(await pricesFor(p), 480, good.batchNumber);
});

test('the price follows the stock: after the first batch is sold out, card and bill both move to the next', async () => {
  const p = await shop.product('Potash', { defaultSellingPrice: 100 });
  const first = await addBatch(p, 3, { sellingPrice: 110, expiryDate: inDays(20) });
  const second = await addBatch(p, 5, { sellingPrice: 125, expiryDate: inDays(200) });
  assertAllEqual(await pricesFor(p), 110, first.batchNumber);

  // 4 units cross the batches: 3 at 110 and 1 at 125, as separate lines with their own batch
  const { invoice } = await salesInvoiceService.createInvoice({ customerName: 'G', customerMobile: '9', paidAmount: 0, items: [line(p, { qty: 4, gstRate: 0 })] }, shop.userId);
  assert.deepEqual(invoice.items.map((i) => [i.batchNumber, i.quantity, i.unitPrice]), [[first.batchNumber, 3, 110], [second.batchNumber, 1, 125]]);
  assert.equal(invoice.totalAmount, 455);
  assertAllEqual(await pricesFor(p), 125, second.batchNumber);
});

test('GST and discount are worked out on the batch price; the batch discount wins over the product discount', async () => {
  const p = await shop.product('Zinc', { defaultSellingPrice: 200, gstRate: 18, discount: 5, discountType: 'Percentage' });
  await addBatch(p, 10, { sellingPrice: 250, discount: 10, discountType: 'Percentage', gstRate: 12 });
  const { invoice } = await salesInvoiceService.createInvoice({ customerName: 'G', customerMobile: '9', paidAmount: 0, items: [line(p, { qty: 2, gstRate: 12 })] }, shop.userId);
  const i = invoice.items[0];
  assert.deepEqual([i.unitPrice, i.discountAmount, i.taxableAmount, i.gstAmount, invoice.totalAmount], [250, 50, 450, 54, 504]);
});

test('a product without batches uses its default price', () => {
  assert.deepEqual(getSalePrice({ defaultSellingPrice: 270 }), { price: 270, batch: null, batchNumber: '' });
  assert.equal(getSalePrice({ defaultSellingPrice: 270, batches: [{ currentStock: 5, sellingPrice: 0, batchNumber: 'B1' }] }).price, 270, 'batch without its own price');
  assert.equal(getSalePrice(null).price, 0);
});

test('saved bills keep their price when batch or default prices change later', async () => {
  const p = await shop.product('Old bill', { defaultSellingPrice: 270, gstRate: 5 });
  const batch = await addBatch(p, 10, { sellingPrice: 390 });
  const { invoice } = await salesInvoiceService.createInvoice({ customerName: 'G', customerMobile: '9', paidAmount: 0, items: [line(p, { gstRate: 5 })] }, shop.userId);
  const before = await model('SalesInvoice').findById(invoice._id).lean();
  await productService.updateProduct(String(p._id), { selectedBatchId: String(batch._id), sellingPrice: 500 }, shop.userId);
  assertAllEqual(await pricesFor(p), 500, batch.batchNumber);
  const after = await model('SalesInvoice').findById(invoice._id).lean();
  assert.deepEqual(after.items, before.items);
  assert.deepEqual([after.totalAmount, after.items[0].unitPrice], [before.totalAmount, 390]);
});
