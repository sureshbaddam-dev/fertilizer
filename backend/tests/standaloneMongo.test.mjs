/**
 * "This MongoDB deployment does not support retryable writes" on the billing screen.
 *
 * Cause: a standalone MongoDB (no replica set, as a default local install) cannot run transactions.
 * The app is built to save without one there, but MongoDB driver 7 reports the server's refusal under
 * the retryable-writes wording, so the fallback did not recognise it and the bill failed.
 *
 * The unit tests below always run. The billing tests need a standalone server and run only when
 * TEST_STANDALONE_MONGODB_HOST points at one on this computer, e.g.
 *   mongod --port 27998 --bind_ip 127.0.0.1 --dbpath <empty temp folder>
 *   TEST_STANDALONE_MONGODB_HOST=127.0.0.1:27998 node --test tests/standaloneMongo.test.mjs
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

const standaloneHost = process.env.TEST_STANDALONE_MONGODB_HOST;
if (standaloneHost) process.env.TEST_MONGODB_HOST = standaloneHost;

const { connectTestDb, closeTestDb, mongoose } = await import('./helpers/testEnv.mjs');
const { MongoServerError } = await import('mongodb');
const { isTransactionUnsupportedError } = await import('../src/utils/transaction.utils.js');
const { globalErrorHandler, GENERIC_PRODUCTION_ERROR_MESSAGE } = await import('../src/middlewares/error.middleware.js');
const { requestIdMiddleware } = await import('../src/middlewares/requestId.middleware.js');

const RETRYABLE_TEXT = 'This MongoDB deployment does not support retryable writes. Please add retryWrites=false to your connection string.';

// Exactly how driver 7 (lib/operations/execute_operation.js) rewrites a code-20 write error
const driverRelabelled = (serverMessage) => new MongoServerError({
  message: RETRYABLE_TEXT,
  errmsg: RETRYABLE_TEXT,
  originalError: new MongoServerError({ message: serverMessage, errmsg: serverMessage, code: 20, codeName: 'IllegalOperation' }),
});

describe('recognising a server without transactions', () => {
  test('the driver-7 retryable-writes error that wraps a standalone refusal', () => {
    assert.equal(isTransactionUnsupportedError(driverRelabelled('Transaction numbers are only allowed on a replica set member or mongos')), true);
  });

  test('the plain server errors of older drivers', () => {
    assert.equal(isTransactionUnsupportedError(new Error('Transaction numbers are only allowed on a replica set member or mongos')), true);
    assert.equal(isTransactionUnsupportedError(new Error('Transactions are not supported by this deployment')), true);
  });

  test('the retryable-writes wording alone is not enough: other code-20 failures must still fail the bill', () => {
    assert.equal(isTransactionUnsupportedError(new MongoServerError({ message: RETRYABLE_TEXT, errmsg: RETRYABLE_TEXT })), false);
    assert.equal(isTransactionUnsupportedError(driverRelabelled('Cannot write to a capped collection')), false);
  });

  test('unrelated and odd errors', () => {
    assert.equal(isTransactionUnsupportedError(new Error('Insufficient stock')), false);
    assert.equal(isTransactionUnsupportedError(null), false);
    assert.equal(isTransactionUnsupportedError('Transaction numbers are only allowed'), false);
    const loop = new Error('x');
    loop.originalError = loop;
    assert.equal(isTransactionUnsupportedError(loop), false);
  });
});

describe('what the browser receives when something breaks', () => {
  const run = (err, incomingId) => {
    const req = { method: 'POST', originalUrl: '/api/v1/sales/invoices', headers: incomingId ? { 'x-request-id': incomingId } : {} };
    const res = {
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };
    requestIdMiddleware(req, res, () => {});
    globalErrorHandler(err, req, res, () => {});
    return res;
  };

  test('a database error is replaced by a generic message with a request ID, in every environment', () => {
    const res = run(driverRelabelled('Cannot write to a capped collection'));
    assert.equal(res.statusCode, 500);
    assert.equal(res.body.message, GENERIC_PRODUCTION_ERROR_MESSAGE);
    assert.equal(res.body.errors, null);
    assert.match(res.body.requestId, /^[0-9a-f-]{36}$/);
    assert.equal(res.headers['x-request-id'], res.body.requestId);
    const sent = JSON.stringify(res.body);
    for (const leak of ['MongoDB', 'retryWrites', 'replica', 'stack', 'mongodb://', ' at ']) assert.ok(!sent.includes(leak), `response leaked "${leak}"`);
  });

  test('a safe caller-supplied request ID is kept; anything else is replaced', () => {
    assert.equal(run(new Error('boom'), 'client-abc-12345').body.requestId, 'client-abc-12345');
    assert.notEqual(run(new Error('boom'), 'bad id\nInjected').body.requestId, 'bad id\nInjected');
  });

  test('business errors (4xx) keep their message', async () => {
    const { AppError } = await import('../src/utils/appError.js');
    const res = run(new AppError('Insufficient stock for "Urea".', 400));
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.message, 'Insufficient stock for "Urea".');
  });
});

describe('billing on a standalone MongoDB', { skip: standaloneHost ? false : 'set TEST_STANDALONE_MONGODB_HOST to a standalone mongod to run' }, () => {
  let shop;
  let SalesInvoice;
  before(async () => {
    await connectTestDb();
    const hello = await mongoose.connection.db.admin().command({ hello: 1 });
    assert.ok(!hello.setName, 'TEST_STANDALONE_MONGODB_HOST must be a standalone server, not a replica set');
    const { createShop } = await import('./helpers/fixtures.mjs');
    ({ SalesInvoice } = await import('../src/modules/sales/models/salesInvoice.model.js'));
    shop = await createShop('Standalone');
  });
  after(async () => {
    await mongoose.connection.db?.dropDatabase();
    await closeTestDb();
  });

  test('a bill saves, stock and dues move once, and a retry with the same key returns the same bill', async () => {
    const product = await shop.product('DAP 50kg');
    await shop.buy(product, 10);
    const first = await shop.sell(product, 3, { idempotencyKey: 'standalone-bill-1' });
    assert.ok(first.invoiceNumber);
    const again = await shop.sell(product, 3, { idempotencyKey: 'standalone-bill-1' });
    assert.equal(String(again._id), String(first._id));
    assert.equal(await SalesInvoice.countDocuments({ userId: shop.userId }), 1);
    const stock = (await mongoose.model('Product').findById(product._id)).totalStock;
    assert.equal(stock, 7);
  });

  test('a bill that is refused leaves no invoice behind', async () => {
    const product = await shop.product('Urea 45kg');
    await shop.buy(product, 2);
    const before = await SalesInvoice.countDocuments({ userId: shop.userId });
    await assert.rejects(() => shop.sell(product, 5, { idempotencyKey: 'standalone-bill-2' }));
    assert.equal(await SalesInvoice.countDocuments({ userId: shop.userId }), before);
    assert.equal((await mongoose.model('Product').findById(product._id)).totalStock, 2);
  });
});
