// Screen Wake Lock on Customer Selection: asked for while visible, asked again after the browser lets it go,
// released on leaving, and quiet when the browser does not support or refuses it.
import { setImmediate } from 'node:timers';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createScreenWakeLock } from '../src/utils/screenWakeLock.js';

const flush = () => new Promise((r) => setImmediate(r));
const fakeDoc = (visibility = 'visible') => {
  const listeners = new Set();
  return {
    visibilityState: visibility,
    addEventListener: (t, fn) => t === 'visibilitychange' && listeners.add(fn),
    removeEventListener: (t, fn) => listeners.delete(fn),
    listeners,
    setVisibility(v) { this.visibilityState = v; listeners.forEach((fn) => fn()); },
  };
};
const fakeNav = ({ refuse = false } = {}) => {
  const nav = { requests: 0, released: 0, sentinels: [] };
  nav.wakeLock = {
    request: (type) => {
      nav.requests += 1;
      assert.equal(type, 'screen');
      if (refuse) return Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
      const handlers = new Set();
      const s = {
        released: false,
        addEventListener: (t, fn) => t === 'release' && handlers.add(fn),
        removeEventListener: (t, fn) => handlers.delete(fn),
        release: async () => { if (!s.released) { s.released = true; nav.released += 1; } },
        browserRelease() { s.released = true; handlers.forEach((fn) => fn()); },
      };
      nav.sentinels.push(s);
      return Promise.resolve(s);
    },
  };
  return nav;
};

test('requested once while visible; no duplicates; released when leaving the screen', async () => {
  const nav = fakeNav();
  const doc = fakeDoc();
  const states = [];
  const lock = createScreenWakeLock({ nav, doc, onState: (s) => states.push(s) });
  lock.start();
  lock.start();
  await flush();
  assert.equal(nav.requests, 1);
  assert.equal(lock.state, 'active');
  lock.stop();
  await flush();
  assert.equal(nav.released, 1);
  assert.equal(lock.state, 'stopped');
  assert.equal(doc.listeners.size, 0);
  assert.deepEqual(states, ['pending', 'active', 'stopped']);
});

test('hidden tab: the browser releases it; asked again (once) when the screen is visible again', async () => {
  const nav = fakeNav();
  const doc = fakeDoc();
  const lock = createScreenWakeLock({ nav, doc });
  lock.start();
  await flush();
  doc.setVisibility('hidden');
  nav.sentinels[0].browserRelease();
  assert.equal(lock.state, 'released');
  assert.equal(nav.requests, 1); // not asked while hidden
  doc.setVisibility('visible');
  doc.setVisibility('visible');
  await flush();
  assert.equal(nav.requests, 2);
  assert.equal(lock.state, 'active');
  lock.stop();
});

test('not started while the page is hidden; starts when it becomes visible', async () => {
  const nav = fakeNav();
  const doc = fakeDoc('hidden');
  const lock = createScreenWakeLock({ nav, doc });
  lock.start();
  await flush();
  assert.equal(nav.requests, 0);
  doc.setVisibility('visible');
  await flush();
  assert.equal(lock.state, 'active');
  lock.stop();
});

test('unsupported browser and refused requests fail quietly', async () => {
  const unsupported = createScreenWakeLock({ nav: {}, doc: fakeDoc() });
  unsupported.start();
  assert.equal(unsupported.state, 'unsupported');
  unsupported.stop();

  const nav = fakeNav({ refuse: true });
  const refused = createScreenWakeLock({ nav, doc: fakeDoc() });
  refused.start();
  await flush();
  assert.equal(refused.state, 'denied');
  assert.equal(refused.lastError, 'NotAllowedError');
  refused.stop();

  const throwing = createScreenWakeLock({ nav: { wakeLock: { request: () => { throw Object.assign(new Error('x'), { name: 'TypeError' }); } } }, doc: fakeDoc() });
  throwing.start();
  assert.equal(throwing.state, 'denied');
  throwing.stop();
});

test('leaving while the request is still on its way releases the lock as soon as it arrives', async () => {
  const nav = fakeNav();
  const lock = createScreenWakeLock({ nav, doc: fakeDoc() });
  lock.start();
  lock.stop();
  await flush();
  assert.equal(nav.requests, 1);
  assert.equal(nav.released, 1);
});
