import mongoose from 'mongoose';
import { getBackupDbConnection } from '../../../config/backupDb.config.js';
import { getBackupModels } from '../models/backupAtlas.model.js';
import { getRedisClient } from '../../../config/redis.config.js';
import { AdminAlert } from '../models/adminAlert.model.js';
import { SystemErrorLog } from '../models/systemErrorLog.model.js';
import { backupService } from './backup.service.js';
import { getStorageStatus, readSetting, SCHEDULE_SETTINGS_KEY, DEFAULT_SCHEDULE_SETTINGS } from './backupStorage.service.js';
import { backupSchedulerState, nextScheduledRun } from '../../../jobs/backupScheduler.job.js';
import { logger, redactSensitiveText } from '../../../config/logger.config.js';

const STATE_NAMES = { 0: 'disconnected', 1: 'connected', 2: 'connecting', 3: 'disconnecting' };
const DAY = 24 * 60 * 60 * 1000;
const startedAt = new Date(Date.now() - Math.round(process.uptime() * 1000));

/** Run one check; a failure becomes { ok: false, error } with a fixed message (never the raw error). */
const check = async (label, fn) => {
  const t0 = Date.now();
  try {
    return { ok: true, ...(await fn()), checkMs: Date.now() - t0 };
  } catch (err) {
    logger.error({ err: err.message }, `[health] ${label} check failed`);
    return { ok: false, error: `${label} check failed.`, checkMs: Date.now() - t0 };
  }
};

