import crypto from 'crypto';
import os from 'os';
import { getBackupDbConnection } from '../../../config/backupDb.config.js';
import { getBackupModels } from '../models/backupAtlas.model.js';
import { getRestoreHistoryModel } from '../models/restoreAtlas.model.js';
import { logger } from '../../../config/logger.config.js';

export const BACKUP_LOCK = 'backup-job';
export const RESTORE_LOCK = 'restore-job';
export const LOCK_LEASE_MS = 60 * 1000;
const HEARTBEAT_MS = 15 * 1000;

// Identifies this server process; two servers (or a restarted one) never share it
const PROCESS_ID = `${os.hostname()}:${process.pid}:${crypto.randomBytes(4).toString('hex')}`;

/**
 * Takes the lock for one job, or returns null when another live job holds it.
 * The lock lives in the backup database, so it holds across servers and restarts. While held it is renewed
 * every 15 seconds; `onHeartbeat` runs with each renewal (used to show the job is alive).
 */
export const acquireJobLock = async (key, jobId, { onHeartbeat } = {}) => {
  const { LockModel } = getBackupModels(await getBackupDbConnection());
  const ownerId = `${PROCESS_ID}:${crypto.randomBytes(4).toString('hex')}`;
  const now = new Date();
  try {
    await LockModel.findOneAndUpdate(
      { _id: key, expiresAt: { $lt: now } },
      { $set: { ownerId, jobId, acquiredAt: now, heartbeatAt: now, expiresAt: new Date(now.getTime() + LOCK_LEASE_MS) } },
      { upsert: true, returnDocument: 'after' }
    );
  } catch (err) {
    if (err?.code === 11000) return null; // held by a live job
    throw err;
  }

  const handle = { key, jobId, ownerId, isLost: false };
  const renew = async () => {
    const at = new Date();
    const res = await LockModel.updateOne(
      { _id: key, ownerId },
      { $set: { heartbeatAt: at, expiresAt: new Date(at.getTime() + LOCK_LEASE_MS) } }
    );
    if (res.matchedCount === 0) handle.isLost = true;
    else if (onHeartbeat) await onHeartbeat(at);
  };
  const timer = setInterval(() => {
    renew().catch((err) => logger.warn({ err: err.message }, `[backup] Could not renew the ${key} lock`));
  }, HEARTBEAT_MS);
  timer.unref?.();

  handle.assertHeld = () => {
    if (handle.isLost) throw new Error('The job lost its lock (another server took over after a pause). It was stopped.');
  };
  handle.release = async () => {
    clearInterval(timer);
    await LockModel.deleteOne({ _id: key, ownerId }).catch(() => {});
  };
  return handle;
};

/** The job currently holding a lock, or null. */
export const readJobLock = async (key) => {
  const { LockModel } = getBackupModels(await getBackupDbConnection());
  return LockModel.findOne({ _id: key, expiresAt: { $gt: new Date() } }).lean();
};

/**
 * Backups and restores still marked "in progress" whose lock is gone were cut off (restart, crash).
 * They are marked failed; the partial data of an interrupted backup is removed. Returns what was changed.
 */
export const recoverInterruptedJobs = async () => {
  const backupConn = await getBackupDbConnection();
  const { MetadataModel, SnapshotModel, ChunkModel } = getBackupModels(backupConn);
  const RestoreHistoryModel = getRestoreHistoryModel(backupConn);
  const [backupLock, restoreLock] = await Promise.all([readJobLock(BACKUP_LOCK), readJobLock(RESTORE_LOCK)]);
  const recovered = { backups: [], restores: [] };

  // Only jobs silent for longer than a lease: a job that started a moment ago is left alone
  const cutoff = new Date(Date.now() - LOCK_LEASE_MS);
  const staleBackups = await MetadataModel.find({
    status: 'IN_PROGRESS',
    backupId: { $ne: backupLock?.jobId || null },
    $or: [{ heartbeatAt: { $lt: cutoff } }, { heartbeatAt: null, createdAt: { $lt: cutoff } }],
  })
    .select('backupId').lean();
  for (const { backupId } of staleBackups) {
    const res = await MetadataModel.updateOne(
      { backupId, status: 'IN_PROGRESS' },
      { $set: { status: 'FAILED', errorMessage: 'Interrupted: the server stopped before the backup finished. Its partial data was removed.' } }
    );
    if (res.modifiedCount) {
      await Promise.all([SnapshotModel.deleteOne({ backupId }), ChunkModel.deleteMany({ backupId })]);
      recovered.backups.push(backupId);
    }
  }

  const staleRestores = await RestoreHistoryModel.find({
    status: 'IN_PROGRESS',
    restoreId: { $ne: restoreLock?.jobId || null },
    updatedAt: { $lt: cutoff },
  })
    .select('restoreId safetyBackupId').lean();
  for (const { restoreId, safetyBackupId } of staleRestores) {
    const res = await RestoreHistoryModel.updateOne(
      { restoreId, status: 'IN_PROGRESS' },
      {
        $set: {
          status: 'FAILED',
          completedAt: new Date(),
          errorMessage: `Interrupted: the server stopped during the restore. Shops already finished were restored completely; the others were not changed. Safety backup: ${safetyBackupId || 'none'}.`,
        },
      }
    );
    if (res.modifiedCount) recovered.restores.push(restoreId);
  }

  if (recovered.backups.length || recovered.restores.length) {
    logger.warn({ ...recovered }, '[backup] Interrupted jobs were marked failed');
  }
  return recovered;
};
