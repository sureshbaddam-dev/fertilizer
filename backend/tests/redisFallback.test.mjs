import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { startServer } from './helpers/http.mjs';

// The test Redis address has nothing listening, so Redis is "down" unless a test pretends otherwise.
const { getRedisClient } = await import('../src/config/redis.config.js');
const { RedisRateLimitStore } = await import('../src/middlewares/security.middleware.js');
const { revokeAccessToken, isAccessTokenRevoked } = await import('../src/modules/auth/accessRevocation.js');
const { generateAccessToken } = await import('../src/utils/jwt.utils.js');
const { redisService } = await import('../src/services/redis.service.js');

let server;
before(async () => { await connectTestDb(); server = await startServer(); });
after(async () => { await server.close(); await closeTestDb(); });

/** Makes the real client look ready and answer from a Map, for the duration of fn. */
const withFakeRedis = async (fn) => {
  const client = getRedisClient();
  const data = new Map();
  const saved = Object.getOwnPropertyDescriptor(client, 'status');
  const methods = ['eval', 'get', 'set', 'del', 'decr'];
  Object.defineProperty(client, 'status', { configurable: true, get: () => 'ready', set: () => {} });
  client.eval = async (_lua, _n, key, windowMs) => {
    const hits = (data.get(key) || 0) + 1;
    data.set(key, hits);
    return [hits, Number(windowMs)];
  };
  client.get = async (key) => data.get(key) ?? null;
  client.set = async (key, value) => { data.set(key, value); return 'OK'; };
  client.del = async (key) => { data.delete(key); return 1; };
  client.decr = async (key) => { data.set(key, (data.get(key) || 0) - 1); return data.get(key); };
  try {
    return await fn(data);
  } finally {
    for (const m of methods) delete client[m];
    if (saved) Object.defineProperty(client, 'status', saved);
    else delete client.status;
  }
};

test('Redis down: rate limits keep counting on this server instead of refusing every request', async () => {
  assert.notEqual(getRedisClient().status, 'ready');
  const store = new RedisRateLimitStore('rl:test:down:');
  store.init({ windowMs: 60000 });
  const hits = [];
  for (let i = 0; i < 3; i += 1) hits.push((await store.increment('1.2.3.4')).totalHits);
  assert.deepEqual(hits, [1, 2, 3], 'still limited: counts go up');
  assert.equal(store.usingMemory, true);
  await store.decrement('1.2.3.4');
  assert.equal((await store.increment('1.2.3.4')).totalHits, 3);
  await store.resetKey('1.2.3.4');
  assert.equal((await store.increment('1.2.3.4')).totalHits, 1);
});

test('Redis up: counts are shared through Redis, and outage counts are dropped when it returns', async () => {
  const store = new RedisRateLimitStore('rl:test:up:');
  store.init({ windowMs: 60000 });
  await store.increment('5.6.7.8');
  assert.equal(store.memoryStore.size, 1);
  await withFakeRedis(async (data) => {
    assert.equal((await store.increment('5.6.7.8')).totalHits, 1);
    assert.equal((await store.increment('5.6.7.8')).totalHits, 2);
    assert.equal(data.get('rl:test:up:5.6.7.8'), 2);
    assert.equal(store.memoryStore.size, 0);
    assert.equal(store.usingMemory, false);
  });
});

test('a logout holds with Redis down, after Redis returns, and with Redis up', async () => {
  const userId = new mongoose.Types.ObjectId();
  const downToken = generateAccessToken(userId, 'shop');
  assert.equal(await revokeAccessToken(downToken), true);
  redisService.clearFallbackStore(); // as on a restart, or on another server
  assert.equal(await isAccessTokenRevoked(downToken), true, 'found in MongoDB while Redis is down');
  await withFakeRedis(async () => {
    assert.equal(await isAccessTokenRevoked(downToken), true, 'still revoked once Redis is back with no record of it');
    const upToken = generateAccessToken(new mongoose.Types.ObjectId(), 'shop');
    assert.equal(await isAccessTokenRevoked(upToken), false);
    await revokeAccessToken(upToken);
    assert.equal(await isAccessTokenRevoked(upToken), true);
  });
  assert.equal(await isAccessTokenRevoked(generateAccessToken(userId, 'shop') + 'x'), false);
  const record = await mongoose.model('RevokedAccessToken').findOne().lean();
  assert.equal(record._id.length, 64, 'only a SHA-256 hash is stored, never the token');
  assert.ok(record.expiresAt > new Date());
});

test('readiness: Redis down is "degraded" but the server stays in service', async () => {
  const res = await fetch(`${server.base.replace(/\/api\/v1$/, '')}/health/ready`);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual([body.status, body.database, body.redis], ['degraded', 'up', 'down']);
});
