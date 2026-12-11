/**
 * Exact money arithmetic. Amounts are handled in whole paise internally, so
 * 266.50 stays 266.50 and 0.1 + 0.2 is exactly 0.30.
 *
 * This file exists twice with identical content: backend/src/utils/money.js and
 * frontend/src/utils/money.js. A test (tests/billCalculation.test.mjs) fails if they differ.
 */

/** Rupees to whole paise, half away from zero (also correct for values like 1.005). */
export const toPaise = (rupees) => {
  const n = Number(rupees);
  if (!Number.isFinite(n)) return 0;
  const [whole, fraction = ''] = Math.abs(n).toFixed(10).split('.');
  const paise = Number(whole) * 100 + Number(fraction.slice(0, 2)) + (Number(fraction[2]) >= 5 ? 1 : 0);
  return n < 0 ? -paise : paise;
};

export const fromPaise = (paise) => paise / 100;

/** Rounds a rupee amount to the paisa. */
export const roundPaise = (rupees) => fromPaise(toPaise(rupees));

/** Share of an amount in paise, rounded half away from zero: amount × numerator / denominator. */
export const sharePaise = (paise, numerator, denominator) => {
  if (!denominator) return 0;
  const exact = (paise * numerator) / denominator;
  return Math.sign(exact) * Math.round(Math.abs(exact) + 1e-9);
};

/** Indian number format, with paise only when there are any: 1,234 · 1,234.50 · 266.05 */
export const formatAmount = (rupees) => {
  const value = roundPaise(rupees);
  const digits = Number.isInteger(value) ? 0 : 2;
  return value.toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
};

/** A percentage of an amount in paise (percent may have decimals, e.g. 2.5 %). */
export const percentOfPaise = (paise, percent) => sharePaise(paise, Math.round(Number(percent) * 10000), 1000000);
