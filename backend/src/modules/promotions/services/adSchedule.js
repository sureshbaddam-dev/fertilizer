// Scheduled advertisements: the daily times a campaign pops up, the window each time stays open, the days of the
// week and the time zone. Pure functions (no database), tested in Node. The Admin Panel form checks the same rules.

/** Two popups for one shop, from any campaigns, are at least this far apart. */
export const POPUP_GAP_MINUTES = 30;
export const DEFAULT_TIMEZONE = 'Asia/Kolkata';
export const DEFAULT_WINDOW_MINUTES = 60;
export const MIN_WINDOW_MINUTES = 15;
export const MAX_WINDOW_MINUTES = 180;
export const MAX_SLOTS = 12;
export const ALL_WEEKDAYS = [1, 2, 3, 4, 5, 6, 7]; // ISO: 1 = Monday ... 7 = Sunday

const SLOT = /^([01]\d|2[0-3]):([0-5]\d)$/;
export const OCCURRENCE_KEY = /^\d{4}-\d{2}-\d{2}@([01]\d|2[0-3]):[0-5]\d$/;
const DAY_MINUTES = 24 * 60;
const WEEKDAY_NUMBER = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

const minutesOf = (slot) => {
  const [, h, m] = SLOT.exec(slot);
  return Number(h) * 60 + Number(m);
};

export const isValidTimezone = (tz) => {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

/** The shortest distance in minutes between two consecutive times, counting from the last time to the first next day. */
const closestPair = (sorted) => {
  if (sorted.length < 2) return null;
  let best = null;
  for (let i = 0; i < sorted.length; i += 1) {
    const a = sorted[i];
    const b = sorted[(i + 1) % sorted.length];
    const gap = (minutesOf(b) - minutesOf(a) + DAY_MINUTES) % DAY_MINUTES;
    if (!best || gap < best.gap) best = { a, b, gap };
  }
  return best;
};

/**
 * Checks a schedule from the Admin Panel and returns it in its saved form, or a message saying what is wrong.
 * Rules: 1 to 12 times (HH:MM, 24-hour), no time twice, times at least 30 minutes apart (the gap between any two
 * popups), a window of 15-180 minutes that ends before the next time, a daily limit from 1 to the number of times,
 * at least one weekday, a valid time zone.
 */
export const readSchedule = (raw) => {
  if (!raw || typeof raw !== 'object') return { error: 'Add the times this advertisement pops up.' };
  const typed = Array.isArray(raw.slots) ? raw.slots.map((s) => String(s ?? '').trim()) : [];
  if (!typed.length) return { error: 'Add at least one time.' };
  if (typed.length > MAX_SLOTS) return { error: `Add at most ${MAX_SLOTS} times.` };
  const bad = typed.find((s) => !SLOT.test(s));
  if (bad !== undefined) return { error: `"${bad || '(empty)'}" is not a time. Use the 24-hour form, for example 09:00 or 18:30.` };
  const seen = new Set();
  for (const s of typed) {
    if (seen.has(s)) return { error: `The time ${s} is listed twice.` };
    seen.add(s);
  }
  const slots = [...typed].sort();
  const pair = closestPair(slots);
  if (pair && pair.gap < POPUP_GAP_MINUTES) {
    return { error: `Times must be at least ${POPUP_GAP_MINUTES} minutes apart (a shop never gets two popups closer than that): ${pair.a} and ${pair.b} are ${pair.gap} minutes apart.` };
  }

  const windowMinutes = raw.windowMinutes === undefined || raw.windowMinutes === '' ? DEFAULT_WINDOW_MINUTES : Number(raw.windowMinutes);
  if (!Number.isInteger(windowMinutes) || windowMinutes < MIN_WINDOW_MINUTES || windowMinutes > MAX_WINDOW_MINUTES) {
    return { error: `How long each time stays open must be a whole number of minutes from ${MIN_WINDOW_MINUTES} to ${MAX_WINDOW_MINUTES}.` };
  }
  if (pair && windowMinutes > pair.gap) {
    return { error: `Each time must close before the next one starts: ${pair.a} and ${pair.b} are ${pair.gap} minutes apart, so a time can stay open at most ${pair.gap} minutes.` };
  }

  const dailyLimit = raw.dailyLimit === undefined || raw.dailyLimit === '' ? slots.length : Number(raw.dailyLimit);
  if (!Number.isInteger(dailyLimit) || dailyLimit < 1) return { error: 'The daily limit must be a whole number, at least 1.' };
  if (dailyLimit > slots.length) {
    return { error: `The daily limit (${dailyLimit}) cannot be more than the number of times (${slots.length}): each time pops up at most once a day.` };
  }

  const days = raw.weekdays === undefined ? ALL_WEEKDAYS : raw.weekdays;
  if (!Array.isArray(days)) return { error: 'Choose the days of the week.' };
  const weekdays = [...new Set(days.map(Number))].sort((a, b) => a - b);
  if (!weekdays.length) return { error: 'Choose at least one day of the week.' };
  if (weekdays.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) return { error: 'A day of the week is not valid.' };

  const timezone = raw.timezone === undefined || raw.timezone === '' ? DEFAULT_TIMEZONE : String(raw.timezone);
  if (!isValidTimezone(timezone)) return { error: 'Choose a valid time zone.' };

  return { schedule: { timezone, slots, windowMinutes, dailyLimit, weekdays } };
};

/** Date, time and weekday of a moment in a time zone. */
export const localParts = (date, timezone) => {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(date).map((p) => [p.type, p.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
    seconds: Number(parts.second),
    weekday: WEEKDAY_NUMBER[parts.weekday],
  };
};

const previousDate = (ymd) => {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d - 1)).toISOString().slice(0, 10);
};

