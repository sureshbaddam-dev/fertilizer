import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { closeGate, getVisitId, safeAdvertiserLink, POPUP_CLOSE_DELAY_MS, MEDIA_WAIT_MS, popupKeyAction, nextFocusIndex } from '../src/utils/promotionPopup.js';
import { posterUrl, posterWidthFor, posterUrlForScreen, preloadPoster, POSTER_WIDTHS } from '../src/utils/promotionPoster.js';

const memoryStorage = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), map: m };
};

test('the popup cannot be closed for the first 5 seconds, then it can', () => {
  assert.equal(POPUP_CLOSE_DELAY_MS, 5000);
  const opened = 1000;
  assert.deepEqual(closeGate(opened, opened), { canClose: false, secondsLeft: 5 });
  assert.deepEqual(closeGate(opened, opened + 100), { canClose: false, secondsLeft: 5 });
  assert.deepEqual(closeGate(opened, opened + 4001), { canClose: false, secondsLeft: 1 });
  assert.deepEqual(closeGate(opened, opened + 4999), { canClose: false, secondsLeft: 1 });
  assert.deepEqual(closeGate(opened, opened + 5000), { canClose: true, secondsLeft: 0 });
  assert.deepEqual(closeGate(opened, opened + 60000), { canClose: true, secondsLeft: 0 });
});

test('a clock reading before the opening moment never opens the gate early', () => {
  assert.deepEqual(closeGate(5000, 1000), { canClose: false, secondsLeft: 5 });
});

test('the wait is measured from the opening moment, so re-checking does not restart it', () => {
  const opened = 200;
  const checks = [opened + 1000, opened + 2500, opened + 4900, opened + 5000].map((now) => closeGate(opened, now).canClose);
  assert.deepEqual(checks, [false, false, false, true]);
});

test('one visit = one tab session: refresh keeps the ID, a new session gets a new one', () => {
  const tab = memoryStorage();
  const first = getVisitId(tab);
  assert.match(first, /^[A-Za-z0-9_-]{8,64}$/);
  assert.equal(getVisitId(tab), first, 'a refresh in the same tab is the same visit');
  const otherTab = memoryStorage();
  assert.notEqual(getVisitId(otherTab), first, 'a new tab or session is a new visit');
});

test('a tampered stored visit ID is replaced; missing storage still gives an ID', () => {
  const tab = memoryStorage();
  tab.setItem('vedixa_visit_id', 'bad id with spaces!');
  const id = getVisitId(tab);
  assert.match(id, /^[A-Za-z0-9_-]{8,64}$/);
  assert.equal(tab.getItem('vedixa_visit_id'), id);
  const broken = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
  assert.match(getVisitId(broken), /^[A-Za-z0-9_-]{8,64}$/);
});

test('only https advertiser links can be opened', () => {
  assert.equal(safeAdvertiserLink('https://example.com/offer?x=1'), 'https://example.com/offer?x=1');
  for (const bad of ['http://example.com', 'javascript:alert(1)', 'data:text/html,hi', '//example.com', 'example.com', '', null, undefined]) {
    assert.equal(safeAdvertiserLink(bad), '', String(bad));
  }
});

