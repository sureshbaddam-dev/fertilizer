// Website tabs share one refresh cookie, and the server erases the session when a refresh cookie that was
// already replaced comes back. When two tabs refresh at the same moment (for example the morning after the
// day-long access cookie ran out, when the browser reopens several tabs), both requests carry the same cookie,
// the second is refused, and the shop is signed out everywhere. Refreshes in different tabs must never overlap.
//
// Each "tab" here is a separate copy of authService.js and apiClient.js with its own memory and its own axios
// instance. What real tabs share is shared here too: the browser cookie jar (read when a request is sent,
// updated when a response arrives), localStorage, and the same-origin Web Locks (navigator.locks).
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import process from 'node:process';
import { setImmediate } from 'node:timers';
import axios from 'axios';

register('data:text/javascript,' + encodeURIComponent(`
export async function resolve(specifier, context, next) {
  // A tab's copy of a module imports the same tab's copies of the app files next to it
  const tab = /[?&]tab=(\\w+)/.exec(context.parentURL || '')?.[1];
  if (specifier.startsWith('.')) {
    // The app imports './authService' without an extension (the bundler resolves it); do the same here
    const withExt = /\\.[cm]?js$/.test(specifier) ? specifier : specifier + '.js';
    const resolved = await next(withExt, context);
    if (tab && /\\/src\\//.test(resolved.url) && !/[?&]tab=/.test(resolved.url)) return { ...resolved, url: resolved.url + '?tab=' + tab };
    return resolved;
  }
  return next(specifier, context);
}`));

process.env.VITE_API_BASE_URL = 'https://api.example.test'; // reserved test address; the fake network below answers
const store = new Map();
globalThis.localStorage = {
  getItem: (k) => store.get(k) ?? null,
  setItem: (k, v) => { store.set(k, String(v)); },
  removeItem: (k) => { store.delete(k); },
  clear: () => store.clear(),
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

// Fake server + browser cookie jar, with the website's rule: a refresh cookie that was replaced erases the session
let cookie = 1;
let sessionErased = false;
let sentCookies = [];
let nextRefresh = null; // 'stall' | 'fail' for the next refresh only
let stallCsrf = null; // a promise the CSRF token request waits for
let abortedRefreshes = 0;
const SHOP_USER = JSON.stringify({ _id: 'u1', id: 'u1', ownerName: 'Test Shop', role: 'user' });
const freshSession = () => {
  cookie = 1; sessionErased = false; sentCookies = []; maxLockHolders = 0;
  nextRefresh = null; stallCsrf = null; abortedRefreshes = 0;
  globalThis.localStorage.setItem('vedixa_user', SHOP_USER); // the signed-in shop, as the app keeps it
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
    return reply(config, 200, { success: true, data: { csrfToken: 'csrf' } });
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
    if (mode === 'fail') return reply(config, 503, { success: false, message: 'Service unavailable' });
    // A successful refresh moves the jar on to a new cookie, so an older cookie here was already replaced
    if (sessionErased || sent !== cookie) {
      sessionErased = true;
      return reply(config, 401, { success: false, message: 'Refresh token has been revoked or expired. Please log in again.' });
    }
    cookie += 1; // Set-Cookie: the jar holds the new cookie before the page sees the response
    return reply(config, 200, { success: true, data: { user: JSON.parse(SHOP_USER), accessToken: `access-${cookie}`, csrfToken: 'csrf' } });
  }
  return reply(config, 404, { success: false, message: 'not in this test' });
};

const tab = async (name) => (await import(`../src/services/authService.js?tab=${name}`)).authService;
const tab1 = await tab('one');
const tab2 = await tab('two');
const tab3 = await tab('three');
const messages = (results) => JSON.stringify(results.map((r) => r.reason?.message));

test('two tabs refresh at the same moment: both stay signed in, and the second request carries the new cookie', async () => {
  freshSession();
  const results = await Promise.allSettled([tab1.refreshToken(), tab2.refreshToken()]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'fulfilled'], 'a tab was signed out: ' + messages(results));
  assert.equal(sessionErased, false, 'the server erased the session');
  assert.deepEqual(sentCookies, [1, 2], 'the two refreshes overlapped and sent the same cookie');
  assert.equal(maxLockHolders, 1);
  assert.ok(globalThis.localStorage.getItem('vedixa_user'), 'the shop was signed out');
});

