import { getBackupDbConnection } from '../../../config/backupDb.config.js';
import { getBackupModels } from '../models/backupAtlas.model.js';
import { backupTypeOf, protectedBackupIds } from './backup.service.js';
import { logAdminAuditAction } from './admin.service.js';
import { formatBytes } from './backupStorage.service.js';
import { readJobLock, BACKUP_LOCK, RESTORE_LOCK } from './backupJobLock.service.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { logger } from '../../../config/logger.config.js';

// Approved policy
export const RETENTION_POLICY = { scheduledDaily: 7, scheduledWeekly: 4, manualLatest: 10, safetyDays: 14 };

const IST_OFFSET_MS = 330 * 60 * 1000;
/** YYYY-MM-DD in India time. */
export const istDateKey = (date) => new Date(new Date(date).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
/** Monday (India time) of the week a date falls in, as YYYY-MM-DD. */
export const istWeekKey = (date) => {
  const d = new Date(new Date(date).getTime() + IST_OFFSET_MS);
  const day = (d.getUTCDay() + 6) % 7; // 0 = Monday
  d.setUTCDate(d.getUTCDate() - day);
  return d.toISOString().slice(0, 10);
};

/**
 * Decides which backups to keep and which to delete. Reads nothing and changes nothing.
 *  - Scheduled: the newest backup of each of the last 7 days that have one, plus the newest of each of the
 *    4 most recent earlier weeks.
 *  - Manual: the 10 newest. Safety: those younger than 14 days. Shop backups: never deleted automatically.
 *  - Always kept: running, failed or skipped records (they hold no data), the newest verified full backup, and
 *    backups a running restore uses (`protectedIds`: id -> reason).
 */
export const planRetention = (backups, { now = new Date(), protectedIds = new Map(), policy = RETENTION_POLICY } = {}) => {
  const keep = [];
  const remove = [];
  const decide = (b, isKept, reason) => (isKept ? keep : remove).push({
    backupId: b.backupId,
    backupType: backupTypeOf(b),
    createdAt: b.createdAt,
    sizeBytes: b.sizeBytes || 0,
    reason,
  });
  const newestFirst = [...backups].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

  const candidates = [];
  for (const b of newestFirst) {
    if (b.status !== 'COMPLETED') decide(b, true, b.status === 'IN_PROGRESS' ? 'running' : 'record only (holds no backup data)');
    else if (protectedIds.has(b.backupId)) decide(b, true, protectedIds.get(b.backupId));
    else candidates.push(b);
  }

  const scheduled = candidates.filter((b) => backupTypeOf(b) === 'SCHEDULED');
  const daily = new Set();
  const dailyDays = new Set();
  for (const b of scheduled) {
    const day = b.scheduledDateKey || istDateKey(b.createdAt);
    if (dailyDays.has(day) || dailyDays.size >= policy.scheduledDaily) continue;
    dailyDays.add(day);
    daily.add(b.backupId);
  }
  const oldestDaily = [...dailyDays].sort()[0];
  const weekly = new Set();
  const weeks = new Set();
  for (const b of scheduled) {
    if (daily.has(b.backupId)) continue;
    const day = b.scheduledDateKey || istDateKey(b.createdAt);
    if (oldestDaily && day >= oldestDaily) continue;
    const week = istWeekKey(b.createdAt);
    if (weeks.has(week) || weeks.size >= policy.scheduledWeekly) continue;
    weeks.add(week);
    weekly.add(b.backupId);
  }

  let manualKept = 0;
  const safetyCutoff = new Date(new Date(now).getTime() - policy.safetyDays * 24 * 60 * 60 * 1000);
  for (const b of candidates) {
    const type = backupTypeOf(b);
    if (type === 'SCHEDULED') {
      if (daily.has(b.backupId)) decide(b, true, 'daily (last 7 days with a backup)');
      else if (weekly.has(b.backupId)) decide(b, true, 'weekly (last 4 weeks)');
      else decide(b, false, 'older scheduled backup');
    } else if (type === 'MANUAL') {
      manualKept += 1;
      decide(b, manualKept <= policy.manualLatest, manualKept <= policy.manualLatest ? `manual (newest ${policy.manualLatest})` : `beyond the newest ${policy.manualLatest} manual backups`);
    } else if (type === 'SAFETY') {
      const isRecent = new Date(b.createdAt) >= safetyCutoff;
      decide(b, isRecent, isRecent ? `safety (younger than ${policy.safetyDays} days)` : `safety backup older than ${policy.safetyDays} days`);
    } else {
      decide(b, true, 'shop backups are not deleted automatically');
    }
  }
  return { keep, delete: remove };
};

const currentPlan = async () => {
  const backupConn = await getBackupDbConnection();
  const { MetadataModel } = getBackupModels(backupConn);
  const backups = await MetadataModel.find()
    .select('backupId backupType status scope createdAt sizeBytes scheduledDateKey verification')
    .lean();
  const plan = planRetention(backups, { protectedIds: await protectedBackupIds(backupConn) });
  return { backupConn, plan };
};

export const backupRetentionService = {
  policy: RETENTION_POLICY,

  async preview() {
    const { plan } = await currentPlan();
    const freedBytes = plan.delete.reduce((sum, b) => sum + b.sizeBytes, 0);
    return { policy: RETENTION_POLICY, ...plan, freedBytes, freedFormatted: formatBytes(freedBytes) };
  },

  /**
   * Deletes what the policy no longer keeps, plus leftover chunks of backups that no longer exist.
   * Refused while a backup or restore runs. `adminUser` is null when the daily job applies it.
   */
  async apply({ adminUser = null, req = null } = {}) {
    if (await readJobLock(BACKUP_LOCK) || await readJobLock(RESTORE_LOCK)) {
      throw new AppError('A backup or restore is running. Apply the retention policy after it has finished.', HTTP_STATUS.CONFLICT);
    }
    const { backupConn, plan } = await currentPlan();
    const { MetadataModel, SnapshotModel, ChunkModel } = getBackupModels(backupConn);
    const deleted = [];
    for (const b of plan.delete) {
      // Deleted only if it is still the same completed backup (not changed or claimed in the meantime)
      const res = await MetadataModel.deleteOne({ backupId: b.backupId, status: 'COMPLETED' });
      if (!res.deletedCount) continue;
      await Promise.all([SnapshotModel.deleteOne({ backupId: b.backupId }), ChunkModel.deleteMany({ backupId: b.backupId })]);
      deleted.push(b);
    }

    // Data left behind by backups whose record is gone or failed
    const known = new Set((await MetadataModel.find({ status: { $in: ['COMPLETED', 'IN_PROGRESS'] } }).select('backupId').lean()).map((m) => m.backupId));
    const orphanIds = [...new Set([...(await ChunkModel.distinct('backupId')), ...(await SnapshotModel.distinct('backupId'))])].filter((id) => !known.has(id));
    if (orphanIds.length) {
      await Promise.all([ChunkModel.deleteMany({ backupId: { $in: orphanIds } }), SnapshotModel.deleteMany({ backupId: { $in: orphanIds } })]);
    }

    const freedBytes = deleted.reduce((sum, b) => sum + b.sizeBytes, 0);
    const summary = `Retention policy applied: ${deleted.length} backup(s) deleted (${formatBytes(freedBytes)})`
      + `${orphanIds.length ? `, leftover data of ${orphanIds.length} removed` : ''}. Kept: ${plan.keep.length}.`;
    if (adminUser) {
      await logAdminAuditAction({
        adminId: adminUser._id,
        adminName: adminUser.ownerName,
        adminRole: adminUser.role,
        action: 'BACKUP_RETENTION_APPLIED',
        targetType: 'BACKUP',
        targetId: 'RETENTION',
        targetName: 'Retention policy',
        details: `${summary} Deleted: ${deleted.map((d) => d.backupId).join(', ') || 'none'}.`,
        req,
      });
    } else if (deleted.length) {
      logger.info({ deleted: deleted.length }, '[backup] Retention policy applied by the daily job');
    }
    return { deleted, keptCount: plan.keep.length, orphansRemoved: orphanIds.length, freedBytes, freedFormatted: formatBytes(freedBytes), summary };
  },
};
