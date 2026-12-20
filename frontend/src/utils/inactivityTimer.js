// Inactivity timer. Activity only records a time (cheap enough for every mousemove); a single timer
// checks, when it fires, whether the full idle period has really passed and re-arms itself if not.

export const ACTIVITY_EVENTS = ['mousemove', 'mousedown', 'keydown', 'touchstart', 'touchmove', 'wheel', 'pointerdown', 'scroll'];

export function createInactivityTimer({
  timeoutMs,
  onTimeout,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
}) {
  if (!(timeoutMs > 0)) throw new Error('timeoutMs must be a positive number');
  let lastActivity = now();
  let timerId = null;
  let running = false;

  const arm = (ms) => {
    if (timerId !== null) clearTimer(timerId);
    timerId = setTimer(check, Math.max(0, ms));
  };

  function check() {
    timerId = null;
    if (!running) return;
    const idle = now() - lastActivity;
    if (idle >= timeoutMs) {
      running = false;
      onTimeout();
    } else {
      arm(timeoutMs - idle);
    }
  }

  return {
    start() {
      lastActivity = now();
      running = true;
      arm(timeoutMs);
    },
    /** Call on any user activity. */
    activity() {
      lastActivity = now();
    },
    stop() {
      running = false;
      if (timerId !== null) clearTimer(timerId);
      timerId = null;
    },
    get running() {
      return running;
    },
    get pendingTimer() {
      return timerId !== null;
    },
  };
}