test('the popup component: no autoplay, muted video, Escape captured, close guarded by the gate', () => {
  const src = readFileSync(new URL('../src/components/promotions/PromotionModal.jsx', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /autoPlay/i, 'videos never start by themselves');
  assert.match(src, /<video[\s\S]*?\bmuted\b[\s\S]*?\/>/);
  assert.match(src, /KEY_EVENTS = \['keydown', 'keyup', 'keypress'\]/);
  assert.match(src, /window\.addEventListener\(type, onKey, true\)/, 'every key is caught before anything else on the page');
  assert.match(src, /if \(!gate\.canClose \|\| closing\.current\) return;/, 'every way of closing goes through the gate');
  assert.match(src, /gate\.canClose \? \(/, 'the Close button exists only after the wait');
  assert.match(src, /setReadyAt\(\(r\) => r \?\? clockNow\(\)\)/, 'the moment the wait starts is set once and never moved');
  assert.match(src, /rel="noopener noreferrer"/);
});

test('no key reaches the page while the popup is open; Escape obeys the 5-second wait; Tab stays inside', () => {
  for (const key of ['F2', '/', 'n', 'N', 'Enter', ' ', 'F5', 'ArrowDown', 'Backspace', 'Delete']) {
    assert.equal(popupKeyAction(key, false), 'PAGE_BLOCKED', key);
    assert.equal(popupKeyAction(key, true), 'PAGE_BLOCKED', key);
  }
  assert.equal(popupKeyAction('Escape', false), 'BLOCK');
  assert.equal(popupKeyAction('Esc', false), 'BLOCK');
  assert.equal(popupKeyAction('Escape', true), 'CLOSE');
  assert.equal(popupKeyAction('Tab', false), 'TRAP_FOCUS');
  assert.equal(popupKeyAction('Tab', true), 'TRAP_FOCUS');
});

test('Tab and Shift+Tab move round the popup\'s own buttons and links', () => {
  assert.equal(nextFocusIndex(-1, 3), 0, 'from the popup itself to its first button');
  assert.equal(nextFocusIndex(-1, 3, true), 2);
  assert.equal(nextFocusIndex(0, 3), 1);
  assert.equal(nextFocusIndex(2, 3), 0, 'wraps from the last to the first');
  assert.equal(nextFocusIndex(0, 3, true), 2, 'wraps from the first to the last');
  assert.equal(nextFocusIndex(5, 3), 0, 'focus somewhere else comes back in');
  assert.equal(nextFocusIndex(0, 0), -1, 'nothing focusable: the popup itself keeps focus');
  assert.equal(nextFocusIndex(0, 1), 0);
});

test('a poster that never arrives cannot keep the popup open for ever', () => {
  assert.ok(MEDIA_WAIT_MS > POPUP_CLOSE_DELAY_MS && MEDIA_WAIT_MS <= 20000);
});

const CLOUD = 'https://res.cloudinary.com/democloud/image/upload/v1797915226/fertilizer_erp/advertisements/a.png';

test('posters are loaded as a right-sized, compressed copy, never the original upload', () => {
  assert.equal(posterUrl(CLOUD, 448, 1), 'https://res.cloudinary.com/democloud/image/upload/c_limit,w_480,f_auto,q_auto/v1797915226/fertilizer_erp/advertisements/a.png');
  assert.match(posterUrl(CLOUD, 362, 3), /\/c_limit,w_800,f_auto,q_auto\//, 'screens denser than 2x get the 2x copy');
  assert.match(posterUrl(CLOUD, 328, 2), /\/c_limit,w_800,/);
  assert.match(posterUrl(CLOUD, 5000, 2), /\/c_limit,w_960,/, 'never wider than the popup needs');
  assert.equal(posterWidthFor(48, 2), 480, 'small thumbnails use the smallest copy');
  assert.equal(posterWidthFor(undefined, undefined), 480);
  assert.deepEqual(POSTER_WIDTHS, [...POSTER_WIDTHS].sort((a, b) => a - b));
  const already = 'https://res.cloudinary.com/democloud/image/upload/w_300,c_fill/v1/x.png';
  assert.equal(posterUrl(already, 448, 1), already, 'an address that already has a transformation is kept');
  assert.equal(posterUrl('https://example.com/p.png', 448, 1), 'https://example.com/p.png');
  assert.match(posterUrl('/uploads/advertisements/p.png', 448, 1), /\/uploads\/advertisements\/p\.png$/);
  assert.equal(posterUrl('', 448, 1), '');
  assert.match(posterUrlForScreen(CLOUD, { innerWidth: 390, devicePixelRatio: 3 }), /w_800/, '390px phone: 358px wide popup');
  assert.match(posterUrlForScreen(CLOUD, { innerWidth: 1440, devicePixelRatio: 1 }), /w_480/);
});

const fakeWindow = (behaviour) => {
  const tried = [];
  class FakeImage {
    set src(v) {
      tried.push(v);
      globalThis.setTimeout(() => {
        const r = behaviour(v);
        if (r === 'load') { this.naturalWidth = 1216; this.naturalHeight = 1293; this.onload(); }
        else if (r === 'error') this.onerror();
      }, 1);
    }
  }
  return { win: { Image: FakeImage, innerWidth: 1440, devicePixelRatio: 1 }, tried };
};

test('the poster is loaded before the popup opens, with its size known', async () => {
  const { win, tried } = fakeWindow(() => 'load');
  const r = await preloadPoster(CLOUD, { win });
  assert.equal(r.status, 'loaded');
  assert.deepEqual([r.width, r.height], [1216, 1293]);
  assert.match(r.src, /w_480/);
  assert.equal(tried.length, 1);
});

test('if the resized copy cannot be loaded the original is tried once; then the popup opens without a poster', async () => {
  const a = fakeWindow((src) => (src.includes('w_480') ? 'error' : 'load'));
  const r1 = await preloadPoster(CLOUD, { win: a.win });
  assert.equal(r1.status, 'loaded');
  assert.equal(r1.src, CLOUD);
  assert.equal(a.tried.length, 2);
  const b = fakeWindow(() => 'error');
  const r2 = await preloadPoster(CLOUD, { win: b.win });
  assert.equal(r2.status, 'failed');
  assert.equal(b.tried.length, 2, 'no endless retries');
});

test('a poster that takes too long opens the popup anyway (the poster keeps loading inside it)', async () => {
  const { win } = fakeWindow(() => 'never');
  const r = await preloadPoster(CLOUD, { win, timeoutMs: 20 });
  assert.equal(r.status, 'timeout');
  assert.match(r.src, /w_480/);
});

test('the popup: page behind made inert, focus kept inside, nothing recorded before it is on screen', () => {
  const src = readFileSync(new URL('../src/components/promotions/PromotionModal.jsx', import.meta.url), 'utf8');
  assert.match(src, /el\.setAttribute\('inert', ''\)/, 'the page behind cannot be focused or clicked');
  assert.match(src, /madeInert\.forEach\(\(el\) => el\.removeAttribute\('inert'\)\)/, 'and is given back afterwards');
  assert.match(src, /document\.addEventListener\('focusin', keepFocusInside\)/);
  assert.match(src, /e\.stopPropagation\(\);\s*if \(e\.type !== 'keydown'\) return;/, 'every key stops at the popup, before any check');
  assert.match(src, /if \(media === 'loading'\) return undefined;/, 'no view while the poster is still loading');
  assert.match(src, /if \(isPopup && viewSent\.current\) promotionService\.dismiss/, 'no dismissal for an advertisement that was never on screen');
  assert.match(src, /h-\[44px\] w-\[44px\]/, 'the Close button is at least 44x44 px');
  assert.doesNotMatch(src, /text-slate-400/, 'no low-contrast grey text');
  assert.match(src, /data-testid="promotion-advertiser-link"/);
});

test('the popup lives in the main layout, so billing (F2) or a page change cannot remove it', () => {
  const layout = readFileSync(new URL('../src/layouts/MainLayout.jsx', import.meta.url), 'utf8');
  const home = readFileSync(new URL('../src/pages/dashboard/HomePage.jsx', import.meta.url), 'utf8');
  assert.match(layout, /<DashboardPromotionPopup active=\{isDashboardRoute && !effectiveIsBillingOpen && !leavePrompt\} \/>/);
  assert.doesNotMatch(home, /<DashboardPromotionPopup/);
  const popup = readFileSync(new URL('../src/components/promotions/DashboardPromotionPopup.jsx', import.meta.url), 'utf8');
  assert.match(popup, /if \(pending && active && !shown\) setShown\(pending\);/, 'opens only on the Dashboard, then stays until closed');
});
