// Two admin tabs share one refresh cookie, and the server accepts each refresh cookie only once: seeing a
// used one again ends every admin session. When two tabs refresh at the same moment (for example when the
// browser restores both tabs), both requests carry the same cookie, the second is refused as a copy, and the
// admin is signed out everywhere. Refreshes in different tabs must therefore never overlap.
//
// Each "tab" here is a separate copy of adminApiService.js with its own memory and its own axios instance.
// What real tabs share is shared here too: the browser cookie jar (read when a request is sent, updated
// when a response arrives) and the same-origin Web Locks (navigator.locks).
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import axios from 'axios';

register('data:text/javascript,' + encodeURIComponent(`
export async function resolve(specifier, context, next) {
  // A tab's copy of the service gets its own axios instance (as each browser tab has its own)
  const tab = /[?&]tab=(\\w+)/.exec(context.parentURL || '')?.[1];
  if (specifier === 'axios' && tab) {
    const real = await next('axios', context);
    const source = 'import axios from ' + JSON.stringify(real.url) + '; /* tab ' + tab + ' */ export default axios.create();';
    return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
  }
  return next(specifier, context);
}
export async function load(url, context, next) {
  const result = await next(url, context);
  if (!url.split('?')[0].endsWith('/src/services/adminApiService.js')) return result;
  // Vite's import.meta.env does not exist in Node: give the file a reserved test address
  const env = JSON.stringify({ VITE_API_URL: 'https://api.example.test', PROD: false, DEV: true });
  return { ...result, format: 'module', source: String(result.source).replaceAll('import.meta.env', '(' + env + ')') };
}`));

const store = new Map();
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
};

// The fake network keeps real time even while a test moves the page's clock forward by hand
const realSetTimeout = globalThis.setTimeout;
const delay = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));
const settle = async (rounds = 20) => { for (let i = 0; i < rounds; i += 1) await new Promise((r) => setImmediate(r)); };

// Same-origin Web Locks: one holder per name at a time, the rest wait in order (as in the browser)
const lockQueues = new Map();
let lockHolders = 0;
let maxLockHolders = 0;
const webLocks = {
  request(name, callback) {
    const previous = lockQueues.get(name) || Promise.resolve();
    const run = previous.then(async () => {
      lockHolders += 1; maxLockHolders = Math.max(maxLockHolders, lockHolders);
      try { return await callback(); } finally { lockHolders -= 1; }
    });
    lockQueues.set(name, run.catch(() => {}));
    return run;
  },
};
const setWebLocks = (locks) => Object.defineProperty(globalThis, 'navigator', { value: locks ? { locks } : {}, configurable: true, writable: true });
setWebLocks(webLocks);

// Fake server + browser cookie jar, with the real rule: each refresh cookie works once
let cookie = 1;
const used = new Set();
let sessionEnded = false;
let sentCookies = [];
let nextRefresh = null; // 'stall' | 'fail' for the next refresh only
let stallCsrf = null; // a promise the CSRF token request waits for
let abortedRefreshes = 0;
const freshSession = () => {
  cookie = 1; used.clear(); sessionEnded = false; sentCookies = []; maxLockHolders = 0;
  nextRefresh = null; stallCsrf = null; abortedRefreshes = 0;
};
const reply = (config, status, data) => {
  if (status < 400) return { data, status, statusText: 'OK', headers: {}, config };
  const error = new Error(`status ${status}`);
  error.config = config;
  error.response = { status, data, headers: {}, config };
  throw error;
};
axios.defaults.adapter = async (config) => {
  const url = String(config.url);
  if (url.includes('/auth/csrf-token')) {
    if (stallCsrf) await stallCsrf;
    return reply(config, 200, { data: { csrfToken: 'csrf' } });
  }
  if (url.includes('/auth/refresh')) {
    const sent = cookie; // the browser attaches the cookie it holds when the request leaves
    sentCookies.push(sent);
    const mode = nextRefresh; nextRefresh = null;
    if (mode === 'stall') {
      // No answer arrives; only cancelling the request ends it (as a browser does with an aborted request)
      return new Promise((_resolve, reject) => {
        config.signal?.addEventListener('abort', () => { abortedRefreshes += 1; reject(Object.assign(new Error('canceled'), { code: 'ERR_CANCELED', config })); });
      });
    }
    await delay(30); // network and server time
    if (mode === 'fail') return reply(config, 503, { message: 'Service unavailable' });
    if (sessionEnded || used.has(sent)) {
      sessionEnded = true; // a used cookie seen again: the server ends every admin session
      return reply(config, 401, { message: 'Unauthorized. Admin session has ended. Please log in again.' });
    }
    used.add(sent);
    cookie += 1; // Set-Cookie: the jar holds the new cookie before the page sees the response
    return reply(config, 200, { data: { accessToken: `access-${cookie}`, user: { _id: 'a1', role: 'super_admin' } } });
  }
  return reply(config, 404, { message: 'not in this test' });
};

