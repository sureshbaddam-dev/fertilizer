// Blocking a shop or deactivating an admin ends that account's sessions. Before the fix the account was refused
// only while blocked: after unblocking, a device signed in before the block carried on without signing in again.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcryptjs';
import { connectTestDb, closeTestDb } from './helpers/testEnv.mjs';
import { startServer } from './helpers/http.mjs';
import { createShop } from './helpers/fixtures.mjs';
import { User } from '../src/modules/auth/user.model.js';
import { UserSession } from '../src/modules/auth/userSession.model.js';

const SHOP_PASSWORD = 'Sh0p!pass-test';
const ADMIN_PASSWORD = 'Adm1n!pass-test';
let srv;

/** An admin panel in a browser: keeps cookies and sends the CSRF token, like adminAuth.test.mjs. */
const panel = () => {
  const jar = new Map();
  let csrf = null;
  const call = async (method, path, { body, token } = {}) => {
    if (!csrf && method !== 'GET') await call('GET', '/auth/csrf-token');
    const headers = { origin: 'https://shop.example.test' };
    if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    if (token) headers.authorization = `Bearer ${token}`;
    if (csrf && method !== 'GET') headers['x-xsrf-token'] = csrf;
    const res = await srv.request(method, path, { body, headers });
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
const adminLogin = async (username, p = panel()) => {
  const res = await p.call('POST', '/admin/auth/login', { body: { username, password: ADMIN_PASSWORD } });
  assert.equal(res.status, 200, res.text);
  return { access: res.data.accessToken, panel: p };
};
const asAdmin = (token) => (method, path, body) => srv.request(method, path, { body, headers: { authorization: `Bearer ${token}` } });

before(async () => {
  await connectTestDb();
  srv = await startServer();
  const passwordHash = await bcrypt.hash(ADMIN_PASSWORD, 4);
  await User.create({ ownerName: 'Boss', mobile: '9000000081', email: 'boss81@example.test', role: 'super_admin', passwordHash });
  await User.create({ ownerName: 'Helper', mobile: '9000000082', email: 'helper82@example.test', role: 'admin', passwordHash });
});
after(async () => {
  await srv?.close();
  await closeTestDb();
});

test('blocking a shop ends its sessions; after unblocking, old devices must sign in again', async () => {
  const shop = await createShop('Blocked');
  await User.updateOne({ _id: shop.userId }, { passwordHash: await bcrypt.hash(SHOP_PASSWORD, 4) });
  const phoneHeaders = { 'user-agent': 'VEDIXA-Mobile/1.0 (Android) test-phone' };
  const login = await srv.request('POST', '/auth/login', { body: { mobile: shop.user.mobile, password: SHOP_PASSWORD }, headers: phoneHeaders });
  assert.equal(login.status, 200, login.text);
  const { accessToken, refreshToken } = login.data;
  const me = () => srv.request('GET', '/auth/me', { headers: { ...phoneHeaders, authorization: `Bearer ${accessToken}` } });
  assert.equal((await me()).status, 200);

  const admin = asAdmin((await adminLogin('boss81@example.test')).access);
  assert.equal((await admin('PATCH', `/admin/users/${shop.userId}/status`, { isActive: false })).status, 200);
  assert.equal(await UserSession.countDocuments({ userId: shop.userId, revokedAt: null }), 0, 'no active session after the block');
  assert.equal((await admin('PATCH', `/admin/users/${shop.userId}/status`, { isActive: true })).status, 200);

  assert.equal((await me()).status, 401, 'the old access token no longer works after unblocking');
  const refresh = await srv.request('POST', '/auth/refresh', { body: { refreshToken }, headers: { ...phoneHeaders, authorization: `Bearer ${refreshToken}` } });
  assert.notEqual(refresh.status, 200, 'the old refresh token no longer works after unblocking');

  // Signing in again works normally
  const again = await srv.request('POST', '/auth/login', { body: { mobile: shop.user.mobile, password: SHOP_PASSWORD }, headers: phoneHeaders });
  assert.equal(again.status, 200, again.text);
});

test('deactivating an admin ends its sessions; after reactivation, old tokens are refused', async () => {
  const boss = asAdmin((await adminLogin('boss81@example.test')).access);
  const helper = await adminLogin('helper82@example.test');
  const helperCall = asAdmin(helper.access);
  assert.equal((await helperCall('GET', '/admin/dashboard/stats')).status, 200);
  assert.equal((await helper.panel.call('POST', '/admin/auth/refresh')).status, 200, 'refresh works before deactivation');
  const helperId = (await User.findOne({ email: 'helper82@example.test' }).lean())._id;

  assert.equal((await boss('PATCH', `/admin/admins/${helperId}/status`, { isActive: false })).status, 200);
  assert.equal((await boss('PATCH', `/admin/admins/${helperId}/status`, { isActive: true })).status, 200);

  assert.equal((await helperCall('GET', '/admin/dashboard/stats')).status, 401, 'old admin access token refused');
  assert.ok(helper.panel.jar.has('adminRefreshToken'), 'the panel holds its refresh cookie');
  const refresh = await helper.panel.call('POST', '/admin/auth/refresh');
  assert.equal(refresh.status, 401, 'old admin refresh cookie refused: ' + refresh.text);

  // The reactivated admin can sign in again; the super admin's own session is untouched
  assert.equal((await asAdmin((await adminLogin('helper82@example.test')).access)('GET', '/admin/dashboard/stats')).status, 200);
  assert.equal((await boss('GET', '/admin/dashboard/stats')).status, 200);
});
