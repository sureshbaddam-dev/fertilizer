import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb } from './helpers/testEnv.mjs';
import { startServer } from './helpers/http.mjs';
import { createShop } from './helpers/fixtures.mjs';

const { ShopSettings } = await import('../src/modules/settings/models/shopSettings.model.js');
const { shopSettingsService } = await import('../src/modules/settings/services/shopSettings.service.js');
const { invalidateShopSettingsCache } = await import('../src/utils/shopSettingsCache.utils.js');

let server;
let a;
let b;
let asA;
let asB;

before(async () => {
  await connectTestDb();
  server = await startServer();
  [a, b] = [await createShop('Prefs A'), await createShop('Prefs B')];
  [asA, asB] = [await server.signIn(a.user), await server.signIn(b.user)];
});

after(async () => {
  await server?.close();
  await closeTestDb();
});

test('a settings document with only default values passes validation (credit note deadline pattern)', async () => {
  const doc = new ShopSettings({ userId: a.userId });
  await doc.validate();
  assert.equal(doc.creditNoteDeadline, '11-30');
  assert.equal(doc.idleScreenEnabled, true);
  assert.equal(doc.idleScreenTimeoutSeconds, 30);
  for (const ok of ['', '03-31', '11-30']) {
    await new ShopSettings({ userId: a.userId, creditNoteDeadline: ok }).validate();
  }
  await assert.rejects(new ShopSettings({ userId: a.userId, creditNoteDeadline: 'dd-dd' }).validate());
});

test('reset settings recreates the defaults instead of failing after deleting them', async () => {
  await shopSettingsService.updateSettings(a.userId, { shopName: 'Before reset', theme: 'emerald-modern' });
  const reset = await shopSettingsService.resetSettings(a.userId);
  assert.equal(reset.theme, 'light');
  assert.equal(reset.creditNoteDeadline, '11-30');
  assert.equal(await ShopSettings.countDocuments({ userId: a.userId }), 1);
});

test('theme, language and idle screen timeout save, come back on the next load, and stay per shop', async () => {
  const saved = await asA('PATCH', '/settings/profile', {
    theme: 'emerald-modern', language: 'te', idleScreenEnabled: true, idleScreenTimeoutSeconds: 40,
  });
  assert.equal(saved.status, 200, saved.text);

  // A fresh read (as after a refresh or a new login) returns the saved values
  const reread = await asA('GET', '/settings/profile');
  assert.equal(reread.status, 200);
  assert.equal(reread.data.theme, 'emerald-modern');
  assert.equal(reread.data.language, 'te');
  assert.equal(reread.data.idleScreenEnabled, true);
  assert.equal(reread.data.idleScreenTimeoutSeconds, 40);

  // Another shop keeps its own preferences (the defaults)
  const other = await asB('GET', '/settings/profile');
  assert.notEqual(other.data.theme, 'emerald-modern');
  assert.notEqual(other.data.language, 'te');
  assert.equal(other.data.idleScreenTimeoutSeconds, 30);

  await asB('PATCH', '/settings/profile', { idleScreenTimeoutSeconds: 50 });
  assert.equal((await asA('GET', '/settings/profile')).data.idleScreenTimeoutSeconds, 40);
  assert.equal((await asB('GET', '/settings/profile')).data.idleScreenTimeoutSeconds, 50);

  // Turning the idle screen off keeps the chosen duration for later
  await asA('PATCH', '/settings/profile', { idleScreenEnabled: false });
  const off = await asA('GET', '/settings/profile');
  assert.equal(off.data.idleScreenEnabled, false);
  assert.equal(off.data.idleScreenTimeoutSeconds, 40);
});

test('a shop saved before the idle screen setting existed reads the defaults (on, 30 seconds)', async () => {
  await ShopSettings.collection.updateOne({ userId: b.userId }, { $unset: { idleScreenEnabled: '', idleScreenTimeoutSeconds: '' } });
  await invalidateShopSettingsCache(b.userId);
  const res = await asB('GET', '/settings/profile');
  assert.equal(res.data.idleScreenEnabled, true);
  assert.equal(res.data.idleScreenTimeoutSeconds, 30);
});

test('invalid preference values are refused and nothing is changed', async () => {
  const before = (await asA('GET', '/settings/profile')).data;
  for (const body of [
    { theme: 'neon' },
    { language: 'fr' },
    { idleScreenEnabled: 'yes' },
    { idleScreenTimeoutSeconds: 0 },
    { idleScreenTimeoutSeconds: 35 },
    { idleScreenTimeoutSeconds: 90 },
    { idleScreenTimeoutSeconds: 660 },
    { idleScreenTimeoutSeconds: 3600 },
    { idleScreenTimeoutSeconds: 'soon' },
  ]) {
    const res = await asA('PATCH', '/settings/profile', body);
    assert.equal(res.status, 400, `${JSON.stringify(body)} -> ${res.status}`);
  }
  const afterRead = (await asA('GET', '/settings/profile')).data;
  for (const key of ['theme', 'language', 'idleScreenEnabled', 'idleScreenTimeoutSeconds']) {
    assert.deepEqual(afterRead[key], before[key], key);
  }
});

test('every idle screen duration offered in Settings (30, 40, 50 seconds, 1 to 10 minutes) is accepted', async () => {
  for (const seconds of [30, 40, 50, 60, 120, 180, 240, 300, 360, 420, 480, 540, 600]) {
    const res = await asA('PATCH', '/settings/profile', { idleScreenEnabled: true, idleScreenTimeoutSeconds: seconds });
    assert.equal(res.status, 200, `${seconds}: ${res.text}`);
    assert.equal(res.data.idleScreenTimeoutSeconds, seconds);
  }
});