const tab1 = (await import('../src/services/adminApiService.js?tab=one')).adminApiService;
const tab2 = (await import('../src/services/adminApiService.js?tab=two')).adminApiService;
const tab3 = (await import('../src/services/adminApiService.js?tab=three')).adminApiService;
const messages = (results) => JSON.stringify(results.map((r) => r.reason?.response?.data?.message || r.reason?.message));

test('two tabs refresh at the same moment: both stay signed in, and the second request carries the new cookie', async () => {
  freshSession();
  const results = await Promise.allSettled([tab1.refreshAdminToken(), tab2.refreshAdminToken()]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'fulfilled'], 'a tab was signed out: ' + messages(results));
  assert.equal(sessionEnded, false, 'the server ended every admin session');
  assert.deepEqual(sentCookies, [1, 2], 'the two refreshes overlapped and sent the same cookie');
  assert.equal(maxLockHolders, 1);
});

test('refreshes in two tabs one after the other keep working (each uses the newest cookie)', async () => {
  freshSession();
  await tab1.refreshAdminToken();
  await tab2.refreshAdminToken();
  await tab1.refreshAdminToken();
  assert.deepEqual(sentCookies, [1, 2, 3]);
  assert.equal(sessionEnded, false);
});

test('many refreshes at once in three tabs: one request per tab, one at a time, nobody signed out', async () => {
  freshSession();
  const results = await Promise.allSettled([tab1, tab2, tab3, tab1, tab2, tab3].map((tab) => tab.refreshAdminToken()));
  assert.ok(results.every((r) => r.status === 'fulfilled'), 'a tab was signed out: ' + messages(results));
  assert.deepEqual(sentCookies, [1, 2, 3]);
  assert.equal(sessionEnded, false);
  assert.equal(maxLockHolders, 1);
});

test('two checks in the same tab still share one request', async () => {
  freshSession();
  await Promise.all([tab1.refreshAdminToken(), tab1.refreshAdminToken()]);
  assert.deepEqual(sentCookies, [1]);
  assert.equal(sessionEnded, false);
});

test('a failed refresh reaches its caller, and the next tab can still refresh', async () => {
  freshSession();
  nextRefresh = 'fail';
  const [first, second] = await Promise.allSettled([tab1.refreshAdminToken(), tab2.refreshAdminToken()]);
  assert.equal(first.status, 'rejected');
  assert.equal(first.reason?.response?.status, 503);
  assert.equal(second.status, 'fulfilled', 'the waiting tab was blocked by the failed one: ' + messages([second]));
  assert.deepEqual(sentCookies, [1, 1], 'the failed refresh did not use up the cookie, so the next tab may send it');
  assert.equal(sessionEnded, false);
});

test('a refresh with no answer is cancelled after 15 seconds, and the waiting tab then goes ahead', async () => {
  freshSession();
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    nextRefresh = 'stall';
    let firstDone = false;
    const first = tab1.refreshAdminToken().finally(() => { firstDone = true; });
    first.catch(() => {});
    const second = tab2.refreshAdminToken();
    await settle();
    assert.deepEqual(sentCookies, [1], 'the second tab must wait while the first refresh is running');
    mock.timers.tick(14999);
    await settle();
    assert.equal(firstDone, false, 'given up before the 15-second limit');
    mock.timers.tick(1);
    await assert.rejects(first, (err) => err.code === 'ECONNABORTED');
    assert.equal(abortedRefreshes, 1, 'the stalled request was not cancelled');
    const result = await second;
    assert.equal(result.user.role, 'super_admin');
    assert.deepEqual(sentCookies, [1, 1]);
    assert.equal(sessionEnded, false);
  } finally {
    mock.timers.reset();
  }
});

test('a refresh still waiting for its CSRF token when the limit is reached is never sent', async () => {
  freshSession();
  const tab4 = (await import('../src/services/adminApiService.js?tab=four')).adminApiService; // no CSRF token yet
  let releaseCsrf;
  stallCsrf = new Promise((resolve) => { releaseCsrf = resolve; });
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = tab4.refreshAdminToken();
    pending.catch(() => {});
    await settle();
    mock.timers.tick(15000);
    await assert.rejects(pending, (err) => err.code === 'ECONNABORTED');
  } finally {
    mock.timers.reset();
  }
  releaseCsrf();
  await delay(50);
  assert.deepEqual(sentCookies, [], 'the refresh was sent after it had been given up');
});

test('a browser without Web Locks still refreshes normally in a single tab', async () => {
  freshSession();
  setWebLocks(null);
  try {
    const result = await tab1.refreshAdminToken();
    assert.equal(result.user.role, 'super_admin');
    assert.deepEqual(sentCookies, [1]);
  } finally {
    setWebLocks(webLocks);
  }
});

test('a browser that refuses the lock (for example a sandboxed page) still refreshes', async () => {
  freshSession();
  setWebLocks({ request: () => Promise.reject(Object.assign(new Error('The request is denied'), { name: 'SecurityError' })) });
  try {
    const result = await tab1.refreshAdminToken();
    assert.equal(result.user.role, 'super_admin');
    assert.deepEqual(sentCookies, [1]);
  } finally {
    setWebLocks(webLocks);
  }
});
