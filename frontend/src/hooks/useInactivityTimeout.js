import { useEffect, useRef } from 'react';
import { ACTIVITY_EVENTS, createInactivityTimer } from '../utils/inactivityTimer';

/**
 * Calls onTimeout once after `seconds` without mouse, keyboard or touch activity. One timer and one
 * set of listeners per mounted hook; everything is removed when it is disabled or unmounted.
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
      onTimeout: () => onTimeoutRef.current?.(),
    });
    const onActivity = () => timer.activity();
    const options = { capture: true, passive: true };
    ACTIVITY_EVENTS.forEach((type) => window.addEventListener(type, onActivity, options));
    timer.start();
    return () => {
      timer.stop();
      ACTIVITY_EVENTS.forEach((type) => window.removeEventListener(type, onActivity, options));
    };
  }, [enabled, seconds]);
}