test('refreshes in two tabs one after the other keep working (each uses the newest cookie)', async () => {
  freshSession();
  await tab1.refreshToken();
  await tab2.refreshToken();
  await tab1.refreshToken();
  assert.deepEqual(sentCookies, [1, 2, 3]);
  assert.equal(sessionErased, false);
});

test('many refreshes at once in three tabs: one request per tab, one at a time, nobody signed out', async () => {
  freshSession();
  const results = await Promise.allSettled([tab1, tab2, tab3, tab1, tab2, tab3].map((t) => t.refreshToken()));
  assert.ok(results.every((r) => r.status === 'fulfilled'), 'a tab was signed out: ' + messages(results));
  assert.deepEqual(sentCookies, [1, 2, 3]);
  assert.equal(sessionErased, false);
  assert.equal(maxLockHolders, 1);
});

test('two refreshes at once in the same tab share one request', async () => {
  freshSession();
  await Promise.all([tab1.refreshToken(), tab1.refreshToken()]);
  assert.deepEqual(sentCookies, [1]);
  assert.equal(sessionErased, false);
});

test('a failed refresh reaches its caller without ending the session, and the next tab can still refresh', async () => {
  freshSession();
  nextRefresh = 'fail';
  const [first, second] = await Promise.allSettled([tab1.refreshToken(), tab2.refreshToken()]);
  assert.equal(first.status, 'rejected');
  assert.equal(first.reason?.statusCode, 503);
  assert.equal(second.status, 'fulfilled', 'the waiting tab was blocked by the failed one: ' + messages([second]));
  assert.deepEqual(sentCookies, [1, 1], 'the failed refresh did not use up the cookie, so the next tab may send it');
  assert.equal(sessionErased, false);
  assert.ok(globalThis.localStorage.getItem('vedixa_user'), 'a server problem must not sign the shop out');
});

test('a refresh with no answer is cancelled after 15 seconds without signing out, and the waiting tab then goes ahead', async () => {
  freshSession();
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    nextRefresh = 'stall';
    let firstDone = false;
    const first = tab1.refreshToken().finally(() => { firstDone = true; });
    first.catch(() => {});
    const second = tab2.refreshToken();
    await settle();
    assert.deepEqual(sentCookies, [1], 'the second tab must wait while the first refresh is running');
    mock.timers.tick(14999);
    await settle();
    assert.equal(firstDone, false, 'given up before the 15-second limit');
    mock.timers.tick(1);
    await assert.rejects(first, (err) => err.code === 'ECONNABORTED' && err.statusCode === 408);
    assert.equal(abortedRefreshes, 1, 'the stalled request was not cancelled');
    assert.ok(globalThis.localStorage.getItem('vedixa_user'), 'a time-out must not sign the shop out');
    const result = await second;
    assert.equal(result.user.ownerName, 'Test Shop');
    assert.deepEqual(sentCookies, [1, 1]);
    assert.equal(sessionErased, false);
  } finally {
    mock.timers.reset();
  }
});

test('a refresh still waiting for its CSRF token when the limit is reached is never sent', async () => {
  freshSession();
  const tab4 = await tab('four'); // a tab without a CSRF token yet
  let releaseCsrf;
  stallCsrf = new Promise((resolve) => { releaseCsrf = resolve; });
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const pending = tab4.refreshToken();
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
  assert.ok(globalThis.localStorage.getItem('vedixa_user'));
});

test('a browser without Web Locks still refreshes normally in a single tab', async () => {
  freshSession();
  setWebLocks(null);
  try {
    const result = await tab1.refreshToken();
    assert.equal(result.user.ownerName, 'Test Shop');
    assert.deepEqual(sentCookies, [1]);
  } finally {
    setWebLocks(webLocks);
  }
});

test('a browser that refuses the lock (for example a sandboxed page) still refreshes', async () => {
  freshSession();
  setWebLocks({ request: () => Promise.reject(Object.assign(new Error('The request is denied'), { name: 'SecurityError' })) });
  try {
    const result = await tab1.refreshToken();
    assert.equal(result.user.ownerName, 'Test Shop');
    assert.deepEqual(sentCookies, [1]);
  } finally {
    setWebLocks(webLocks);
  }
});

test('a refused session still signs the shop out (the server check is unchanged)', async () => {
  freshSession();
  sessionErased = true;
  await assert.rejects(tab1.refreshToken(), (err) => err.statusCode === 401);
  assert.equal(globalThis.localStorage.getItem('vedixa_user'), null);
});
