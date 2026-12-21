// Pure helpers for the Coupons page (no React, so they can be tested in Node).

export const COUPON_STATES = {
  ACTIVE: { label: 'Active', tone: 'success' },
  SCHEDULED: { label: 'Scheduled', tone: 'info' },
  EXPIRED: { label: 'Expired', tone: 'neutral' },
  EXHAUSTED: { label: 'Used up', tone: 'warning' },
  INACTIVE: { label: 'Inactive', tone: 'danger' },
};

export const STATUS_FILTERS = [
  { value: '', label: 'All statuses' },
  { value: 'active', label: 'Active' },
  { value: 'scheduled', label: 'Scheduled' },
  { value: 'expired', label: 'Expired' },
  { value: 'exhausted', label: 'Used up' },
  { value: 'inactive', label: 'Inactive' },
];

export const TYPE_FILTERS = [
  { value: '', label: 'All types' },
  { value: 'PERCENTAGE', label: 'Percentage' },
  { value: 'FLAT', label: 'Fixed amount' },
];

export const ORDER_STATUS = {
  PAID: { label: 'Redeemed', tone: 'success' },
  CREATED: { label: 'Checkout open', tone: 'info' },
  FAILED: { label: 'Payment failed', tone: 'danger' },
  CANCELLED: { label: 'Cancelled', tone: 'neutral' },
};

const rupees = (n) => `₹${Number(n || 0).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
export const formatRupees = rupees;

/** "20% off (up to ₹100)" or "₹50 off" */
export const describeDiscount = (c) => {
  if (!c) return '';
  if (c.discountType === 'PERCENTAGE') {
    return `${c.discountValue}% off${c.maxDiscountAmount ? ` (up to ${rupees(c.maxDiscountAmount)})` : ''}`;
  }
  return `${rupees(c.discountValue)} off`;
};

/** "3 / 50 used" or "3 used" */
export const describeUsage = (c) => (c?.maxUses ? `${c.usedCount || 0} / ${c.maxUses} used` : `${c?.usedCount || 0} used`);

const pad = (n) => String(n).padStart(2, '0');
/** yyyy-mm-dd in the browser's local time, for <input type="date"> */
export const toDateInput = (value) => {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
/** Start of that local day, or its last millisecond, as an ISO string */
export const fromDateInput = (value, endOfDay = false) => {
  if (!value) return null;
  const [y, m, d] = value.split('-').map(Number);
  if (!y || !m || !d) return null;
  const date = endOfDay ? new Date(y, m - 1, d, 23, 59, 59, 999) : new Date(y, m - 1, d, 0, 0, 0, 0);
  return date.toISOString();
};

export const EMPTY_FORM = {
  code: '',
  description: '',
  discountType: 'PERCENTAGE',
  discountValue: '',
  maxDiscountAmount: '',
  minAmount: '',
  startsAt: '',
  validUntil: '',
  maxUses: '',
  perUserLimit: '1',
  applicablePlanCodes: [],
  isActive: true,
};

export const couponToForm = (c) => ({
  code: c.code,
  description: c.description || '',
  discountType: c.discountType,
  discountValue: String(c.discountValue ?? ''),
  maxDiscountAmount: c.maxDiscountAmount === null || c.maxDiscountAmount === undefined ? '' : String(c.maxDiscountAmount),
  minAmount: c.minAmount === null || c.minAmount === undefined ? '' : String(c.minAmount),
  startsAt: toDateInput(c.startsAt),
  validUntil: toDateInput(c.validUntil),
  maxUses: c.maxUses === null || c.maxUses === undefined ? '' : String(c.maxUses),
  perUserLimit: c.perUserLimit === null || c.perUserLimit === undefined ? '' : String(c.perUserLimit),
  applicablePlanCodes: [...(c.applicablePlanCodes || [])],
  isActive: c.isActive !== false,
});

const numberOrNull = (v) => (v === '' || v === null || v === undefined ? null : Number(v));

/**
 * The request body for create (isNew) or edit. Blank optional fields become null (no limit).
 * Only a quick check for the form; the server validates every rule again.
 */
export const formToPayload = (form, { isNew }) => {
  const body = {
    description: form.description.trim(),
    discountType: form.discountType,
    discountValue: Number(form.discountValue),
    maxDiscountAmount: form.discountType === 'PERCENTAGE' ? numberOrNull(form.maxDiscountAmount) : null,
    minAmount: numberOrNull(form.minAmount),
    startsAt: fromDateInput(form.startsAt),
    validUntil: fromDateInput(form.validUntil, true),
    maxUses: numberOrNull(form.maxUses),
    perUserLimit: numberOrNull(form.perUserLimit),
    applicablePlanCodes: form.applicablePlanCodes,
  };
  if (isNew) {
    body.code = form.code.trim().toUpperCase();
    body.isActive = form.isActive;
  }
  return body;
};

/** Field errors the form can show before sending; {} when it looks fine. */
export const validateForm = (form, { isNew }) => {
  const errors = {};
  if (isNew && !/^[A-Z0-9][A-Z0-9_-]{2,29}$/.test(form.code.trim().toUpperCase())) {
    errors.code = '3–30 characters: letters, numbers, hyphen or underscore.';
  }
  const value = Number(form.discountValue);
  if (!form.discountValue || !Number.isFinite(value) || value <= 0) errors.discountValue = 'Enter a value greater than 0.';
  else if (form.discountType === 'PERCENTAGE' && value > 100) errors.discountValue = 'A percentage cannot be more than 100.';
  for (const key of ['maxUses', 'perUserLimit']) {
    if (form[key] !== '' && (!Number.isInteger(Number(form[key])) || Number(form[key]) < 1)) errors[key] = 'A whole number of at least 1, or blank for no limit.';
  }
  if (form.maxDiscountAmount !== '' && !(Number(form.maxDiscountAmount) >= 1)) errors.maxDiscountAmount = 'At least ₹1, or blank for no cap.';
  if (form.minAmount !== '' && !(Number(form.minAmount) >= 0)) errors.minAmount = 'Enter 0 or more, or leave blank.';
  if (form.startsAt && form.validUntil && form.validUntil < form.startsAt) errors.validUntil = 'Expiry must be on or after the start date.';
  return errors;
};

/** What a shop would pay for a plan price: mirrors the server's rule, for the form preview only. */
export const previewDiscount = (form, price) => {
  const base = Number(price) || 0;
  const value = Number(form.discountValue) || 0;
  let discount = form.discountType === 'PERCENTAGE' ? Math.round((base * value) / 100) : value;
  if (form.discountType === 'PERCENTAGE' && form.maxDiscountAmount !== '') discount = Math.min(discount, Number(form.maxDiscountAmount));
  discount = Math.max(0, Math.min(discount, base - 1));
  return { discount, final: base - discount };
};
