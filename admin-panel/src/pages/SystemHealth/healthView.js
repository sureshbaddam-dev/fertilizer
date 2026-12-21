// Pure helpers for the System Health page.

export const OVERALL = {
  HEALTHY: { label: 'All checks passed', tone: 'success', ring: 'ring-emerald-200 bg-emerald-50 text-emerald-800' },
  DEGRADED: { label: 'Needs attention', tone: 'warning', ring: 'ring-amber-200 bg-amber-50 text-amber-900' },
  DOWN: { label: 'Service problem', tone: 'danger', ring: 'ring-rose-200 bg-rose-50 text-rose-800' },
};

export const formatBytes = (bytes) => {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${units[i]}`;
};

export const formatUptime = (seconds) => {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${m}m`;
  return `${m}m ${s % 60}s`;
};

export const SCHEDULER_ACTIONS = {
  disabled: 'Schedule is off',
  'not-due': 'Not due yet',
  'already-done': "Today's backup already exists",
  skipped: 'Skipped (storage limit)',
  failed: 'Backup failed',
  'backed-up': 'Backup created',
  error: 'Check failed',
};
