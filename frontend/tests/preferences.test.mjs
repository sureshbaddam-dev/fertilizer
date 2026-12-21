import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PREFERENCES,
  IDLE_SCREEN_SECONDS_OPTIONS,
  idleDurationUnit,
  LANGUAGE_OPTIONS,
  THEME_OPTIONS,
  applyPreferencesToDocument,
  normalizePreferences,
  readCachedPreferences,
  writeCachedPreferences,
} from '../src/utils/preferences.js';
import { translations } from '../src/i18n/translations.js';
import { translate } from '../src/i18n/translate.js';

const here = path.dirname(fileURLToPath(import.meta.url));

test('preferences fall back to the defaults for anything missing or invalid', () => {
  assert.deepEqual(normalizePreferences(undefined), DEFAULT_PREFERENCES);
  // Idle screen is on, at 30 seconds, unless the shop chose otherwise
  assert.deepEqual(normalizePreferences({}), { theme: 'light', language: 'en', idleScreenEnabled: true, idleScreenTimeoutSeconds: 30 });
  assert.deepEqual(
    normalizePreferences({ theme: 'emerald-modern', language: 'te', idleScreenEnabled: false, idleScreenTimeoutSeconds: 50 }),
    { theme: 'emerald-modern', language: 'te', idleScreenEnabled: false, idleScreenTimeoutSeconds: 50 }
  );
  assert.deepEqual(
    normalizePreferences({ theme: 'neon', language: 'fr', idleScreenEnabled: 'false', idleScreenTimeoutSeconds: 0 }),
    DEFAULT_PREFERENCES
  );
  for (const bad of [35, 90, 660, 30.5, '40x', null]) {
    assert.equal(normalizePreferences({ idleScreenTimeoutSeconds: bad }).idleScreenTimeoutSeconds, 30, String(bad));
  }
  assert.equal(normalizePreferences({ idleScreenTimeoutSeconds: '40' }).idleScreenTimeoutSeconds, 40);
});

test('the Settings options: 30, 40 and 50 seconds; both themes; English and Telugu', () => {
  assert.deepEqual(IDLE_SCREEN_SECONDS_OPTIONS, [30, 40, 50, 60, 120, 180, 240, 300, 360, 420, 480, 540, 600]);
  // Every offered duration survives a save/load round trip unchanged
  for (const s of IDLE_SCREEN_SECONDS_OPTIONS) assert.equal(normalizePreferences({ idleScreenTimeoutSeconds: s }).idleScreenTimeoutSeconds, s);
  assert.deepEqual(IDLE_SCREEN_SECONDS_OPTIONS.map((s) => { const d = idleDurationUnit(s); return `${d.n} ${d.unit}`; }),
    ['30 seconds', '40 seconds', '50 seconds', '1 minute', '2 minutes', '3 minutes', '4 minutes', '5 minutes', '6 minutes', '7 minutes', '8 minutes', '9 minutes', '10 minutes']);
  assert.equal(DEFAULT_PREFERENCES.idleScreenTimeoutSeconds, 30);
  assert.deepEqual(THEME_OPTIONS.map((o) => o.value), ['light', 'emerald-modern']);
  assert.deepEqual(LANGUAGE_OPTIONS.map((o) => o.value), ['en', 'te']);
});

const memoryStorage = () => {
  const data = new Map();
  return { getItem: (k) => (data.has(k) ? data.get(k) : null), setItem: (k, v) => data.set(k, String(v)), data };
};

test('the local copy (used only until settings load after a refresh) is kept per user', () => {
  const storage = memoryStorage();
  writeCachedPreferences('userA', { theme: 'emerald-modern', language: 'te', idleScreenEnabled: true, idleScreenTimeoutSeconds: 40 }, storage);
  writeCachedPreferences('userB', { theme: 'light', language: 'en' }, storage);
  assert.equal(readCachedPreferences('userA', storage).language, 'te');
  assert.equal(readCachedPreferences('userB', storage).language, 'en');
  assert.equal(readCachedPreferences('userC', storage), null, 'another user gets nothing');
  assert.equal(readCachedPreferences(null, storage), null);
  storage.setItem('vedixa_prefs_broken', '{not json');
  assert.equal(readCachedPreferences('broken', storage), null);
});

test('theme and language are put on <html>; the default theme leaves no attribute', () => {
  const attrs = new Map();
  const doc = { documentElement: { setAttribute: (k, v) => attrs.set(k, v), removeAttribute: (k) => attrs.delete(k) } };
  applyPreferencesToDocument({ theme: 'emerald-modern', language: 'te' }, doc);
  assert.equal(attrs.get('data-theme'), 'emerald-modern');
  assert.equal(attrs.get('lang'), 'te');
  applyPreferencesToDocument({ theme: 'light', language: 'en' }, doc);
  assert.equal(attrs.has('data-theme'), false);
  assert.equal(attrs.get('lang'), 'en');
});

test('every language has every interface text, and Telugu is really different from English', () => {
  const en = Object.keys(translations.en).sort();
  const te = Object.keys(translations.te).sort();
  assert.deepEqual(te, en, 'Telugu and English have the same keys');
  for (const key of en) {
    assert.ok(translations.te[key].trim(), `te ${key} is empty`);
    assert.ok(translations.en[key].trim(), `en ${key} is empty`);
  }
  // Real Telugu text for the screens named in the request
  for (const key of ['nav.dashboard', 'dashboard.todaySummary', 'billing.cart', 'settings.preferences', 'reports.title', 'select.title', 'select.general']) {
    assert.match(translations.te[key], /[ఀ-౿]/, `${key} is in Telugu script`);
    assert.notEqual(translations.te[key], translations.en[key]);
  }
  // Placeholders survive translation
  for (const key of en) {
    const vars = (s) => (s.match(/\{\w+\}/g) || []).sort().join();
    assert.equal(vars(translations.te[key]), vars(translations.en[key]), `${key} placeholders`);
  }
});

test('translate(): chosen language, English fallback, placeholders', () => {
  assert.equal(translate('te', 'select.title'), 'కస్టమర్ పేరును ఎంచుకోండి');
  assert.equal(translate('en', 'select.title'), 'Select Customer Name');
  assert.equal(translate('fr', 'select.title'), 'Select Customer Name');
  assert.equal(translate('en', 'no.such.key'), 'no.such.key');
  assert.equal(translate('en', 'prefs.seconds', { n: 30 }), '30 Seconds');
  assert.equal(translate('te', 'prefs.seconds', { n: 40 }), '40 సెకన్లు');
});

const sourceFiles = (dir) => readdirSync(dir).flatMap((name) => {
  const full = path.join(dir, name);
  if (statSync(full).isDirectory()) return sourceFiles(full);
  return /\.(jsx?|mjs)$/.test(name) ? [full] : [];
});

test('every text key the screens ask for exists (no raw keys shown to users)', () => {
  const used = new Set();
  for (const file of sourceFiles(path.join(here, '../src'))) {
    const code = readFileSync(file, 'utf8');
    for (const m of code.matchAll(/\bt\(\s*'([a-zA-Z]+\.[\w.]+)'/g)) used.add(m[1]);
    for (const m of code.matchAll(/labelKey: '([\w.]+)'/g)) used.add(m[1]);
  }
  assert.ok(used.size > 60, `found ${used.size} keys in use`);
  const missing = [...used].filter((k) => !(k in translations.en));
  assert.deepEqual(missing, []);
});
