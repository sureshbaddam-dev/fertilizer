import { useEffect, useState } from 'react';
import { createScreenWakeLock } from '../utils/screenWakeLock';

/**
 * Keeps the display awake while `enabled` and the page is visible, if the browser allows it.
 * Returns the current state ('active', 'unsupported', 'denied', 'released', ...) for display or tests.
 */
export function useScreenWakeLock(enabled) {
  const [state, setState] = useState('idle');
  useEffect(() => {
    if (!enabled) return undefined;
    const lock = createScreenWakeLock({ onState: (next) => setState(next) });
    lock.start();
    return () => lock.stop();
  }, [enabled]);
  return state;
}
