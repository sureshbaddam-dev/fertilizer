// Inactivity timer. Activity only records a time (cheap enough for every mousemove); a single timer
// checks, when it fires, whether the full idle period has really passed and re-arms itself if not.
// Timers do not run while the computer sleeps, so the idle period can be over before the timer fires.
// The input that wakes the computer must not count as activity then: activity() and checkNow() compare
// the clock first and time out at once when the period has already passed.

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

  // Times out now if the idle period is already over; returns whether it did
  const expireIfOverdue = () => {
    if (!running || now() - lastActivity < timeoutMs) return false;
    if (timerId !== null) clearTimer(timerId);
    check();
    return true;
  };

  return {
    start() {
      lastActivity = now();
      running = true;
      arm(timeoutMs);
    },
    /** Call on any user activity. Returns true if the idle period was already over (it timed out instead). */
    activity() {
      if (expireIfOverdue()) return true;
      lastActivity = now();
      return false;
    },
    /** Call when the page becomes active again (tab shown, computer woken). Not activity by itself. */
    checkNow: expireIfOverdue,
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
