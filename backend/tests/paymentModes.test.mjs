import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';

const { customerService } = await import('../src/modules/customers/services/customer.service.js');
const model = (name) => mongoose.model(name);
let shop;
let product;

before(async () => {
  await connectTestDb();
  shop = await createShop('Modes');
  product = await shop.product('Urea');
  await shop.buy(product, 1000);
});
after(closeTestDb);

const billFor = async (customer, paymentMode, paidAmount) => shop.sell(product, 2, {
  customerId: String(customer._id), customerName: customer.name, customerMobile: customer.mobile, paymentMode, paidAmount,
});

test('every payment mode of the billing screen works for a saved customer', async () => {
  for (const mode of ['Cash', 'UPI', 'Card', 'Bank Transfer', 'Cheque']) {
    const customer = await shop.customer(`C ${mode}`);
    const bill = await billFor(customer, mode, 200);
    assert.deepEqual([bill.paymentMode, bill.status, bill.dueAmount], [mode, 'Paid', 0], mode);
    const payment = await model('CustomerPayment').findOne({ invoiceId: bill._id });
    assert.equal(payment.paymentMode, mode, mode);
  }
});

test('a credit bill stays due; a part payment on it is recorded as cash received', async () => {
  const customer = await shop.customer('Credit');
  const unpaid = await billFor(customer, 'Credit', 0);
  assert.deepEqual([unpaid.paymentMode, unpaid.status, unpaid.dueAmount], ['Credit', 'Due', 200]);
  assert.equal(await model('CustomerPayment').countDocuments({ invoiceId: unpaid._id }), 0);

  const part = await billFor(customer, 'Credit', 50);
  assert.deepEqual([part.status, part.dueAmount], ['Partial', 150]);
  assert.equal((await model('CustomerPayment').findOne({ invoiceId: part._id })).paymentMode, 'Cash');
  assert.equal((await customerService.getCustomerById(customer._id, shop.userId)).customer.outstandingBalance, 350);
});

test('walk-in customers can pay by card or take credit', async () => {
  assert.equal((await shop.sell(product, 1, { paymentMode: 'Card' })).paymentMode, 'Card');
  assert.equal((await shop.sell(product, 1, { paymentMode: 'Credit', paidAmount: 0 })).status, 'Due');
});

test('unknown payment modes are refused with a clear message', async () => {
  const customer = await shop.customer('Bad');
  await assert.rejects(billFor(customer, 'Bitcoin', 200), /Invalid payment mode/);
  await assert.rejects(customerService.recordPayment(customer._id, { amount: 10, paymentMode: 'Credit' }, shop.userId), /Invalid payment mode/);
  const payment = await customerService.recordPayment(customer._id, { amount: 10, paymentMode: 'Card' }, shop.userId);
  assert.equal(payment.paymentMode, 'Card');
  await assert.rejects(customerService.updatePayment(String(payment._id), { paymentMode: 'Gold' }, shop.userId), /Invalid payment mode/);
});
