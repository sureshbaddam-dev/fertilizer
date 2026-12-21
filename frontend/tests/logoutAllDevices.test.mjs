// "Log out of all devices": the website asks the server to end every session of the shop, then forgets the
// signed-in user in this browser. If the server refuses or cannot be reached, this browser stays signed in
// (nothing was ended), so the user can try again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import axios from 'axios';

// The app imports './authService' without an extension (the bundler resolves it); do the same here
register('data:text/javascript,' + encodeURIComponent(`
export async function resolve(specifier, context, next) {
  try { return await next(specifier, context); }
  catch (err) {
    if (specifier.startsWith('.') && !/\\.[cm]?js$/.test(specifier)) return next(specifier + '.js', context);
    throw err;
  }
}`));

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
  clear: () => store.clear(),
};
const SIGNED_IN = JSON.stringify({ _id: 'u1', ownerName: 'Test shop' });
const ok = (config, data) => ({ data, status: 200, statusText: 'OK', headers: {}, config });

axios.defaults.adapter = async (config) => ok(config, { data: { csrfToken: 't' } });
const { apiClient } = await import('../src/services/apiClient.js');
const { authService } = await import('../src/services/authService.js');

test('log out of all devices calls the server once, then signs this browser out', async () => {
  const calls = [];
  apiClient.defaults.adapter = async (config) => {
    calls.push(`${config.method.toUpperCase()} ${config.url}`);
    if (config.url.includes('/csrf-token')) return ok(config, { data: { csrfToken: 't' } });
    return ok(config, { success: true, message: 'Signed out on all devices.' });
  };
  store.set('vedixa_user', SIGNED_IN);
  let told = 0;
  const stop = authService.subscribe(() => { told += 1; });

  await authService.logoutAllDevices();
  stop();

  assert.deepEqual(calls.filter((c) => c.includes('/auth/logout')), ['POST /auth/logout-all']);
  assert.equal(store.get('vedixa_user'), undefined, 'the signed-in user is forgotten in this browser');
  assert.ok(told >= 1, 'the app is told the user signed out');
});

test('if the server cannot end the sessions, this browser stays signed in and the error reaches the page', async () => {
  apiClient.defaults.adapter = async (config) => {
    if (config.url.includes('/csrf-token')) return ok(config, { data: { csrfToken: 't' } });
    const error = new Error('Network Error');
    error.config = config;
    error.code = 'ERR_NETWORK';
    throw error;
  };
  store.set('vedixa_user', SIGNED_IN);

  await assert.rejects(() => authService.logoutAllDevices());
  assert.equal(store.get('vedixa_user'), SIGNED_IN, 'still signed in here; nothing was ended');
});
