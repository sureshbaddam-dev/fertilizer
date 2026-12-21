import { useEffect, useRef } from 'react';
import { ACTIVITY_EVENTS, createInactivityTimer } from '../utils/inactivityTimer';

const WAKE_INPUT_GUARD_MS = 500;
const GUARDED_EVENTS = ['pointerdown', 'mousedown', 'mouseup', 'click', 'touchend', 'keydown', 'keyup'];

// The click or key that wakes the computer must not also press a button on the screen it uncovers
// (for example Save, or Discard in the unsaved-bill question). No event when the page itself became
// active: a wake-up click focuses the window first and is delivered right after.
function ignoreWakeInput(event) {
  const swallow = (e) => {
    if (e.cancelable) e.preventDefault();
    e.stopImmediatePropagation();
  };
  event?.stopImmediatePropagation();
  if (event?.type === 'keydown') event.preventDefault(); // the other activity listeners are passive
  const options = { capture: true, passive: false };
  GUARDED_EVENTS.forEach((type) => window.addEventListener(type, swallow, options));
  setTimeout(() => GUARDED_EVENTS.forEach((type) => window.removeEventListener(type, swallow, options)), WAKE_INPUT_GUARD_MS);
}

/**
 * Calls onTimeout after `seconds` without mouse, keyboard, scroll or touch activity. If onTimeout
 * returns false (not a good moment, e.g. unsaved typing on the page), the countdown starts again.
 * One timer and one set of listeners per mounted hook; everything is removed when it is disabled or
 * unmounted. Route changes do not restart it: only activity does. After the computer slept or the tab
 * was suspended past the idle period, it times out as soon as the page is active again.
 */
export function useInactivityTimeout({ enabled, seconds, onTimeout }) {
  const onTimeoutRef = useRef(onTimeout);
  useEffect(() => {
    onTimeoutRef.current = onTimeout;
  }, [onTimeout]);

  useEffect(() => {
    if (!enabled || !(seconds > 0)) return undefined;
    const timer = createInactivityTimer({
      timeoutMs: seconds * 1000,
      onTimeout: () => {
        if (onTimeoutRef.current?.() === false) timer.start();
      },
    });
    const onActivity = (event) => {
      if (timer.activity()) ignoreWakeInput(event);
    };
    const onResume = () => {
      if (document.visibilityState === 'visible' && timer.checkNow()) ignoreWakeInput();
    };
    // keydown can be cancelled (wake-up key); the others stay passive so scrolling is never delayed
    const optionsFor = (type) => ({ capture: true, passive: type !== 'keydown' });
    ACTIVITY_EVENTS.forEach((type) => window.addEventListener(type, onActivity, optionsFor(type)));
    document.addEventListener('visibilitychange', onResume);
    window.addEventListener('focus', onResume);
    window.addEventListener('pageshow', onResume);
    timer.start();
    return () => {
      timer.stop();
      ACTIVITY_EVENTS.forEach((type) => window.removeEventListener(type, onActivity, optionsFor(type)));
      document.removeEventListener('visibilitychange', onResume);
      window.removeEventListener('focus', onResume);
      window.removeEventListener('pageshow', onResume);
    };
  }, [enabled, seconds]);
}
