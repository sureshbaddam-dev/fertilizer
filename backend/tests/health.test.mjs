import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb } from './helpers/testEnv.mjs';
import { startServer } from './helpers/http.mjs';

const { default: mongoose } = await import('mongoose');
let server;
before(async () => { await connectTestDb(); server = await startServer(); });
after(async () => { await server.close(); await closeTestDb(); });

const root = () => server.base.replace(/\/api\/v1$/, '');

test('readiness reports the database and is never cached', async () => {
  const res = await fetch(`${root()}/health/ready`);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.database, 'up');
  assert.match(res.headers.get('cache-control') || '', /no-store/);
  assert.equal(JSON.stringify(body).includes('mongodb://'), false, 'no connection details are shown');
});

test('readiness says 503 when the database is not connected, while liveness stays up', async () => {
  const original = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(mongoose.connection), 'readyState');
  Object.defineProperty(mongoose.connection, 'readyState', { configurable: true, get: () => 0 });
  try {
    const res = await fetch(`${root()}/health/ready`);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).database, 'down');
    assert.equal((await fetch(`${root()}/health`)).status, 200);
  } finally {
    delete mongoose.connection.readyState;
    if (!original) assert.equal(mongoose.connection.readyState, 1);
  }
  assert.equal((await fetch(`${root()}/health/ready`)).status, 200);
});
