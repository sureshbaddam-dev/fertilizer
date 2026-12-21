// Pure helpers for the Demo Requests page.

export const DEMO_STATUS = {
  PENDING: { label: 'New', tone: 'info' },
  CONTACTED: { label: 'Contacted', tone: 'violet' },
  SCHEDULED: { label: 'Scheduled', tone: 'warning' },
  COMPLETED: { label: 'Completed', tone: 'success' },
  APPROVED: { label: 'Demo granted', tone: 'teal' },
  REJECTED: { label: 'Rejected', tone: 'danger' },
};

export const STATUS_FILTERS = [
  { value: '', label: 'All statuses' },
  { value: 'open', label: 'Open (new, contacted, scheduled)' },
  ...['PENDING', 'CONTACTED', 'SCHEDULED', 'COMPLETED', 'APPROVED', 'REJECTED'].map((s) => ({ value: s, label: DEMO_STATUS[s].label })),
];

/** Status changes an admin can pick from the current status. Granting a demo is a separate action. */
export const nextStatuses = (status) => {
  if (status === 'APPROVED') return [];
  return ['PENDING', 'CONTACTED', 'SCHEDULED', 'COMPLETED', 'REJECTED'].filter((s) => s !== status);
};

export const canGrantDemo = (status) => ['PENDING', 'CONTACTED', 'SCHEDULED', 'COMPLETED'].includes(status);

export const PLAN_LABELS = { '1_MONTH': '1 month', '3_MONTHS': '3 months', '6_MONTHS': '6 months' };

/** Value for <input type="datetime-local"> in the browser's time zone */
export const toDateTimeInput = (value) => {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};
