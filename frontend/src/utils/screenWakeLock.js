// Screen Wake Lock (navigator.wakeLock.request('screen')): asks the browser to keep the display on
// while a page is visible. The browser decides: it releases the lock when the tab is hidden or the
// window minimised, and may refuse it (for example in battery saver, or where the API is missing or
// blocked). It does not change any Windows setting, and it cannot stop Windows from sleeping when the
// user or a policy asks it to (closing the lid, pressing the power button, a sleep schedule).
//
// States: 'idle' (not started), 'unsupported', 'pending', 'active', 'released' (the browser let it
// go; asked again when the page is visible again), 'denied' (the browser refused), 'stopped'.

export function createScreenWakeLock({ nav = globalThis.navigator, doc = globalThis.document, onState } = {}) {
  let active = false;
  let sentinel = null;
  let pending = false;
  let state = 'idle';
  let lastError = null;

  const setState = (next, error = null) => {
    state = next;
    lastError = error;
    onState?.(next, error);
  };

  const supported = () => Boolean(nav?.wakeLock && typeof nav.wakeLock.request === 'function');

  const onRelease = () => {
    sentinel = null;
    if (active) setState('released');
  };

  const request = () => {
    if (!active || sentinel || pending) return;
    if (!supported()) {
      setState('unsupported');
      return;
    }
    if (doc && doc.visibilityState !== 'visible') return;
    pending = true;
    setState('pending');
    let result;
    try {
      result = nav.wakeLock.request('screen');
    } catch (err) {
      pending = false;
      setState('denied', err?.name || 'Error');
      return;
    }
    Promise.resolve(result).then(
      (lock) => {
        pending = false;
        if (!active) {
          // Left the page while the request was on its way
          lock?.release?.().catch?.(() => {});
          return;
        }
        sentinel = lock;
        lock?.addEventListener?.('release', onRelease, { once: true });
        setState('active');
      },
      (err) => {
        pending = false;
        if (active) setState('denied', err?.name || 'Error');
      }
    );
  };

  const onVisibility = () => {
    if (doc?.visibilityState === 'visible') request();
  };

  return {
    start() {
      if (active) return;
      active = true;
      doc?.addEventListener?.('visibilitychange', onVisibility);
      request();
    },
    stop() {
      if (!active) return;
      active = false;
      doc?.removeEventListener?.('visibilitychange', onVisibility);
      const lock = sentinel;
      sentinel = null;
      if (lock) {
        lock.removeEventListener?.('release', onRelease);
        Promise.resolve(lock.release?.()).catch(() => {});
      }
      setState('stopped');
    },
    get state() {
      return state;
    },
    get lastError() {
      return lastError;
    },
  };
}
