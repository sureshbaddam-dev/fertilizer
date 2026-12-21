import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTIVITY_EVENTS, createInactivityTimer } from '../src/utils/inactivityTimer.js';

/** A fake clock: timers run only when time is advanced. */
const fakeClock = () => {
  let time = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => time,
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { fn, at: time + ms }); return id; },
    clearTimer: (id) => timers.delete(id),
    pending: () => timers.size,
    advance(ms) {
      const end = time + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        time = due[1].at;
        timers.delete(due[0]);
        due[1].fn();
      }
      time = end;
    },
  };
};

const SEC = 1000;
const MIN = 60 * SEC;
const setup = (seconds) => {
  const clock = fakeClock();
  let fired = 0;
  const timer = createInactivityTimer({ timeoutMs: seconds * SEC, onTimeout: () => { fired += 1; }, ...clock });
  return { clock, timer, fired: () => fired };
};

test('30 seconds (default): fires once after 30 s without activity, not before', () => {
  const { clock, timer, fired } = setup(30);
  timer.start();
  clock.advance(29 * 1000);
  assert.equal(fired(), 0);
  clock.advance(1000);
  assert.equal(fired(), 1);
  clock.advance(10 * MIN);
  assert.equal(fired(), 1, 'fires only once until restarted');
  assert.equal(timer.running, false);
  assert.equal(clock.pending(), 0, 'no timer left behind');
});

test('activity (mouse, keyboard or touch) restarts the idle period', () => {
  const { clock, timer, fired } = setup(30);
  timer.start();
  clock.advance(25 * 1000);
  timer.activity(); // e.g. a key press at 0:25
  clock.advance(25 * 1000); // 0:50 - only 25 s idle
  assert.equal(fired(), 0);
  timer.activity(); // a touch at 0:50
  clock.advance(29 * 1000);
  assert.equal(fired(), 0);
  clock.advance(1000); // 1:20 - a full 30 s after the last touch
  assert.equal(fired(), 1);
});

test('constant activity never fires, and keeps just one timer pending', () => {
  const { clock, timer, fired } = setup(30);
  timer.start();
  for (let i = 0; i < 600; i++) {
    clock.advance(1000);
    timer.activity();
    assert.ok(clock.pending() <= 1, 'never more than one timer');
  }
  assert.equal(fired(), 0);
});

test('every offered duration: 30, 40 and 50 seconds', () => {
  for (const seconds of [30, 40, 50]) {
    const { clock, timer, fired } = setup(seconds);
    timer.start();
    clock.advance(seconds * SEC - 1);
    assert.equal(fired(), 0, `${seconds} s: not early`);
    clock.advance(1);
    assert.equal(fired(), 1, `${seconds} s: on time`);
  }
});

test('stopping (timeout turned off, or leaving the page) cancels it completely', () => {
  const { clock, timer, fired } = setup(30);
  timer.start();
  clock.advance(20 * 1000);
  timer.stop();
  assert.equal(clock.pending(), 0);
  clock.advance(10 * MIN);
  assert.equal(fired(), 0);
  // Restarting begins a fresh full period
  timer.start();
  clock.advance(29 * 1000);
  assert.equal(fired(), 0);
  clock.advance(1000);
  assert.equal(fired(), 1);
});

test('a zero or missing duration is refused, and mouse, keyboard and touch events are all watched', () => {
  assert.throws(() => createInactivityTimer({ timeoutMs: 0, onTimeout() {} }));
  assert.throws(() => createInactivityTimer({ onTimeout() {} }));
  for (const type of ['mousemove', 'mousedown', 'keydown', 'touchstart', 'wheel', 'scroll']) {
    assert.ok(ACTIVITY_EVENTS.includes(type), type);
  }
});

// Computer asleep: the clock moves on but no timer runs
const sleepingClock = () => {
  const clock = fakeClock();
  let slept = 0;
  return { ...clock, now: () => clock.now() + slept, sleep: (ms) => { slept += ms; } };
};
const setupSleep = (seconds, onTimeout = () => {}) => {
  const clock = sleepingClock();
  const calls = { fired: 0 };
  const timer = createInactivityTimer({ timeoutMs: seconds * SEC, onTimeout: () => { calls.fired += 1; onTimeout(timer); }, ...clock });
  return { clock, timer, calls };
};

test('after sleep, the input that wakes the computer times out at once instead of restarting the countdown', () => {
  const { clock, timer, calls } = setupSleep(600);
  timer.start();
  clock.advance(2 * MIN); // used until 2 minutes before the lid was closed
  clock.sleep(8 * 60 * MIN);
  assert.equal(calls.fired, 0, 'nothing runs during sleep');
  assert.equal(timer.activity(), true);
  assert.equal(calls.fired, 1);
  assert.equal(clock.pending(), 0, 'no second timeout waiting');
  assert.equal(timer.activity(), false, 'later movement does nothing more');
  clock.advance(60 * MIN);
  assert.equal(calls.fired, 1);
});

test('after sleep, showing the page is enough (no input needed); fires once even when input follows', () => {
  const { clock, timer, calls } = setupSleep(60);
  timer.start();
  clock.sleep(5 * MIN);
  assert.equal(timer.checkNow(), true);
  assert.equal(timer.checkNow(), false);
  timer.activity();
  assert.equal(calls.fired, 1);
});

test('a short sleep, or returning to the tab in time, changes nothing', () => {
  const { clock, timer, calls } = setupSleep(600);
  timer.start();
  clock.sleep(3 * MIN);
  assert.equal(timer.checkNow(), false, 'coming back is not activity by itself');
  assert.equal(timer.activity(), false);
  clock.advance(10 * MIN - 1);
  assert.equal(calls.fired, 0, 'full period again after real activity');
  clock.advance(1);
  assert.equal(calls.fired, 1);
});

test('after sleep with unsaved typing (timeout refused): the countdown starts again, once', () => {
  const { clock, timer, calls } = setupSleep(30, (t) => t.start());
  timer.start();
  clock.sleep(60 * MIN);
  assert.equal(timer.activity(), true);
  assert.equal(calls.fired, 1);
  assert.equal(clock.pending(), 1);
  clock.advance(29 * SEC);
  assert.equal(calls.fired, 1);
});
