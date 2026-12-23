import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop, setProductGst } from './helpers/fixtures.mjs';
import { calculateInvoiceTotals, formatItemDiscount } from '../../frontend/src/utils/pricing.js';

const { salesInvoiceService } = await import('../src/modules/sales/services/salesInvoice.service.js');
const { customerService } = await import('../src/modules/customers/services/customer.service.js');

let shop;
const products = [];

/** Same calculation and same request body as the billing screen (BillingDrawer.jsx). */
const bill = async (lines, { billDiscount = '', billType = 'amount', paid = 'full', customer } = {}) => {
  const screen = calculateInvoiceTotals({
    items: lines.map((l, i) => ({ id: String(products[i]._id), qty: l.qty, price: l.price, discVal: l.disc || 0, discType: l.type || 'Amount', gstRate: l.gst || 0 })),
    manualDiscountValue: billDiscount,
    manualDiscountType: billType,
  });
  // Each product carries the GST rate it is billed at, as in a shop's product master
  for (const [i, l] of lines.entries()) await setProductGst(products[i], l.gst || 0);
  const { invoice } = await salesInvoiceService.createInvoice({
    customerId: customer?._id, customerName: customer?.name || 'Walk-in', customerMobile: customer?.mobile || '9000000000',
    customerType: customer ? 'ADDED' : 'GENERAL',
    items: screen.items.map((it) => ({
      productId: it.id, qty: it.qty, price: it.price, gstRate: it.gstRate, taxableAmount: it.taxableAmount,
      discount: it.discVal || 0, discountType: it.discType, discountPct: it.discountPct || 0, discountAmount: it.discountAmount || 0,
    })),
    discountAmount: screen.totalDiscount, billDiscountAmount: screen.billDiscountAmount, totalAmount: screen.grandTotal,
    paidAmount: paid === 'full' ? screen.grandTotal : paid,
  }, shop.userId);
  const saved = await mongoose.model('SalesInvoice').findById(invoice._id).lean();
  return { screen, saved };
};
const assertSame = ({ screen, saved }, label = '') => {
  assert.equal(saved.totalAmount, screen.grandTotal, `total ${label}`);
  assert.equal(saved.discountAmount, screen.totalDiscount, `discount ${label}`);
  assert.equal(saved.taxAmount, screen.gstTotal, `GST ${label}`);
  assert.equal(saved.billDiscountAmount, screen.billDiscountAmount, `bill discount ${label}`);
  assert.deepEqual(saved.items.map((i) => i.discountAmount), screen.items.map((i) => i.discountAmount), `line discounts ${label}`);
  assert.deepEqual(saved.items.map((i) => i.lineTotal), screen.items.map((i) => i.lineTotal), `line totals ${label}`);
};

before(async () => {
  await connectTestDb();
  shop = await createShop('Discounts');
  for (let i = 0; i < 4; i += 1) {
    products.push(await shop.product(`P${i}`));
    await shop.buy(products[i], 100000);
  }
});
after(closeTestDb);

test('2 x Rs 45 with Rs 10 off each is Rs 70 on screen, in the database and collected', async () => {
  const result = await bill([{ qty: 2, price: 45, disc: 10 }]);
  assertSame(result);
  const { saved } = result;
  assert.deepEqual([saved.totalAmount, saved.paidAmount, saved.dueAmount, saved.status], [70, 70, 0, 'Paid']);
  assert.deepEqual([saved.items[0].discount, saved.items[0].discountType, saved.items[0].discountAmount], [10, 'Amount', 20]);
  assert.equal(formatItemDiscount(saved.items[0], saved.items[0].discountAmount), 'Rs. 20');
});

test('customer due follows the discounted total', async () => {
  const customer = await shop.customer('Farmer');
  const { saved } = await bill([{ qty: 2, price: 45, disc: 10 }], { customer, paid: 30 });
  assert.deepEqual([saved.totalAmount, saved.dueAmount, saved.status], [70, 40, 'Partial']);
  assert.equal((await customerService.getCustomerById(customer._id, shop.userId)).customer.outstandingBalance, 40);
});