/**
 * The scheduled time whose window is open at `now`, or null. A window opens at its time and stays open
 * `windowMinutes` (it may run past midnight: it then belongs to the day it started). The day it started must be one
 * of the chosen weekdays. Windows never overlap (readSchedule), so at most one is open.
 * Returns { key: 'YYYY-MM-DD@HH:MM', localDate, slot, opensAt, closesAt }.
 */
export const openOccurrence = (schedule, now) => {
  if (!schedule?.slots?.length) return null;
  const tz = schedule.timezone || DEFAULT_TIMEZONE;
  const w = schedule.windowMinutes || DEFAULT_WINDOW_MINUTES;
  const weekdays = schedule.weekdays?.length ? schedule.weekdays : ALL_WEEKDAYS;
  const here = localParts(now, tz);
  const intoMinute = here.seconds * 1000 + (now.getTime() % 1000);
  const candidates = [
    { date: here.date, weekday: here.weekday, offset: 0 },
    { date: previousDate(here.date), weekday: ((here.weekday + 5) % 7) + 1, offset: DAY_MINUTES },
  ];
  for (const day of candidates) {
    if (!weekdays.includes(day.weekday)) continue;
    const nowMin = here.minutes + day.offset; // minutes since the start of that day
    for (const slot of schedule.slots) {
      const start = minutesOf(slot);
      if (nowMin >= start && nowMin < start + w) {
        const sinceOpen = (nowMin - start) * 60000 + intoMinute;
        const opensAt = new Date(now.getTime() - sinceOpen);
        return { key: `${day.date}@${slot}`, localDate: day.date, slot, opensAt, closesAt: new Date(opensAt.getTime() + w * 60000) };
      }
    }
  }
  return null;
};

/** Whether any chosen weekday falls on a date between start and end in the schedule's time zone. */
export const runsOnSomeDay = (schedule, startAt, endAt) => {
  const start = new Date(startAt).getTime();
  const end = new Date(endAt).getTime();
  if (end - start >= 7 * 864e5) return true;
  const days = new Set();
  for (let t = start; t <= end + 864e5; t += 3600e3) days.add(localParts(new Date(Math.min(t, end)), schedule.timezone).weekday);
  return schedule.weekdays.some((d) => days.has(d));
};
