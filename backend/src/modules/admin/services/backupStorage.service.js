import mongoose from 'mongoose';
import { getBackupDbConnection } from '../../../config/backupDb.config.js';
import { SystemSetting } from '../models/systemSetting.model.js';
import { logger } from '../../../config/logger.config.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';

const MB = 1024 * 1024;

// Atlas Free Tier: 512 MB for the whole cluster. Changeable in the panel (e.g. after moving to a larger plan).
export const DEFAULT_STORAGE_SETTINGS = { quotaMB: 512, scheduledMaxPercent: 80, manualMaxPercent: 90 };
export const DEFAULT_SCHEDULE_SETTINGS = { enabled: false, timeIST: '02:30' };
export const STORAGE_SETTINGS_KEY = 'backupStorage';
export const SCHEDULE_SETTINGS_KEY = 'backupSchedule';

// A backup is stored as Extended JSON text, which is larger than the database's own format
const BACKUP_SIZE_FACTOR = 1.6;

export const readSetting = async (key, defaults) => {
  const doc = await SystemSetting.findOne({ key }).lean();
  const value = doc?.value && typeof doc.value === 'object' ? doc.value : {};
  return { ...defaults, ...value };
};

const dbSize = async (db) => {
  const s = await db.command({ dbStats: 1, scale: 1 });
  return { dataSize: Number(s.dataSize || 0), indexSize: Number(s.indexSize || 0), storageSize: Number(s.storageSize || 0) };
};

const hostsOf = (conn) => {
  const hosts = conn?.client?.options?.hosts || [];
  const list = hosts.map((h) => String(h?.host ? `${h.host}:${h.port}` : h)).filter(Boolean);
  return list.length ? list.sort().join(',') : String(conn?.host || '');
};

/**
 * How full the cluster that holds the backups is, and whether a new full backup fits.
 * Conservative on purpose: data + indexes of every database we can see, or of the two VEDIXA databases when
 * the database list is not readable. Only sizes are read; nothing is written.
 */
export const getStorageStatus = async () => {
  const settings = await readSetting(STORAGE_SETTINGS_KEY, DEFAULT_STORAGE_SETTINGS);
  const backupConn = await getBackupDbConnection();
  const mainConn = mongoose.connection;
  const sameCluster = hostsOf(mainConn) === hostsOf(backupConn);

  const [main, backup] = await Promise.all([dbSize(mainConn.db), dbSize(backupConn.db)]);
  let usedBytes = backup.dataSize + backup.indexSize + (sameCluster ? main.dataSize + main.indexSize : 0);
  let source = sameCluster ? 'VEDIXA databases (main + backups)' : 'backup database';
  try {
    const list = await backupConn.db.admin().listDatabases({ nameOnly: false });
    if (Number(list?.totalSize) > usedBytes) {
      usedBytes = Number(list.totalSize);
      source = 'all databases on the cluster';
    }
  } catch (err) {
    logger.debug({ err: err.message }, '[backup] Database list not readable; using VEDIXA database sizes');
  }

  const quotaBytes = Math.round(Number(settings.quotaMB) * MB);
  const estimateNextBackupBytes = Math.round((main.dataSize + main.indexSize) * BACKUP_SIZE_FACTOR);
  const percentAfter = (used) => (quotaBytes > 0 ? (used / quotaBytes) * 100 : 100);
  const projectedPercent = percentAfter(usedBytes + estimateNextBackupBytes);

  return {
    usedBytes,
    quotaBytes,
    usedPercent: Number(percentAfter(usedBytes).toFixed(2)),
    estimateNextBackupBytes,
    projectedPercent: Number(projectedPercent.toFixed(2)),
    mainDataBytes: main.dataSize + main.indexSize,
    backupDataBytes: backup.dataSize + backup.indexSize,
    sameCluster,
    source,
    limits: { scheduledMaxPercent: settings.scheduledMaxPercent, manualMaxPercent: settings.manualMaxPercent, quotaMB: settings.quotaMB },
    canRunScheduled: projectedPercent <= Number(settings.scheduledMaxPercent),
    canRunManual: projectedPercent <= Number(settings.manualMaxPercent),
  };
};

/** Throws a readable error when a backup of this kind would push storage past its limit. */
export const assertStorageAllows = async (kind) => {
  const status = await getStorageStatus();
  const allowed = kind === 'SCHEDULED' ? status.canRunScheduled : status.canRunManual;
  if (!allowed) {
    const limit = kind === 'SCHEDULED' ? status.limits.scheduledMaxPercent : status.limits.manualMaxPercent;
    const err = new AppError(
      `Not enough storage: this backup would bring the cluster to about ${status.projectedPercent}% of ${status.limits.quotaMB} MB `
      + `(limit ${limit}% for ${kind === 'SCHEDULED' ? 'scheduled' : 'manual'} backups). Apply the retention policy or delete old backups first.`,
      HTTP_STATUS.CONFLICT
    );
    err.storage = status;
    throw err;
  }
  return status;
};

export const formatBytes = (bytes) => {
  if (!bytes) return '0 KB';
  const k = 1024;
  const sizes = ['Bytes', 'KB', 'MB', 'GB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(k)), sizes.length - 1);
  return `${parseFloat((bytes / k ** i).toFixed(2))} ${sizes[i]}`;
};

/** Saves part of a settings object, keeping the other values. */
export const updateSetting = async (key, defaults, patch) => {
  const next = { ...(await readSetting(key, defaults)), ...patch };
  await SystemSetting.updateOne({ key }, { $set: { value: next } }, { upsert: true });
  return next;
};
