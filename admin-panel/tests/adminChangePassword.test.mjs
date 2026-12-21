// Change Admin Password: the form's checks, and what the API client does with the server's answer.
// After a successful change the server has ended every session of this admin, so the panel must forget
// its session too. A refused change (400) must leave the session alone: no refresh, no sign-out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import axios from 'axios';

// The app reads Vite's import.meta.env, which Node does not have: give this one file a test address
register('data:text/javascript,' + encodeURIComponent(`
export async function load(url, context, next) {
  const result = await next(url, context);
  if (!url.endsWith('/src/services/adminApiService.js')) return result;
  const env = JSON.stringify({ VITE_API_URL: 'https://api.example.test', PROD: false, DEV: true });
  return { ...result, format: 'module', source: String(result.source).replaceAll('import.meta.env', '(' + env + ')') };
}`));

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
};

const NEW_PASSWORD = 'N3w!Admin-Passw0rd';
const calls = [];
let sessionEnded = false;
const reply = (config, status, data) => {
  if (status < 400) return { data, status, statusText: 'OK', headers: {}, config };
  const error = new Error(`status ${status}`);
  error.config = config;
  error.response = { status, data, headers: {}, config };
  throw error;
};
const header = (config, name) => config.headers?.[name] || config.headers?.get?.(name);

// Fake server with the real rules of POST /admin/auth/change-password
axios.defaults.adapter = async (config) => {
  const url = String(config.url);
  const path = url.replace('https://api.example.test/api/v1', '');
  calls.push(path);
  if (path === '/auth/csrf-token') return reply(config, 200, { data: { csrfToken: 'csrf' } });
  if (path === '/admin/auth/login') {
    sessionEnded = false;
    return reply(config, 200, { data: { accessToken: 'access-1', csrfToken: 'csrf', user: { _id: 'a1', role: 'admin' } } });
  }
  if (path === '/admin/auth/refresh') return reply(config, 401, { message: 'Admin session has ended' });
  if (path === '/admin/auth/logout') return reply(config, 200, { message: 'ok' });
  if (path === '/admin/auth/change-password') {
    if (sessionEnded || header(config, 'Authorization') !== 'Bearer access-1') return reply(config, 401, { message: 'Admin session has ended' });
    const body = JSON.parse(config.data);
    if (body.currentPassword !== 'Old!Passw0rd') return reply(config, 400, { success: false, message: 'Current password is incorrect.' });
    if (body.newPassword !== body.confirmPassword) return reply(config, 400, { success: false, message: 'New password and confirmation do not match.' });
    sessionEnded = true;
    return reply(config, 200, { success: true, message: 'Password changed. Please sign in again with your new password.', data: null });
  }
  return reply(config, 404, { message: 'not in this test' });
};

const { adminApiService, getStoredAdminToken } = await import('../src/services/adminApiService.js');
const { validateAdminPasswordChange, adminPasswordChecks } = await import('../src/utils/adminPasswordRules.js');

const signIn = async () => {
  await adminApiService.adminLogin({ username: 'boss@example.test', password: 'Old!Passw0rd' });
  calls.length = 0;
  assert.equal(getStoredAdminToken(), 'access-1');
};

test('form checks: mismatched confirmation, weak, unchanged and missing passwords are reported per field', () => {
  assert.deepEqual(validateAdminPasswordChange({ currentPassword: 'Old!Passw0rd', newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD }), {});

  const mismatch = validateAdminPasswordChange({ currentPassword: 'Old!Passw0rd', newPassword: NEW_PASSWORD, confirmPassword: `${NEW_PASSWORD}x` });
  assert.match(mismatch.confirmPassword, /do not match/);
  assert.equal(mismatch.newPassword, undefined);

  for (const weak of ['Short1!a', 'alllowercase1!x', 'ALLUPPERCASE1!X', 'NoNumbers!Here', 'NoSpecial1Here']) {
    assert.match(validateAdminPasswordChange({ currentPassword: 'x', newPassword: weak, confirmPassword: weak }).newPassword, /at least 12 characters/, weak);
  }
  const tooLong = `Aa1!${'é'.repeat(40)}`; // 84 bytes: bcrypt would ignore the end
  assert.match(validateAdminPasswordChange({ currentPassword: 'x', newPassword: tooLong, confirmPassword: tooLong }).newPassword, /too long/);

  assert.match(validateAdminPasswordChange({ currentPassword: NEW_PASSWORD, newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD }).newPassword, /different/);

  const empty = validateAdminPasswordChange({});
  assert.ok(empty.currentPassword && empty.newPassword && empty.confirmPassword);

  assert.deepEqual(adminPasswordChecks(NEW_PASSWORD).map((c) => c.ok), [true, true, true, true, true]);
});

test('a successful change clears the session in the panel (the server has ended it)', async () => {
  await signIn();
  store.set('adminUser', JSON.stringify({ _id: 'a1', role: 'admin' }));
  const result = await adminApiService.changeAdminPassword({ currentPassword: 'Old!Passw0rd', newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
  assert.match(result.message, /sign in again/);
  assert.ok(calls.includes('/admin/auth/change-password'));
  assert.equal(getStoredAdminToken(), null, 'access token forgotten');
  assert.equal(store.get('adminUser'), undefined, 'stored admin profile removed');
});

test('a wrong current password is shown as an error and the session stays signed in', async () => {
  await signIn();
  store.set('adminUser', JSON.stringify({ _id: 'a1', role: 'admin' }));
  await assert.rejects(
    adminApiService.changeAdminPassword({ currentPassword: 'Wrong!Passw0rd', newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD }),
    (err) => err.response?.status === 400 && /current password is incorrect/i.test(err.response.data.message)
  );
  assert.equal(getStoredAdminToken(), 'access-1', 'still signed in');
  assert.ok(store.get('adminUser'));
  assert.equal(calls.includes('/admin/auth/refresh'), false, 'no refresh attempt');
  assert.equal(calls.includes('/admin/auth/logout'), false, 'no sign-out');
});

test('a mismatched confirmation refused by the server also keeps the session', async () => {
  await signIn();
  await assert.rejects(
    adminApiService.changeAdminPassword({ currentPassword: 'Old!Passw0rd', newPassword: NEW_PASSWORD, confirmPassword: 'Different!Passw0rd1' }),
    (err) => err.response?.status === 400 && /do not match/.test(err.response.data.message)
  );
  assert.equal(getStoredAdminToken(), 'access-1');
  assert.equal(calls.includes('/admin/auth/logout'), false);
});

test('after the change the old session token is refused by the server', async () => {
  await signIn();
  await adminApiService.changeAdminPassword({ currentPassword: 'Old!Passw0rd', newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
  assert.equal(sessionEnded, true);
  // Another tab still holding the old token gets 401 from the server
  await assert.rejects(
    axios.post('https://api.example.test/api/v1/admin/auth/change-password', {}, { headers: { Authorization: 'Bearer access-1' }, __skipAuthRetry: true }),
    (err) => err.response?.status === 401
  );
});