test('worked examples', async () => {
  const cases = [
    ['several products', [{ qty: 2, price: 45, disc: 10 }, { qty: 3, price: 100, disc: 5 }, { qty: 1, price: 250, disc: 0 }], {}, 605],
    ['decimal price and discount', [{ qty: 4, price: 99.5, disc: 2.25 }], {}, 389],
    ['zero discount', [{ qty: 2, price: 45, disc: 0 }], {}, 90],
    ['discount equal to the price', [{ qty: 2, price: 45, disc: 45 }], {}, 0],
    ['negative discount is ignored', [{ qty: 2, price: 45, disc: -10 }], {}, 90],
    ['percentage', [{ qty: 2, price: 45, disc: 10, type: 'Percentage' }], {}, 81],
    ['rupee line + percentage line + bill discount', [{ qty: 2, price: 45, disc: 10 }, { qty: 1, price: 100, disc: 10, type: 'Percentage' }], { billDiscount: 10 }, 150],
    ['rupee line + percentage bill discount', [{ qty: 10, price: 100, disc: 10 }], { billDiscount: 10, billType: 'percentage' }, 810],
    ['bill discount larger than the bill', [{ qty: 2, price: 45, disc: 10 }], { billDiscount: 500 }, 0],
    ['rupee discount with 18% GST', [{ qty: 2, price: 500, disc: 50, gst: 18 }], {}, 1062],
  ];
  for (const [label, lines, options, expected] of cases) {
    const result = await bill(lines, options);
    assertSame(result, label);
    assert.equal(result.saved.totalAmount, expected, label);
  }
});

test('600 random bills: screen, server and stored lines always agree', async () => {
  let seed = 11;
  const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  for (let n = 0; n < 600; n += 1) {
    const lines = Array.from({ length: pick([1, 1, 2, 3, 4]) }, () => ({
      qty: pick([1, 2, 3, 5, 10]), price: pick([45, 60, 99.5, 266.5, 450, 1350.75]), disc: pick([0, 2, 5, 10, 12.5, 40]),
      type: pick(['Amount', 'Amount', 'Percentage']), gst: pick([0, 5, 12, 18]),
    }));
    const options = { billDiscount: pick(['', '', 10, 25]), billType: pick(['amount', 'percentage']), paid: pick(['full', 0]) };
    assertSame(await bill(lines, options), JSON.stringify({ lines, options }));
  }
});

test('requests from outside cannot discount more than the bill', async () => {
  await setProductGst(products[0], 0);
  const create = (body) => salesInvoiceService.createInvoice({ customerName: 'X', customerMobile: '9', ...body }, shop.userId);
  const items = [{ productId: String(products[0]._id), qty: 2, price: 45, gstRate: 0, discount: 10, discountType: 'Amount' }];
  const { invoice } = await create({ items, discountAmount: 999999 });
  assert.deepEqual([invoice.totalAmount, invoice.discountAmount], [0, 90]);
  assert.equal((await create({ items })).invoice.totalAmount, 70);
  await assert.rejects(create({ items: [{ ...items[0], discount: 200, discountPct: 200, discountType: 'Percentage' }] }), /cannot exceed 100%/);
  // Older apps that send only a percentage together with type Amount
  const old = [{ ...items[0], discount: undefined, discountPct: 10 }];
  assert.equal((await create({ items: old })).invoice.totalAmount, 81);
});

test('a product with a fixed discount gets it from the preview and the saved bill alike', async () => {
  const product = await shop.product('Fixed', { discount: 10, discountType: 'Amount' });
  await shop.buy(product, 10, { item: { sellingPrice: 45 } });
  const request = [{ productId: String(product._id), qty: 2, price: 45 }];
  const preview = await salesInvoiceService.previewInvoice({ items: request }, shop.userId);
  assert.deepEqual([preview.items[0].discVal, preview.items[0].discType], [10, 'Amount']);
  const { invoice } = await salesInvoiceService.createInvoice({ customerName: 'X', customerMobile: '9', items: request }, shop.userId);
  assert.equal(invoice.totalAmount, 70);
});
