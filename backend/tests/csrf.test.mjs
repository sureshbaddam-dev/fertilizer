import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';
import { startServer } from './helpers/http.mjs';

const { User } = await import('../src/modules/auth/user.model.js');
const { default: bcrypt } = await import('bcryptjs');
const SITE = 'https://shop.example.test';
let server;
let shop;

/** A browser on the shop's website: keeps cookies, cannot read them (another domain), sends its Origin. */
const browser = () => {
  const jar = new Map();
  const call = async (method, path, { body, headers = {}, origin = SITE } = {}) => {
    const res = await server.request(method, path, {
      body,
      headers: { origin, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...headers },
    });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const [name, ...rest] = pair.split('=');
      if (/expires=Thu, 01 Jan 1970/i.test(line)) jar.delete(name);
      else jar.set(name, rest.join('='));
    }
    return res;
  };
  return { call, jar };
};

before(async () => {
  await connectTestDb();
  server = await startServer();
  shop = await createShop('Csrf');
  await User.updateOne({ _id: shop.userId }, { passwordHash: await bcrypt.hash('Passw0rd!x', 4) });
  await server.signIn(shop.user); // gives the shop an active subscription
});
after(async () => { await server.close(); await closeTestDb(); });

const login = (b) => b.call('POST', '/auth/login', { body: { email: shop.user.email, password: 'Passw0rd!x' } });

test('the token in the login reply allows saving from another domain', async () => {
  const b = browser();
  const res = await login(b);
  assert.equal(res.status, 200);
  const token = res.data.csrfToken;
  assert.ok(b.jar.get('XSRF-TOKEN') === token);
  assert.equal((await b.call('POST', '/customers', { body: { name: 'A', mobile: '9000000001' } })).status, 403);
  assert.equal((await b.call('POST', '/customers', { body: { name: 'A', mobile: '9000000001' }, headers: { 'x-xsrf-token': token } })).status, 201);
});

test('after a reload the token can be fetched again, and open tabs share it', async () => {
  const b = browser();
  await login(b);
  const first = (await b.call('GET', '/auth/csrf-token')).data.csrfToken;
  const second = (await b.call('GET', '/auth/csrf-token')).data.csrfToken;
  assert.equal(first, second);
  assert.equal((await b.call('POST', '/customers', { body: { name: 'B', mobile: '9000000002' }, headers: { 'x-xsrf-token': first } })).status, 201);
});

test('tokens from other sessions, invented tokens and foreign websites are refused', async () => {
  const b = browser();
  const other = browser();
  await login(b);
  const foreignToken = (await other.call('GET', '/auth/csrf-token')).data.csrfToken;
  const save = (headers, origin) => b.call('POST', '/customers', { body: { name: 'X', mobile: '9000000009' }, headers, origin });
  assert.equal((await save({ 'x-xsrf-token': foreignToken })).status, 403);
  assert.equal((await save({ 'x-xsrf-token': `${'a'.repeat(64)}.${'b'.repeat(64)}` })).status, 403);
  const own = b.jar.get('XSRF-TOKEN');
  assert.equal((await save({ 'x-xsrf-token': own }, 'https://evil.example')).status, 403);
  b.jar.set('XSRF-TOKEN', `${'a'.repeat(64)}.${'b'.repeat(64)}`);
  assert.equal((await save({ 'x-xsrf-token': `${'a'.repeat(64)}.${'b'.repeat(64)}` })).status, 403);
});

test('mobile app and admin clients with a bearer token and no cookies are not affected', async () => {
  const client = await server.signIn(shop.user);
  assert.equal((await client('POST', '/customers', { name: 'M', mobile: '9000000003' })).status, 201);
});
