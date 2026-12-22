import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { closeGate, getVisitId, safeAdvertiserLink, POPUP_CLOSE_DELAY_MS } from '../src/utils/promotionPopup.js';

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
  assert.match(src, /addEventListener\('keydown', onKey, true\)/, 'Escape is caught before anything else on the page');
  assert.match(src, /if \(!gate\.canClose \|\| closing\.current\) return;/, 'every way of closing goes through the gate');
  assert.match(src, /gate\.canClose \? \(/, 'the Close button exists only after the wait');
  assert.match(src, /useState\(clockNow\)/, 'the opening moment is read once');
  assert.match(src, /rel="noopener noreferrer"/);
});
