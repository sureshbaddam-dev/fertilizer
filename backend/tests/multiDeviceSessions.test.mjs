// Multi-device sessions: each signed-in device (browser or phone) has its own session. Devices refresh and
// sign out independently; a reused refresh token ends only its own device's session; "log out of all
// devices", password change and password reset end all of them; access tokens stop with their session.
// Also the 7-day migration from the earlier one-refresh-token-per-shop design.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import './helpers/allowManyLogins.mjs';
import { connectTestDb, closeTestDb } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';
import { startServer } from './helpers/http.mjs';

const { User } = await import('../src/modules/auth/user.model.js');
const { UserSession, AuthMigrationState } = await import('../src/modules/auth/userSession.model.js');
const { sessionService, clearMigrationCache, hashValue } = await import('../src/modules/auth/session.service.js');
const { redisService } = await import('../src/services/redis.service.js');
const jwtUtils = await import('../src/utils/jwt.utils.js');
const { default: bcrypt } = await import('bcryptjs');
const { default: jwt } = await import('jsonwebtoken');

const ORIGIN = 'https://shop.example.test';
const PASSWORD = 'Sh0p!pass-test';
let server;
let shop;

/** A browser: keeps cookies (shared by its tabs), sends the CSRF token, like the website. */
const browser = () => {
  const jar = new Map();
  let csrf = null;
  const call = async (method, path, body) => {
    if (!csrf && method !== 'GET') await call('GET', '/auth/csrf-token');
    const headers = { origin: ORIGIN, 'user-agent': 'Mozilla/5.0 (Windows NT 10.0) test-browser' };
    if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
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
  return {
    kind: 'browser', jar, call,
    login: () => call('POST', '/auth/login', { mobile: shop.user.mobile, password: PASSWORD }),
    refresh: () => call('POST', '/auth/refresh', {}),
    me: () => call('GET', '/auth/me'),
    logout: () => call('POST', '/auth/logout', {}),
    logoutAll: () => call('POST', '/auth/logout-all', {}),
    get refreshToken() { return jar.get('refreshToken'); },
    get accessToken() { return jar.get('token'); },
    nextDay() { jar.delete('token'); }, // the day-long access cookie has run out
  };
};

/** The mobile app: no cookies, no Origin; tokens from the reply body, sent as Bearer. */
const phone = () => {
  const tokens = { access: null, refresh: null };
  const call = async (method, path, body, bearer = tokens.access) => {
    const headers = { 'user-agent': 'VEDIXA-Mobile/1.0 (Android) test-phone' };
    if (bearer) headers.authorization = `Bearer ${bearer}`;
    const res = await server.request(method, path, { body, headers });
    if (res.status === 200 && res.data?.accessToken) {
      tokens.access = res.data.accessToken;
      if (res.data.refreshToken) tokens.refresh = res.data.refreshToken;
    }
    return res;
  };
  return {
    kind: 'phone', tokens, call,
    login: () => call('POST', '/auth/login', { mobile: shop.user.mobile, password: PASSWORD }, null),
    refresh: () => call('POST', '/auth/refresh', { refreshToken: tokens.refresh }, tokens.refresh),
    me: () => call('GET', '/auth/me'),
    logout: () => call('POST', '/auth/logout', { refreshToken: tokens.refresh }),
    logoutAll: () => call('POST', '/auth/logout-all', {}),
    get refreshToken() { return tokens.refresh; },
    get accessToken() { return tokens.access; },
    nextDay() {},
  };
};

const signedIn = async (...devices) => {
  for (const d of devices) {
    const res = await d.login();
    assert.equal(res.status, 200, res.text);
  }
  return devices;
};
const meStatus = async (d) => (await d.me()).status;
/** Can this device still continue the next day (a refresh with its current refresh token)? */
const canContinue = async (d) => { d.nextDay(); return (await d.refresh()).status === 200 && (await d.me()).status === 200; };
const sidOf = (token) => jwt.decode(token)?.sid;
const activeSessions = () => UserSession.countDocuments({ userId: shop.userId, revokedAt: null });
/** A refresh token from before multi-device sessions, stored on the user as the old code did. */
const legacySession = async () => {
  const refreshToken = jwtUtils.generateRefreshToken(shop.userId.toString());
  const accessToken = jwtUtils.generateAccessToken(shop.userId.toString(), shop.user.role);
  await User.updateOne({ _id: shop.userId }, { $set: { currentRefreshToken: refreshToken } });
  return { refreshToken, accessToken };
};
const browserWithCookie = (refreshToken) => { const b = browser(); b.jar.set('refreshToken', refreshToken); return b; };

before(async () => {
  await connectTestDb();
  server = await startServer();
});
after(async () => { await server.close(); await closeTestDb(); });
beforeEach(async () => {
  // A new shop for every test, so no shop reaches the per-account sign-in limit (15 per window).
  shop = await createShop('Devices');
  await User.updateOne({ _id: shop.userId }, { passwordHash: await bcrypt.hash(PASSWORD, 4) });
  await UserSession.deleteMany({});
  await AuthMigrationState.deleteMany({});
  delete process.env.LEGACY_SESSIONS_UNTIL;
  clearMigrationCache();
});

test('desktop and mobile stay signed in together; each refreshes on its own', async () => {
  const [desktop, mobile] = await signedIn(browser(), phone());
  assert.notEqual(sidOf(desktop.refreshToken), sidOf(mobile.refreshToken), 'each device has its own session');
  for (let day = 0; day < 3; day += 1) {
    assert.equal(await canContinue(desktop), true, `desktop, day ${day}`);
    assert.equal(await canContinue(mobile), true, `mobile, day ${day}`);
  }
  const sessions = await UserSession.find({ userId: shop.userId }).lean();
  assert.deepEqual(sessions.map((s) => s.client).sort(), ['app', 'web']);
  assert.ok(sessions.every((s) => !JSON.stringify(s).includes(desktop.refreshToken)), 'no token is stored, only hashes');
});

test('two desktop browsers and three phones: signing in on one never signs out another', async () => {
  const devices = [browser(), browser(), phone(), phone(), phone()];
  for (const d of devices) {
    assert.equal((await d.login()).status, 200);
    for (const other of devices.filter((x) => x !== d && x.accessToken)) assert.equal(await meStatus(other), 200);
  }
  for (const d of devices) assert.equal(await canContinue(d), true);
  assert.equal(await activeSessions(), 5);
});

test('every refresh token is unique, even for sign-ins in the same second', async () => {
  const [a, b] = await signedIn(browser(), browser());
  assert.notEqual(a.refreshToken, b.refreshToken);
  const claims = jwt.decode(a.refreshToken);
  assert.ok(claims.sid && claims.jti, 'refresh tokens carry a session id and a token id');
  assert.equal(jwt.decode(a.accessToken).sid, claims.sid, 'the access token names the same session');
});

test('a refresh on one device does not change another device\'s session', async () => {
  const [desktop, mobile] = await signedIn(browser(), phone());
  const before = await UserSession.findById(sidOf(mobile.refreshToken)).lean();
  assert.equal(await canContinue(desktop), true);
  const afterRefresh = await UserSession.findById(sidOf(mobile.refreshToken)).lean();
  assert.equal(afterRefresh.refreshJtiHash, before.refreshJtiHash);
  assert.equal(await canContinue(mobile), true);
});

test('the same refresh token sent twice at once: one succeeds, the reuse ends only that device', async () => {
  const [desktop, other] = await signedIn(browser(), phone());
  desktop.nextDay();
  const copy = browserWithCookie(desktop.refreshToken);
  const [a, b] = await Promise.all([desktop.refresh(), copy.refresh()]);
  assert.deepEqual([a.status, b.status].sort(), [200, 401], 'exactly one exchange of the same token succeeds');
  const session = await UserSession.findById(sidOf(desktop.refreshToken)).lean();
  assert.equal(session.revokedAt instanceof Date, true, 'the reused session ended');
  assert.equal(session.revokeReason, 'reuse');
  assert.equal(await canContinue(desktop), false);
  assert.equal(await canContinue(other), true, 'the other device is not affected');
});

test('concurrent database updates: of 20 exchanges of one token exactly one succeeds; 10 devices at once all succeed', async () => {
  const [d] = await signedIn(browser());
  const { sid, jti } = jwt.decode(d.refreshToken);
  const results = await Promise.all(Array.from({ length: 20 }, () => sessionService.rotate(sid, shop.userId, jti)));
  assert.equal(results.filter((r) => r.ok).length, 1);
  assert.equal((await UserSession.findById(sid).lean()).revokeReason, 'reuse');

  const devices = await signedIn(...Array.from({ length: 10 }, () => browser()));
  devices.forEach((x) => x.nextDay());
  const statuses = await Promise.all(devices.map((x) => x.refresh().then((r) => r.status)));
  assert.deepEqual(statuses, Array(10).fill(200));
});

test('a stolen refresh token used after the device moved on is refused and ends that device only', async () => {
  const [desktop, mobile] = await signedIn(browser(), phone());
  const stolen = desktop.refreshToken;
  assert.equal(await canContinue(desktop), true); // the device exchanged the token
  const thief = browserWithCookie(stolen);
  assert.equal((await thief.refresh()).status, 401);
  assert.equal(await meStatus(desktop), 401, 'the access token of the ended session stops at once');
  assert.equal(await canContinue(desktop), false);
  assert.equal(await canContinue(mobile), true);

  // The thief going first: the real device's next refresh is the reuse, and the thief's session ends too
  const [laptop] = await signedIn(browser());
  const thief2 = browserWithCookie(laptop.refreshToken);
  assert.equal((await thief2.refresh()).status, 200);
  laptop.nextDay();
  assert.equal((await laptop.refresh()).status, 401);
  assert.equal(await meStatus(thief2), 401);
  assert.equal(await canContinue(mobile), true);
});

test('signing out ends only that device (browser and phone)', async () => {
  const [desktop, mobile, laptop] = await signedIn(browser(), phone(), browser());
  const desktopAccess = desktop.accessToken;
  const desktopRefresh = desktop.refreshToken;
  assert.equal((await desktop.logout()).status, 200);
  assert.equal(desktop.refreshToken, undefined, 'this browser\'s cookies are cleared');
  const stale = browser(); stale.jar.set('token', desktopAccess);
  assert.equal(await meStatus(stale), 401, 'the signed-out access token stops at once');
  assert.equal((await browserWithCookie(desktopRefresh).refresh()).status, 401);
  assert.equal(await canContinue(mobile), true);
  assert.equal(await canContinue(laptop), true);

  const phoneRefresh = mobile.refreshToken;
  assert.equal((await mobile.logout()).status, 200);
  assert.equal(await meStatus(mobile), 401);
  const replay = phone(); replay.tokens.refresh = phoneRefresh;
  assert.equal((await replay.refresh()).status, 401);
  assert.equal(await canContinue(laptop), true);
  assert.equal(await activeSessions(), 1);
});

test('log out of all devices ends every session; signing in again works', async () => {
  const [desktop, mobile, laptop] = await signedIn(browser(), phone(), browser());
  const legacy = await legacySession();
  assert.equal((await mobile.logoutAll()).status, 200);
  assert.equal(await activeSessions(), 0);
  for (const d of [desktop, mobile, laptop]) {
    assert.equal(await meStatus(d), 401);
    assert.equal(await canContinue(d), false);
  }
  const old = phone(); old.tokens.access = legacy.accessToken;
  assert.equal(await meStatus(old), 401, 'an access token without a session id issued before is refused too');
  assert.equal((await browserWithCookie(legacy.refreshToken).refresh()).status, 401, 'the old stored token is gone');
  const [again] = await signedIn(browser());
  assert.equal(await canContinue(again), true);
  assert.equal((await browser().call('POST', '/auth/logout-all', {})).status, 401, 'needs a signed-in device');
});

test('a password reset ends every session', async () => {
  const [desktop, mobile] = await signedIn(browser(), phone());
  const resetToken = crypto.randomBytes(24).toString('hex');
  await redisService.set(`reset_token:${hashValue(resetToken)}`, { userId: shop.userId.toString() }, 300);
  const res = await browser().call('POST', '/auth/reset-password', { resetToken, newPassword: PASSWORD + 'X', confirmPassword: PASSWORD + 'X' });
  assert.equal(res.status, 200, res.text);
  assert.equal(await activeSessions(), 0);
  for (const d of [desktop, mobile]) assert.equal(await canContinue(d), false);
  await User.updateOne({ _id: shop.userId }, { passwordHash: await bcrypt.hash(PASSWORD, 4), passwordChangedAt: null });
});

test('a password change ends every session, including the device that changed it', async () => {
  const [desktop, mobile] = await signedIn(browser(), phone());
  await new Promise((r) => setTimeout(r, 1100)); // passwordChangedAt is set one second in the past
  const res = await desktop.call('POST', '/auth/change-password', { currentPassword: PASSWORD, newPassword: PASSWORD + 'Y', confirmPassword: PASSWORD + 'Y' });
  assert.equal(res.status, 200, res.text);
  assert.equal(await activeSessions(), 0);
  assert.equal(await canContinue(mobile), false);
  assert.equal(await canContinue(desktop), false);
  await User.updateOne({ _id: shop.userId }, { passwordHash: await bcrypt.hash(PASSWORD, 4), passwordChangedAt: null });
});

test('sessions expire: 7 days without a refresh, and at the absolute limit even when used', async () => {
  const [idle, busy, fine] = await signedIn(browser(), phone(), browser());
  await UserSession.updateOne({ _id: sidOf(idle.refreshToken) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  await UserSession.updateOne({ _id: sidOf(busy.refreshToken) }, { $set: { absoluteExpiresAt: new Date(Date.now() - 1000) } });
  assert.equal(await meStatus(idle), 401, 'an expired session stops its access token');
  assert.equal(await canContinue(idle), false);
  assert.equal(await canContinue(busy), false);
  assert.equal(await canContinue(fine), true);
  const s = await UserSession.findById(sidOf(fine.refreshToken)).lean();
  assert.ok(s.expiresAt - Date.now() > 6.9 * 24 * 3600 * 1000, 'a refresh starts the 7-day window again');
  assert.ok(s.absoluteExpiresAt - s.createdAt <= 90 * 24 * 3600 * 1000 + 1000);
});

test('at most 10 active sessions per shop: signing in on an 11th device ends the least recently used', async () => {
  const devices = await signedIn(...Array.from({ length: 10 }, () => browser()));
  await UserSession.updateOne({ _id: sidOf(devices[3].refreshToken) }, { $set: { lastUsedAt: new Date(Date.now() - 3600 * 1000) } });
  await signedIn(phone());
  assert.equal(await activeSessions(), 10);
  assert.equal((await UserSession.findById(sidOf(devices[3].refreshToken)).lean()).revokeReason, 'limit');
  assert.equal(await canContinue(devices[0]), true);
});

test('onboarding gives the signed-in device new tokens without starting a second session', async () => {
  const [d] = await signedIn(browser());
  const sid = sidOf(d.refreshToken);
  const res = await d.call('POST', '/auth/complete-onboarding', { ownerName: 'Owner', mobile: shop.user.mobile, shopName: 'Devices Agro', address: 'Main Road' });
  assert.equal(res.status, 200, res.text);
  assert.equal(sidOf(d.refreshToken), sid);
  assert.equal(await activeSessions(), 1);
  assert.equal(await canContinue(d), true);
});

// ---- migration from one refresh token per shop ----

test('migration: an existing sign-in keeps working and becomes a device session on its first refresh', async () => {
  const legacy = await legacySession();
  const old = phone(); old.tokens.access = legacy.accessToken;
  assert.equal(await meStatus(old), 200, 'an old access token is accepted during the migration window');
  const b = browserWithCookie(legacy.refreshToken);
  assert.equal((await b.refresh()).status, 200, 'the old refresh token is converted');
  assert.ok(sidOf(b.refreshToken), 'the browser now holds a session token');
  assert.equal((await User.findById(shop.userId).select('+currentRefreshToken').lean()).currentRefreshToken, null);
  const session = await UserSession.findById(sidOf(b.refreshToken)).lean();
  assert.equal(session.legacyTokenHash, hashValue(legacy.refreshToken));
  assert.equal(await canContinue(b), true);
  const [mobile] = await signedIn(phone());
  assert.equal(await canContinue(b), true, 'signing in on another device no longer signs out the converted one');
  assert.equal(await canContinue(mobile), true);
});

test('migration: the old token used again after conversion ends the converted session (reuse kept)', async () => {
  const legacy = await legacySession();
  const [mobile] = await signedIn(phone()); // signed in after the change: not affected by old-token reuse
  const b = browserWithCookie(legacy.refreshToken);
  assert.equal((await b.refresh()).status, 200);
  assert.equal((await browserWithCookie(legacy.refreshToken).refresh()).status, 401);
  assert.equal(await canContinue(b), false);
  assert.equal(await canContinue(mobile), true);
});

test('migration: an old token that is not the stored one (exchanged earlier) is refused and the old chain ends', async () => {
  const earlier = jwtUtils.generateRefreshToken(shop.userId.toString());
  await new Promise((r) => setTimeout(r, 1100));
  const legacy = await legacySession(); // the stored token moved on (e.g. someone else exchanged `earlier`)
  assert.notEqual(earlier, legacy.refreshToken);
  assert.equal((await browserWithCookie(earlier).refresh()).status, 401);
  assert.equal((await browserWithCookie(legacy.refreshToken).refresh()).status, 401, 'as the old rule: the stored old token is ended too');
});

test('migration: two tabs converting the same old token at once cannot both succeed', async () => {
  const legacy = await legacySession();
  const [a, b] = await Promise.all([browserWithCookie(legacy.refreshToken).refresh(), browserWithCookie(legacy.refreshToken).refresh()]);
  assert.ok([a.status, b.status].filter((s) => s === 200).length <= 1);
  assert.ok(await UserSession.countDocuments({ userId: shop.userId }) <= 1, 'converted at most once');
});

test('migration: after the 7-day window old tokens are refused; new sessions are not affected', async () => {
  const [mobile] = await signedIn(phone());
  const legacy = await legacySession();
  await AuthMigrationState.updateOne({ _id: 'multi-device-sessions' }, { $set: { startedAt: new Date(Date.now() - 8 * 24 * 3600 * 1000) } }, { upsert: true });
  clearMigrationCache();
  const old = phone(); old.tokens.access = legacy.accessToken;
  assert.equal(await meStatus(old), 401);
  assert.equal((await browserWithCookie(legacy.refreshToken).refresh()).status, 401);
  assert.equal((await User.findById(shop.userId).select('+currentRefreshToken').lean()).currentRefreshToken, null, 'the old token is cleared');
  assert.equal(await canContinue(mobile), true);

  // Day 6 of the window: still accepted
  const again = await legacySession();
  await AuthMigrationState.updateOne({ _id: 'multi-device-sessions' }, { $set: { startedAt: new Date(Date.now() - 6 * 24 * 3600 * 1000) } });
  clearMigrationCache();
  assert.equal((await browserWithCookie(again.refreshToken).refresh()).status, 200);
});

test('migration: LEGACY_SESSIONS_UNTIL overrides the window (end early, or extend for a rollback)', async () => {
  const legacy = await legacySession();
  process.env.LEGACY_SESSIONS_UNTIL = new Date(Date.now() - 1000).toISOString();
  assert.equal((await browserWithCookie(legacy.refreshToken).refresh()).status, 401);
  const again = await legacySession();
  await AuthMigrationState.updateOne({ _id: 'multi-device-sessions' }, { $set: { startedAt: new Date(Date.now() - 30 * 24 * 3600 * 1000) } }, { upsert: true });
  clearMigrationCache();
  process.env.LEGACY_SESSIONS_UNTIL = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
  assert.equal((await browserWithCookie(again.refreshToken).refresh()).status, 200);
});

test('the migration start is recorded once in the database and shared by every server', async () => {
  const first = await sessionService.legacyCutoff();
  clearMigrationCache();
  const second = await sessionService.legacyCutoff();
  assert.equal(first.getTime(), second.getTime());
  assert.equal(await AuthMigrationState.countDocuments(), 1);
});
