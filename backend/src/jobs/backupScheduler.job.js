import { getBackupDbConnection } from '../config/backupDb.config.js';
import { getBackupModels } from '../modules/admin/models/backupAtlas.model.js';
import { backupService } from '../modules/admin/services/backup.service.js';
import { backupRetentionService, istDateKey } from '../modules/admin/services/backupRetention.service.js';
import {
  readSetting, getStorageStatus, SCHEDULE_SETTINGS_KEY, DEFAULT_SCHEDULE_SETTINGS,
} from '../modules/admin/services/backupStorage.service.js';
import { adminAlertService } from '../modules/admin/services/adminAlert.service.js';
import { logger } from '../config/logger.config.js';

const CHECK_EVERY_MS = 10 * 60 * 1000;
const FIRST_CHECK_AFTER_MS = 60 * 1000;
const IST_OFFSET_MINUTES = 330;

let timer = null;
let firstTimer = null;
let isTickRunning = false;
let lastTick = null; // { at, action, error }

const minutesOfDayIST = (now) => {
  const d = new Date(now.getTime() + IST_OFFSET_MINUTES * 60 * 1000);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};
const parseTime = (hhmm) => {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : 150; // 02:30
};

/** When the next daily backup is due (as a Date), given the schedule time in India time. */
export const nextScheduledRun = (now, timeIST) => {
  const target = parseTime(timeIST);
  const todayStartIST = new Date(`${istDateKey(now)}T00:00:00.000+05:30`);
  const todayRun = new Date(todayStartIST.getTime() + target * 60 * 1000);
  return todayRun > now ? todayRun : new Date(todayRun.getTime() + 24 * 60 * 60 * 1000);
};

/**
 * One check of the daily backup. Does nothing unless the schedule is switched on, the day's time
 * (02:30 India time by default) has passed and today has no scheduled backup record yet.
 * A day is attempted once: completed, failed (alert raised) or skipped for storage (alert raised).
 * A busy lock (another backup or a restore) leaves no record, so the next check tries again.
 */
export async function runScheduledBackupCheck({ now = new Date() } = {}) {
  const schedule = await readSetting(SCHEDULE_SETTINGS_KEY, DEFAULT_SCHEDULE_SETTINGS);
  if (!schedule.enabled) return { action: 'disabled' };
  if (minutesOfDayIST(now) < parseTime(schedule.timeIST)) return { action: 'not-due' };

  const scheduledDateKey = istDateKey(now);
  const backupConn = await getBackupDbConnection();
  const { MetadataModel } = getBackupModels(backupConn);
  await MetadataModel.init(); // the one-per-day unique index must exist before the first scheduled backup
  if (await MetadataModel.exists({ scheduledDateKey })) return { action: 'already-done', scheduledDateKey };

  const storage = await getStorageStatus();
  if (!storage.canRunScheduled) {
    const message = `Daily backup for ${scheduledDateKey} skipped: it would bring storage to about ${storage.projectedPercent}% `
      + `of ${storage.limits.quotaMB} MB (limit ${storage.limits.scheduledMaxPercent}%). Apply the retention policy or free space.`;
    try {
      await MetadataModel.create({
        backupId: `AUTO-${scheduledDateKey.replace(/-/g, '')}-SKIPPED`,
        status: 'SKIPPED',
        backupType: 'SCHEDULED',
        scheduledDateKey,
        createdByAdminName: 'System (daily schedule)',
        errorMessage: message,
      });
    } catch (err) {
      if (err?.code === 11000) return { action: 'already-done', scheduledDateKey };
      throw err;
    }
    await adminAlertService.raise({ type: 'BACKUP_SKIPPED', severity: 'CRITICAL', title: 'Daily backup skipped: not enough storage', message, relatedId: scheduledDateKey });
    return { action: 'skipped', scheduledDateKey };
  }

  let metadata;
  try {
    metadata = await backupService.createScheduledBackup({ scheduledDateKey });
  } catch (err) {
    // A failure has already been recorded and alerted by the backup itself; a busy lock is retried next check
    logger.warn({ err: err.message, scheduledDateKey }, '[backup] Scheduled backup did not run');
    return { action: 'failed', scheduledDateKey, message: err.message };
  }

  try {
    await backupRetentionService.apply();
  } catch (err) {
    await adminAlertService.raise({
      type: 'BACKUP_RETENTION_FAILED',
      severity: 'WARNING',
      title: 'Old backups could not be cleaned up',
      message: `The daily backup succeeded, but the retention policy could not be applied: ${String(err.message).slice(0, 300)}`,
      relatedId: metadata.backupId,
    });
  }
  return { action: 'backed-up', scheduledDateKey, backupId: metadata.backupId };
}

const tick = async () => {
  if (isTickRunning) return;
  isTickRunning = true;
  try {
    const result = await runScheduledBackupCheck();
    lastTick = { at: new Date(), action: result?.action || 'unknown', error: null };
  } catch (err) {
    lastTick = { at: new Date(), action: 'error', error: 'The daily backup check failed. See the server log.' };
    logger.error({ err: err.message }, '[backup] Daily backup check failed');
  } finally {
    isTickRunning = false;
  }
};

/** Checks every 10 minutes. Backups only run when an admin has switched the schedule on (off by default). */
export function startBackupScheduler() {
  if (timer || process.env.BACKUP_SCHEDULER_DISABLED === 'true') return;
  firstTimer = setTimeout(tick, FIRST_CHECK_AFTER_MS);
  timer = setInterval(tick, CHECK_EVERY_MS);
  firstTimer.unref?.();
  timer.unref?.();
}

export function stopBackupScheduler() {
  clearTimeout(firstTimer);
  clearInterval(timer);
  firstTimer = null;
  timer = null;
}

/** Whether this server process runs the daily backup check, and what its last check did. */
export function backupSchedulerState() {
  return {
    running: Boolean(timer),
    disabledByEnvironment: process.env.BACKUP_SCHEDULER_DISABLED === 'true',
    checkEveryMinutes: CHECK_EVERY_MS / 60000,
    lastCheck: lastTick,
  };
}
