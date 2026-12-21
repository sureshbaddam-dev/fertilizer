import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';

const { salesInvoiceService } = await import('../src/modules/sales/services/salesInvoice.service.js');
const { productService } = await import('../src/modules/products/services/product.service.js');
const model = (name) => mongoose.model(name);
let shop;
before(async () => { await connectTestDb(); shop = await createShop('Prices'); });
after(closeTestDb);

const save = (items) => salesInvoiceService.createInvoice({ customerName: 'G', customerMobile: '9', items, paidAmount: 0 }, shop.userId);

test('a price typed by the cashier is billed as typed, including 0; otherwise the batch price', async () => {
  const p = await shop.product('Urea', { defaultSellingPrice: 300 });
  await shop.buy(p, 50, { item: { sellingPrice: 266 } });
  const line = (extra) => ({ productId: String(p._id), qty: 2, gstRate: 0, ...extra });

  assert.equal((await save([line({})])).invoice.items[0].unitPrice, 266, 'batch price when nothing typed');
  assert.equal((await save([line({ price: 250, priceEdited: true })])).invoice.items[0].unitPrice, 250);
  const free = (await save([line({ price: 0, priceEdited: true })])).invoice;
  assert.deepEqual([free.items[0].unitPrice, free.totalAmount], [0, 0], 'a free item is not charged at the normal price');

  const preview = await salesInvoiceService.previewInvoice({ items: [line({ price: 250, priceEdited: true })] }, shop.userId);
  assert.equal(preview.items[0].unitPrice, 250, 'the preview keeps the typed price');
  assert.equal((await salesInvoiceService.previewInvoice({ items: [line({ price: 999 })] }, shop.userId)).items[0].unitPrice, 266, 'an untyped price from the screen does not replace the batch price');
});

test('editing prices in the product drawer changes the selected batch only, never past purchase bills', async () => {
  const p = await shop.product('DAP', { defaultSellingPrice: 1350 });
  const { purchase } = await shop.buy(p, 10, { item: { purchaseRate: 1200, sellingPrice: 1350 } });
  const batch = await model('ProductBatch').findOne({ purchaseId: purchase._id });
  await productService.updateProduct(String(p._id), {
    selectedBatchId: String(batch._id), sellingPrice: 1400.5, purchaseRate: 1210, batchDiscount: 2, batchDiscountType: 'Percentage',
  }, shop.userId);
  const updated = await model('ProductBatch').findById(batch._id);
  assert.deepEqual([updated.sellingPrice, updated.purchaseRate, updated.discount], [1400.5, 1210, 2]);
  const item = await model('PurchaseItem').findOne({ purchaseId: purchase._id });
  assert.deepEqual([item.purchaseRate, item.sellingPrice], [1200, 1350], 'the supplier bill stays as recorded');
  assert.equal((await model('StockLedger').findOne({ referenceId: purchase._id })).purchaseRate, 1200);
  assert.equal((await save([{ productId: String(p._id), qty: 1, gstRate: 0 }])).invoice.items[0].unitPrice, 1400.5);

  const other = await shop.product('Other');
  const otherShop = await createShop('Other shop');
  const foreignProduct = await otherShop.product('X');
  const { purchase: fp } = await otherShop.buy(foreignProduct, 1);
  const foreignBatch = await model('ProductBatch').findOne({ purchaseId: fp._id });
  await assert.rejects(productService.updateProduct(String(other._id), { selectedBatchId: String(foreignBatch._id), sellingPrice: 1 }, shop.userId), /does not belong/);
});

test('sale quantities: whole units unless the unit allows decimals; below 1 works for such units', async () => {
  const bags = await shop.product('Bags');
  await shop.buy(bags, 10);
  await assert.rejects(save([{ productId: String(bags._id), qty: 2.5, gstRate: 0 }]), /sold in whole Bag/);
  const kgShop = await createShop('Kg');
  await model('Unit').updateOne({ _id: kgShop.unit._id }, { allowDecimals: true });
  const loose = await kgShop.product('Loose seed');
  await kgShop.buy(loose, 10);
  const bill = await kgShop.sell(loose, 0.5);
  assert.deepEqual([bill.items[0].quantity, bill.totalAmount], [0.5, 50]);
  assert.equal((await model('Product').findById(loose._id)).totalStock, 9.5);
});

test('a product without batches keeps the drawer prices as its default price', async () => {
  const p = await shop.product('Legacy', { defaultSellingPrice: 100 });
  await productService.updateProduct(String(p._id), { sellingPrice: 120.75 }, shop.userId);
  assert.equal((await model('Product').findById(p._id)).defaultSellingPrice, 120.75);
});