export const systemHealthService = {
  async report(now = new Date()) {
    const since = new Date(now.getTime() - DAY);
    const weekAgo = new Date(now.getTime() - 7 * DAY);

    const database = await check('Database', async () => {
      const conn = mongoose.connection;
      const state = STATE_NAMES[conn.readyState] || 'unknown';
      if (conn.readyState !== 1) return { ok: false, state };
      const p0 = Date.now();
      await conn.db.admin().ping();
      const pingMs = Date.now() - p0;
      const stats = await conn.db.stats();
      let topology = 'standalone';
      try {
        const hello = await conn.db.admin().command({ hello: 1 });
        topology = hello.setName ? 'replica set' : hello.msg === 'isdbgrid' ? 'sharded' : 'standalone';
      } catch { /* not allowed on some plans */ }
      return {
        state,
        pingMs,
        topology,
        collections: stats.collections,
        documents: stats.objects,
        dataBytes: stats.dataSize,
        storageBytes: stats.storageSize,
        indexBytes: stats.indexSize,
      };
    });

    const backupDatabase = await check('Backup database', async () => {
      const conn = await getBackupDbConnection();
      const p0 = Date.now();
      await conn.db.admin().ping();
      return { state: STATE_NAMES[conn.readyState] || 'unknown', pingMs: Date.now() - p0 };
    });

    const redisClient = getRedisClient();
    const redis = {
      ok: redisClient?.status === 'ready',
      configured: Boolean(redisClient),
      state: redisClient ? redisClient.status : 'not configured',
    };

    const backups = await check('Backup', async () => {
      const overview = await backupService.getBackupOverview();
      const { MetadataModel } = getBackupModels(await getBackupDbConnection());
      const [lastSuccess, recentProblems] = await Promise.all([
        MetadataModel.findOne({ status: 'COMPLETED', scope: { $ne: 'SHOP' } }).sort({ createdAt: -1 }).select('backupId createdAt backupType sizeFormatted verification.status').lean(),
        MetadataModel.find({ status: { $in: ['FAILED', 'SKIPPED'] }, createdAt: { $gte: weekAgo } })
          .sort({ createdAt: -1 }).limit(10).select('backupId status backupType createdAt errorMessage').lean(),
      ]);
      return {
        lastBackupAt: overview.lastBackupTime,
        lastBackupStatus: overview.lastBackupStatus,
        lastSuccessfulBackup: lastSuccess ? {
          backupId: lastSuccess.backupId, at: lastSuccess.createdAt, type: lastSuccess.backupType || 'MANUAL',
          size: lastSuccess.sizeFormatted, verification: lastSuccess.verification?.status || 'NOT_CHECKED',
        } : null,
        lastVerifiedBackup: overview.lastVerifiedBackupId ? { backupId: overview.lastVerifiedBackupId, at: overview.lastVerifiedBackupAt } : null,
        totalBackups: overview.totalBackups,
        isBackupRunning: overview.isBackupRunning,
        isRestoreRunning: overview.isRestoreRunning,
        problemsLast7Days: recentProblems.map((b) => ({
          backupId: b.backupId, status: b.status, type: b.backupType || 'MANUAL', at: b.createdAt,
          reason: redactSensitiveText(String(b.errorMessage || (b.status === 'FAILED' ? 'Backup failed' : 'Skipped'))).slice(0, 200),
        })),
      };
    });

    const scheduler = await check('Scheduler', async () => {
      const schedule = await readSetting(SCHEDULE_SETTINGS_KEY, DEFAULT_SCHEDULE_SETTINGS);
      const state = backupSchedulerState();
      return {
        enabled: Boolean(schedule.enabled),
        timeIST: schedule.timeIST,
        runningInThisServer: state.running,
        disabledByEnvironment: state.disabledByEnvironment,
        checkEveryMinutes: state.checkEveryMinutes,
        lastCheck: state.lastCheck,
        nextRunAt: schedule.enabled ? nextScheduledRun(now, schedule.timeIST) : null,
      };
    });

    const storage = await check('Storage', async () => {
      const s = await getStorageStatus();
      return {
        usedBytes: s.usedBytes, quotaBytes: s.quotaBytes, usedPercent: s.usedPercent,
        projectedPercent: s.projectedPercent, source: s.source, limits: s.limits,
        canRunScheduled: s.canRunScheduled, canRunManual: s.canRunManual,
      };
    });

    const alerts = await check('Alerts', async () => {
      const [unread, recent] = await Promise.all([
        AdminAlert.countDocuments({ isRead: false }),
        AdminAlert.find().sort({ createdAt: -1 }).limit(5).select('type severity title message isRead createdAt').lean(),
      ]);
      return { unread, recent };
    });

    const errors = await check('Error log', async () => {
      const [last24h, recent] = await Promise.all([
        SystemErrorLog.countDocuments({ createdAt: { $gte: since } }),
        SystemErrorLog.find().sort({ createdAt: -1 }).limit(10).select('statusCode name message method path requestId createdAt').lean(),
      ]);
      return { last24h, recent };
    });

    const mem = process.memoryUsage();
    const api = {
      ok: true,
      startedAt,
      uptimeSeconds: Math.round(process.uptime()),
      nodeVersion: process.version,
      environment: process.env.NODE_ENV || 'development',
      memory: { rssBytes: mem.rss, heapUsedBytes: mem.heapUsed, heapTotalBytes: mem.heapTotal },
    };

    // Overall status from the checks above; nothing here is assumed
    const issues = [];
    if (!database.ok) issues.push({ level: 'critical', text: 'The main database is not reachable.' });
    if (!backupDatabase.ok) issues.push({ level: 'warning', text: 'The backup database is not reachable.' });
    if (!redis.ok) issues.push({ level: 'warning', text: redis.configured ? 'Redis is not connected; the server is using its in-memory fallback.' : 'Redis is not configured; rate limits are counted per server.' });
    if (backups.ok) {
      const last = backups.lastSuccessfulBackup?.at;
      if (!last) issues.push({ level: 'warning', text: 'No completed full backup exists.' });
      else if (now - new Date(last) > 2 * DAY) issues.push({ level: 'warning', text: 'The last completed full backup is more than 2 days old.' });
      if (!backups.lastVerifiedBackup) issues.push({ level: 'warning', text: 'No backup has passed verification.' });
      if (backups.problemsLast7Days.length) issues.push({ level: 'warning', text: `${backups.problemsLast7Days.length} backup(s) failed or were skipped in the last 7 days.` });
    } else issues.push({ level: 'warning', text: 'Backup status could not be read.' });
    if (scheduler.ok && scheduler.enabled && !scheduler.runningInThisServer) {
      issues.push({ level: 'warning', text: 'Daily backups are switched on, but the scheduler is not running in this server.' });
    }
    if (storage.ok && storage.usedPercent >= Number(storage.limits?.scheduledMaxPercent || 80)) {
      issues.push({ level: 'warning', text: `Backup storage is ${storage.usedPercent}% full.` });
    }
    if (alerts.ok && alerts.unread) issues.push({ level: 'info', text: `${alerts.unread} unread system alert(s).` });
    if (errors.ok && errors.last24h) issues.push({ level: errors.last24h >= 20 ? 'warning' : 'info', text: `${errors.last24h} server error(s) in the last 24 hours.` });

    const status = issues.some((i) => i.level === 'critical') ? 'DOWN' : issues.some((i) => i.level === 'warning') ? 'DEGRADED' : 'HEALTHY';
    return { status, issues, checkedAt: now, api, database, backupDatabase, redis, backups, scheduler, storage, alerts, errors };
  },
};
