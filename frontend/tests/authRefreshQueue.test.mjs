// Signed-out start-up: several requests get 401 while the one session refresh is refused. Every one of them
// must settle (as a refusal). A request whose 401 arrived just after the waiting requests were answered, while
// the client was still finishing the failed refresh, used to be queued forever, so start-up never finished
// and the sign-in page stayed on "Preparing your workspace...".
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate, setTimeout } from 'node:timers';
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

const hops = (n) => new Promise((resolve) => {
  const step = (left) => (left <= 0 ? resolve() : setImmediate(() => step(left - 1)));
  step(n);
});
const unauthorized = (config, message) => {
  const error = new Error(message);
  error.config = config;
  error.response = { status: 401, data: { success: false, message }, headers: {}, config };
  return error;
};

test('every request settles when the session refresh is refused, whenever its 401 arrives', async () => {
  // Fake network: CSRF token for the refresh call, 401 for everything else
  axios.defaults.adapter = async (config) => ({ data: { data: { csrfToken: 't' } }, status: 200, statusText: 'OK', headers: {}, config });
  const { apiClient } = await import('../src/services/apiClient.js');
  let refreshAnswered = null;
  apiClient.defaults.adapter = async (config) => {
    if (config.url.includes('/auth/refresh')) {
      await hops(1);
      refreshAnswered?.();
      throw unauthorized(config, 'Refresh token missing');
    }
    if (config.url.includes('/csrf-token')) return { data: { data: { csrfToken: 't' } }, status: 200, statusText: 'OK', headers: {}, config };
    if (config.lateBy !== undefined) {
      await new Promise((resolve) => { refreshAnswered = resolve; });
      await hops(config.lateBy);
    }
    throw unauthorized(config, 'Please log in');
  };

  const stuck = [];
  for (let lateBy = 0; lateBy <= 12; lateBy += 1) {
    for (let round = 0; round < 5; round += 1) {
      refreshAnswered = null;
      const first = apiClient.get('/auth/me');
      const late = apiClient.get('/auth/me', { lateBy });
      const outcome = await Promise.race([
        Promise.allSettled([first, late]).then((r) => r.map((x) => x.status)),
        new Promise((resolve) => { setTimeout(() => resolve('STUCK'), 1000); }),
      ]);
      if (outcome === 'STUCK') stuck.push(lateBy);
      else assert.deepEqual(outcome, ['rejected', 'rejected']);
      if (outcome === 'STUCK') break; // the client is now wedged; later rounds would only repeat it
    }
    if (stuck.length) break;
  }
  assert.deepEqual(stuck, [], `requests never settled when the late 401 came ${stuck[0]} event-loop turns after the refusal`);
});
