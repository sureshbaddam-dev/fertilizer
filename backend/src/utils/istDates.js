// Calendar days for reports, in Indian time. The server may run in UTC
// (Render), where "today" would otherwise start at 5:30 am IST.
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
export const REPORT_TIMEZONE = 'Asia/Kolkata';

/** Year, month (0-11) and day of a moment, as seen in India. */
export const istDateParts = (date = new Date()) => {
  const d = new Date(date.getTime() + IST_OFFSET_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth(), day: d.getUTCDate() };
};

/** First moment of an IST calendar day. Day and month may overflow (day 0 = last day of the month before). */
export const istStartOf = (year, month, day) => new Date(Date.UTC(year, month, day) - IST_OFFSET_MS);

/** Last moment of an IST calendar day. */
export const istEndOf = (year, month, day) => new Date(Date.UTC(year, month, day + 1) - IST_OFFSET_MS - 1);

/**
 * A date picked in a form ("2026-12-09") as the start or the whole end of
 * that IST day. Returns null when the value is not a real date.
 */
export const parseIstDay = (value, { end = false } = {}) => {
  if (typeof value !== 'string' || !value.trim()) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const [year, month, day] = [Number(m[1]), Number(m[2]) - 1, Number(m[3])];
  const check = new Date(Date.UTC(year, month, day));
  if (check.getUTCMonth() !== month || check.getUTCDate() !== day) return null; // e.g. 2026-02-30
  return end ? istEndOf(year, month, day) : istStartOf(year, month, day);
};
