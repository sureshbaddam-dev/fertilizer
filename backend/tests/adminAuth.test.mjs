import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb, mongoose } from './helpers/testEnv.mjs';
import { startServer } from './helpers/http.mjs';

const { default: bcrypt } = await import('bcryptjs');
const { default: jwt } = await import('jsonwebtoken');
const { User } = await import('../src/modules/auth/user.model.js');
const ORIGIN = 'https://shop.example.test';
let server;

/** An admin panel in a browser: keeps cookies, sends its token in the Authorization header. */
const panel = () => {
  const jar = new Map();
  let csrf = null;
  const call = async (method, path, { body, token, cookies = true } = {}) => {
    // Like the panel after a reload: fetch the CSRF token first when it has none
    if (!csrf && method !== 'GET') await call('GET', '/auth/csrf-token');
    const headers = { origin: ORIGIN };
    if (cookies && jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    if (token) headers.authorization = `Bearer ${token}`;
    if (csrf && method !== 'GET') headers['x-xsrf-token'] = csrf;
    const res = await server.request(method, path, { body, headers });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const [name, ...rest] = pair.split('=');
      if (/Max-Age=0|expires=Thu, 01 Jan 1970/i.test(line)) jar.delete(name);
      else jar.set(name, rest.join('='));
    }
    if (res.data?.csrfToken) csrf = res.data.csrfToken;
    return res;
  };
  return { call, jar };
};

before(async () => {
  await connectTestDb();
  server = await startServer();
  await User.create({ ownerName: 'Admin', mobile: '9000000001', email: 'boss@example.test', role: 'admin', passwordHash: await bcrypt.hash('Adm1n!pass', 4) });
});
after(async () => { await server.close(); await closeTestDb(); });

const login = async (p) => {
  const res = await p.call('POST', '/admin/auth/login', { body: { username: 'boss@example.test', password: 'Adm1n!pass' } });
  assert.equal(res.status, 200, res.text);
  return res.data.accessToken;
};

test('login gives a short-lived access token; the refresh token stays in an httpOnly cookie', async () => {
  const p = panel();
  const access = await login(p);
  assert.equal(jwt.decode(access).typ, 'admin_access');
  assert.ok(jwt.decode(access).exp - jwt.decode(access).iat <= 30 * 60);
  const res = await p.call('POST', '/admin/auth/login', { body: { username: 'boss@example.test', password: 'Adm1n!pass' } });
  assert.equal(res.data.refreshToken, undefined, 'the refresh token is not in the reply body');
  const cookie = res.headers.getSetCookie().find((c) => c.startsWith('adminRefreshToken=') && !/1970/.test(c));
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /Path=\/api\/v1\/admin\/auth/);
  assert.equal(res.headers.getSetCookie().some((c) => /^token=[^;]+/.test(c) && !/Max-Age=0|1970/.test(c)), false, 'no admin token in the shop cookie');
  assert.equal((await p.call('GET', '/admin/dashboard/stats', { token: access })).status, 200);
});

test('a refresh token is never accepted as an access token, and cookies alone never authorise admin actions', async () => {
  const p = panel();
  await login(p);
  const refresh = p.jar.get('adminRefreshToken');
  assert.equal((await p.call('GET', '/admin/dashboard/stats', { token: refresh })).status, 401);
  const accessAsCookie = await login(p);
  const asCookie = await server.request('GET', '/admin/dashboard/stats', { headers: { origin: ORIGIN, cookie: `adminToken=${accessAsCookie}; token=${accessAsCookie}` } });
  assert.equal(asCookie.status, 401);
});

test('refresh tokens rotate; using an old one again ends every session', async () => {
  const p = panel();
  await login(p);
  const first = p.jar.get('adminRefreshToken');
  const r1 = await p.call('POST', '/admin/auth/refresh');
  assert.equal(r1.status, 200);
  const second = p.jar.get('adminRefreshToken');
  assert.notEqual(first, second);
  const newAccess = r1.data.accessToken;
  assert.equal((await p.call('GET', '/admin/dashboard/stats', { token: newAccess })).status, 200);

  const stolen = panel();
  stolen.jar.set('adminRefreshToken', first);
  assert.equal((await stolen.call('POST', '/admin/auth/refresh')).status, 401, 'old refresh token refused');
  assert.equal((await p.call('POST', '/admin/auth/refresh')).status, 401, 'reuse ended the real session too');
  assert.equal((await p.call('GET', '/admin/dashboard/stats', { token: newAccess })).status, 401, 'and its access token');
});

test('logout ends the access token and the refresh token immediately', async () => {
  const p = panel();
  const access = await login(p);
  const refresh = p.jar.get('adminRefreshToken');
  assert.equal((await p.call('POST', '/admin/auth/logout', { token: access })).status, 200);
  assert.equal((await p.call('GET', '/admin/dashboard/stats', { token: access })).status, 401);
  const replay = panel();
  replay.jar.set('adminRefreshToken', refresh);
  assert.equal((await replay.call('POST', '/admin/auth/refresh')).status, 401);
});

test('deactivated admins and shop accounts are refused; no built-in admin username works', async () => {
  const p = panel();
  const access = await login(p);
  await User.updateOne({ email: 'boss@example.test' }, { isActive: false });
  assert.equal((await p.call('GET', '/admin/dashboard/stats', { token: access })).status, 403);
  assert.equal((await p.call('POST', '/admin/auth/refresh')).status, 403);
  await User.updateOne({ email: 'boss@example.test' }, { isActive: true });

  const shop = await User.create({ ownerName: 'Shop', mobile: '9000000002', email: 'shop@example.test', role: 'owner', passwordHash: await bcrypt.hash('Shop!pass1', 4) });
  const asShop = await panel().call('POST', '/admin/auth/login', { body: { username: 'shop@example.test', password: 'Shop!pass1' } });
  assert.equal(asShop.status, 401);
  const shopClient = await server.signIn(shop);
  assert.equal((await shopClient('GET', '/admin/dashboard/stats')).status, 401);
  for (const username of ['admin.vedixa', 'admin']) {
    assert.equal((await panel().call('POST', '/admin/auth/login', { body: { username, password: 'x' } })).status, 401);
  }
  void mongoose;
});
