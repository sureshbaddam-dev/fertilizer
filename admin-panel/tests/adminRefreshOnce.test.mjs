// The server accepts each admin refresh cookie once; seeing a used one again ends every admin session.
// The route guard's session check and the API client's "expired token" retry used to send their own
// refresh requests, so two of them at the same time (React StrictMode mounting the guard twice, or a
// page request getting 401 while the guard re-checks) signed the admin out straight after sign-in.
// All refreshes must now share one request at a time, and later refreshes must still reach the server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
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

// Fake server with the real rule: each refresh cookie works once, and a reused one ends the session
let cookie = 1;
const used = new Set();
let refreshCalls = 0;
let sessionEnded = false;
let currentAccess = 'access-1';
const reply = (config, status, data) => {
  if (status < 400) return { data, status, statusText: 'OK', headers: {}, config };
  const error = new Error(`status ${status}`);
  error.config = config;
  error.response = { status, data, headers: {}, config };
  throw error;
};
axios.defaults.adapter = async (config) => {
  const url = String(config.url);
  if (url.includes('/auth/csrf-token')) return reply(config, 200, { data: { csrfToken: 'csrf' } });
  if (url.includes('/auth/refresh')) {
    refreshCalls += 1;
    const sent = cookie;
    await wait(20);
    if (sessionEnded || used.has(sent)) { sessionEnded = true; return reply(config, 401, { message: 'Admin session has ended' }); }
    used.add(sent);
    cookie += 1;
    currentAccess = `access-${cookie}`;
    return reply(config, 200, { data: { accessToken: currentAccess, user: { _id: 'a1', role: 'super_admin' } } });
  }
  if (url.includes('/dashboard/stats')) {
    const auth = config.headers?.Authorization || config.headers?.get?.('Authorization');
    if (auth !== `Bearer ${currentAccess}`) return reply(config, 401, { message: 'Token expired' });
    return reply(config, 200, { data: { ok: true } });
  }
  return reply(config, 404, { message: 'not in this test' });
};

const { adminApiService } = await import('../src/services/adminApiService.js');
// Each test starts with a live session, so a failure in one test does not cause the next one to fail
const freshSession = () => { sessionEnded = false; used.clear(); refreshCalls = 0; };

test('two session checks at the same time send one refresh and both succeed (StrictMode double mount)', async () => {
  freshSession();
  const [a, b] = await Promise.all([adminApiService.refreshAdminToken(), adminApiService.refreshAdminToken()]);
  assert.equal(refreshCalls, 1);
  assert.equal(a.user.role, 'super_admin');
  assert.equal(b.user.role, 'super_admin');
  assert.equal(sessionEnded, false);
});

test('a page request with an expired token and the guard check at the same time share one refresh', async () => {
  freshSession();
  currentAccess = 'rotated-on-server'; // the token the page holds is no longer accepted
  const [stats, check] = await Promise.all([adminApiService.getDashboardStats(), adminApiService.refreshAdminToken()]);
  assert.equal(refreshCalls, 1);
  assert.equal(sessionEnded, false);
  assert.ok(stats);
  assert.equal(check.user.role, 'super_admin');
});

test('a refresh after the previous one finished still reaches the server (nothing is cached)', async () => {
  freshSession();
  await adminApiService.refreshAdminToken();
  await adminApiService.refreshAdminToken();
  assert.equal(refreshCalls, 2);
  assert.equal(sessionEnded, false);
});
