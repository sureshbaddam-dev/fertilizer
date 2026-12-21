import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb } from './helpers/testEnv.mjs';
import { startServer } from './helpers/http.mjs';

const { default: bcrypt } = await import('bcryptjs');
const { User } = await import('../src/modules/auth/user.model.js');
const ORIGIN = 'https://shop.example.test';
const NEW_PASSWORD = 'N3w!Admin-Passw0rd';
let server;

/** An admin panel in a browser: keeps cookies, sends its token in the Authorization header. */
const panel = () => {
  const jar = new Map();
  let csrf = null;
  const call = async (method, path, { body, token } = {}) => {
    if (!csrf && method !== 'GET') await call('GET', '/auth/csrf-token');
    const headers = { origin: ORIGIN };
    if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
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

const login = (p, username, password) => p.call('POST', '/admin/auth/login', { body: { username, password } });
const signedIn = async (username, password) => {
  const p = panel();
  const res = await login(p, username, password);
  assert.equal(res.status, 200, res.text);
  return { p, token: res.data.accessToken };
};
const change = (p, token, body) => p.call('POST', '/admin/auth/change-password', { token, body });
const dbAdmin = async (email, mobile) =>
  User.create({ ownerName: 'Admin', mobile, email, role: 'admin', passwordHash: await bcrypt.hash('Adm1n!pass', 4) });

// Nothing secret may come back: no bcrypt hash, no password, no hash field
const assertNoSecrets = (res, ...passwords) => {
  assert.doesNotMatch(res.text, /\$2[aby]\$/);
  assert.doesNotMatch(res.text, /passwordHash|adminPasswordHash|Fingerprint/i);
  for (const pw of passwords) assert.equal(res.text.includes(pw), false, 'a password was echoed');
};

before(async () => {
  await connectTestDb();
  server = await startServer();
});
after(async () => { await server.close(); await closeTestDb(); });

test('a database admin changes the password: every session ends and only the new password works', async () => {
  await dbAdmin('change@example.test', '9000000101');
  const { p, token } = await signedIn('change@example.test', 'Adm1n!pass');
  const other = await signedIn('change@example.test', 'Adm1n!pass'); // a second open panel

  const res = await change(p, token, { currentPassword: 'Adm1n!pass', newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
  assert.equal(res.status, 200, res.text);
  assert.match(res.json.message, /sign in again/i);
  assertNoSecrets(res, 'Adm1n!pass', NEW_PASSWORD);
  assert.equal(p.jar.has('adminRefreshToken'), false, 'refresh cookie cleared');

  // Session revocation: this session and the other panel's both end
  assert.equal((await p.call('GET', '/admin/dashboard/stats', { token })).status, 401);
  assert.equal((await other.p.call('GET', '/admin/dashboard/stats', { token: other.token })).status, 401);
  assert.equal((await other.p.call('POST', '/admin/auth/refresh')).status, 401, 'the other refresh cookie is refused');

  assert.equal((await login(panel(), 'change@example.test', 'Adm1n!pass')).status, 401, 'old password refused');
  const fresh = await signedIn('change@example.test', NEW_PASSWORD);
  assert.equal((await fresh.p.call('GET', '/admin/dashboard/stats', { token: fresh.token })).status, 200);

  const stored = await User.findOne({ email: 'change@example.test' }).select('+passwordHash').lean();
  assert.ok(await bcrypt.compare(NEW_PASSWORD, stored.passwordHash), 'stored with bcrypt');
  assert.notEqual(stored.passwordHash, NEW_PASSWORD);
});

test('a wrong current password is refused with 400 and the session keeps working', async () => {
  await dbAdmin('wrong@example.test', '9000000102');
  const { p, token } = await signedIn('wrong@example.test', 'Adm1n!pass');

  const res = await change(p, token, { currentPassword: 'Not-the-one1!', newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
  assert.equal(res.status, 400);
  assert.match(res.json.message, /current password is incorrect/i);
  assertNoSecrets(res, 'Not-the-one1!', NEW_PASSWORD);

  assert.equal((await p.call('GET', '/admin/dashboard/stats', { token })).status, 200, 'still signed in');
  assert.equal((await p.call('POST', '/admin/auth/refresh')).status, 200, 'refresh still works');
  assert.equal((await login(panel(), 'wrong@example.test', NEW_PASSWORD)).status, 401, 'password unchanged');
});

test('a confirmation that does not match, or a weak password, is refused and nothing changes', async () => {
  await dbAdmin('mismatch@example.test', '9000000103');
  const { p, token } = await signedIn('mismatch@example.test', 'Adm1n!pass');

  const mismatch = await change(p, token, { currentPassword: 'Adm1n!pass', newPassword: NEW_PASSWORD, confirmPassword: `${NEW_PASSWORD}x` });
  assert.equal(mismatch.status, 400);
  assert.match(mismatch.json.message, /do not match/i);

  const weak = await change(p, token, { currentPassword: 'Adm1n!pass', newPassword: 'short1!A', confirmPassword: 'short1!A' });
  assert.equal(weak.status, 400);
  assert.match(weak.json.message, /at least 12 characters/i);

  const same = await change(p, token, { currentPassword: NEW_PASSWORD, newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
  assert.equal(same.status, 400);

  assert.equal((await p.call('GET', '/admin/dashboard/stats', { token })).status, 200, 'still signed in');
  assert.equal((await login(panel(), 'mismatch@example.test', 'Adm1n!pass')).status, 200, 'old password still works');
});

test('changing the password needs a signed-in admin', async () => {
  const p = panel();
  const res = await change(p, null, { currentPassword: 'Adm1n!pass', newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
  assert.equal(res.status, 401);
});

test('configured admin: ADMIN_PASSWORD_HASH works until the password is changed in the panel, and a new one recovers access', async () => {
  const originalEnvHash = process.env.ADMIN_PASSWORD_HASH;
  try {
    process.env.ADMIN_PASSWORD_HASH = await bcrypt.hash('Boot!strap-Pass1', 4);
    // The configured admin's account (found by ADMIN_PHONE_NUMBER); its shop password must stay untouched
    const shopHash = await bcrypt.hash('Shop!Passw0rd-1', 4);
    await User.create({ ownerName: 'Owner', mobile: '+910000000000', role: 'super_admin', passwordHash: shopHash });

    const first = await signedIn('admin.test', 'Boot!strap-Pass1');
    const res = await change(first.p, first.token, { currentPassword: 'Boot!strap-Pass1', newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
    assert.equal(res.status, 200, res.text);
    assertNoSecrets(res, 'Boot!strap-Pass1', NEW_PASSWORD);
    assert.equal((await first.p.call('GET', '/admin/dashboard/stats', { token: first.token })).status, 401, 'session ended');

    assert.equal((await login(panel(), 'admin.test', 'Boot!strap-Pass1')).status, 401, 'ADMIN_PASSWORD_HASH no longer works');
    const second = await signedIn('admin.test', NEW_PASSWORD);

    const stored = await User.findOne({ mobile: '+910000000000' }).select('+passwordHash +adminPasswordHash').lean();
    assert.equal(stored.passwordHash, shopHash, 'shop password not changed');
    assert.ok(await bcrypt.compare(NEW_PASSWORD, stored.adminPasswordHash));

    // Recovery: the operator sets a different ADMIN_PASSWORD_HASH
    process.env.ADMIN_PASSWORD_HASH = await bcrypt.hash('Recover!Pass-2', 4);
    const recovered = await signedIn('admin.test', 'Recover!Pass-2');
    assert.equal((await second.p.call('GET', '/admin/dashboard/stats', { token: second.token })).status, 401, 'earlier sessions ended');
    assert.equal((await recovered.p.call('GET', '/admin/dashboard/stats', { token: recovered.token })).status, 200);
    assert.equal((await login(panel(), 'admin.test', NEW_PASSWORD)).status, 401, 'the panel password was dropped');
  } finally {
    process.env.ADMIN_PASSWORD_HASH = originalEnvHash;
  }
});
