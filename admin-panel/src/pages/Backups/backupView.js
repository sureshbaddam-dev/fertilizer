// How backups are described on the Backup & Recovery page. Pure functions, tested in Node.

export const BACKUP_TYPES = {
  MANUAL: { label: 'Manual', tone: 'info' },
  SCHEDULED: { label: 'Daily', tone: 'teal' },
  SAFETY: { label: 'Safety', tone: 'violet' },
  SHOP: { label: 'Shop', tone: 'warning' },
};

/** Older records have no type: their ID tells safety backups apart (same rule as the server). */
export const backupTypeOf = (backup) =>
  backup?.backupType || (String(backup?.backupId || '').startsWith('SAFETY-') ? 'SAFETY' : 'MANUAL');

export const statusView = (status) => ({
  COMPLETED: { label: 'Completed', tone: 'success' },
  IN_PROGRESS: { label: 'Running', tone: 'info' },
  FAILED: { label: 'Failed', tone: 'danger' },
  SKIPPED: { label: 'Skipped', tone: 'warning' },
  PENDING: { label: 'Pending', tone: 'neutral' },
}[status] || { label: status || 'Unknown', tone: 'neutral' });

/** Integrity check result shown next to a backup. */
export const verificationView = (backup) => {
  if (backup?.status !== 'COMPLETED') return { label: '—', tone: 'neutral', title: 'Only completed backups are checked' };
  const v = backup?.verification || {};
  if (v.status === 'PASSED') {
    return {
      label: (backup.formatVersion || 1) >= 2 ? 'Verified' : 'Counts checked',
      tone: 'success',
      title: v.message || 'Checked',
    };
  }
  if (v.status === 'FAILED') return { label: 'Corrupted', tone: 'danger', title: v.message || 'Failed its integrity check: do not restore from it' };
  return { label: 'Not checked', tone: 'neutral', title: 'Run Verify to check this backup' };
};

/**
 * Storage health from the server's figures: 'ok' below the scheduled-backup limit, 'warning' when only manual
 * backups still fit, 'danger' when no backup fits.
 */
export const storageLevel = (storage) => {
  if (!storage) return { tone: 'neutral', label: 'Unknown' };
  if (!storage.canRunManual) return { tone: 'danger', label: 'Full: backups are refused' };
  if (!storage.canRunScheduled) return { tone: 'warning', label: 'Low: daily backups would be skipped' };
  return { tone: 'success', label: 'Enough space' };
};

/** Width of a usage bar, 0–100. */
export const percentWidth = (value) => `${Math.max(0, Math.min(100, Number(value) || 0)).toFixed(1)}%`;

export const describeRetention = (policy) => (policy
  ? [
    `Daily: the last ${policy.scheduledDaily} days, then one per week for ${policy.scheduledWeekly} weeks`,
    `Manual: the newest ${policy.manualLatest}`,
    `Safety (taken before a restore): ${policy.safetyDays} days`,
    'Shop backups and the newest verified full backup: never deleted automatically',
  ]
  : []);

/** Only the super admin downloads, deletes, restores, applies retention or changes settings (server-enforced). */
export const isSuperAdmin = (role) => String(role || '').trim().toLowerCase() === 'super_admin';
