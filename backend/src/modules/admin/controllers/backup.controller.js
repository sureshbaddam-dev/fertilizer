import { backupService } from '../services/backup.service.js';
import { restoreService } from '../services/restore.service.js';
import { sendSuccess } from '../../../common/apiResponse.js';
import { AppError } from '../../../utils/appError.js';
import { HTTP_STATUS } from '../../../common/httpStatuses.js';
import { backupRetentionService } from '../services/backupRetention.service.js';
import {
  getStorageStatus, readSetting, updateSetting,
  STORAGE_SETTINGS_KEY, SCHEDULE_SETTINGS_KEY, DEFAULT_STORAGE_SETTINGS, DEFAULT_SCHEDULE_SETTINGS,
} from '../services/backupStorage.service.js';
import { getBackupDbConnection } from '../../../config/backupDb.config.js';
import { getBackupModels } from '../models/backupAtlas.model.js';
import { nextScheduledRun } from '../../../jobs/backupScheduler.job.js';
import { logAdminAuditAction } from '../services/admin.service.js';

const auditSetting = (req, action, details) => logAdminAuditAction({
  adminId: req.adminUser._id,
  adminName: req.adminUser.ownerName,
  adminRole: req.adminUser.role,
  action,
  targetType: 'BACKUP',
  targetId: 'SETTINGS',
  targetName: 'Backup settings',
  details,
  req,
});

const backupSettingsView = async () => {
  const [schedule, storageSettings, storage] = await Promise.all([
    readSetting(SCHEDULE_SETTINGS_KEY, DEFAULT_SCHEDULE_SETTINGS),
    readSetting(STORAGE_SETTINGS_KEY, DEFAULT_STORAGE_SETTINGS),
    getStorageStatus(),
  ]);
  const { MetadataModel } = getBackupModels(await getBackupDbConnection());
  const lastScheduled = await MetadataModel.findOne({ backupType: 'SCHEDULED' }).sort({ createdAt: -1 })
    .select('backupId status scheduledDateKey createdAt errorMessage').lean();
  return {
    schedule: { ...schedule, nextRunAt: schedule.enabled ? nextScheduledRun(new Date(), schedule.timeIST) : null },
    storageSettings,
    storage,
    retentionPolicy: backupRetentionService.policy,
    lastScheduled,
  };
};

export const backupController = {
  /** Shops matching a name, owner, mobile, e-mail or shop ID (one page). */
  searchShops: async (req, res, next) => {
    try {
      const { shopDirectoryService } = await import('../services/shopDirectory.service.js');
      const data = await shopDirectoryService.search({ search: req.query.search, page: req.query.page, limit: req.query.limit });
      return sendSuccess(res, 'Shops', data);
    } catch (err) {
      next(err);
    }
  },

  /** What a shop backup of this shop would hold, counted now. Reads only. */
  previewShopBackup: async (req, res, next) => {
    try {
      const data = await backupService.previewShopBackup(req.query.shopId || req.body?.shopId);
      return sendSuccess(res, 'Shop backup preview', data);
    } catch (err) {
      next(err);
    }
  },

  /** Compares one shop of a backup with a destination shop. Reads only. */
  previewShopRestore: async (req, res, next) => {
    try {
      const { shopRestoreService } = await import('../services/shopRestore.service.js');
      const data = await shopRestoreService.preview({
        backupId: req.params.backupId,
        sourceShopId: req.body?.sourceShopId,
        destinationShopId: req.body?.destinationShopId,
      });
      return sendSuccess(res, 'Restore comparison', data);
    } catch (err) {
      next(err);
    }
  },

  /** Adds the destination's missing records from the backup, exactly as previewed. */
  executeShopRestore: async (req, res, next) => {
    try {
      const { shopRestoreService } = await import('../services/shopRestore.service.js');
      const data = await shopRestoreService.execute({
        backupId: req.params.backupId,
        sourceShopId: req.body?.sourceShopId,
        destinationShopId: req.body?.destinationShopId,
        confirmationText: req.body?.confirmationText,
        planHash: req.body?.planHash,
      }, req.adminUser, req);
      return sendSuccess(res, 'Missing records restored', data);
    } catch (err) {
      next(err);
    }
  },

  createShopBackup: async (req, res, next) => {
    try {
      const metadata = await backupService.createShopBackup({ shopId: req.body?.userId, adminUser: req.adminUser, req });
      return sendSuccess(res, 'Shop backup created and verified', metadata);
    } catch (err) {
      next(err);
    }
  },

  verifyBackup: async (req, res, next) => {
    try {
      const result = await backupService.verifyBackup(req.params.backupId, req.adminUser, req);
      return sendSuccess(res, result.verification.status === 'PASSED' ? 'Backup verified' : 'Backup failed verification', result);
    } catch (err) {
      next(err);
    }
  },

  getSettings: async (req, res, next) => {
    try {
      return sendSuccess(res, 'Backup settings fetched successfully', await backupSettingsView());
    } catch (err) {
      next(err);
    }
  },

  updateSchedule: async (req, res, next) => {
    try {
      const { enabled } = req.body || {};
      if (typeof enabled !== 'boolean') throw new AppError('Send enabled: true or false.', HTTP_STATUS.BAD_REQUEST);
      if (enabled) {
        const storage = await getStorageStatus();
        if (!storage.canRunScheduled) {
          throw new AppError(`Daily backups cannot be switched on: storage would reach about ${storage.projectedPercent}% (limit ${storage.limits.scheduledMaxPercent}%). Free space first.`, HTTP_STATUS.CONFLICT);
        }
      }
      await updateSetting(SCHEDULE_SETTINGS_KEY, DEFAULT_SCHEDULE_SETTINGS, { enabled });
      await auditSetting(req, 'BACKUP_SCHEDULE_UPDATED', `Daily backup at 02:30 IST switched ${enabled ? 'ON' : 'OFF'}.`);
      return sendSuccess(res, `Daily backups switched ${enabled ? 'on' : 'off'}`, await backupSettingsView());
    } catch (err) {
      next(err);
    }
  },

  updateStorage: async (req, res, next) => {
    try {
      const quotaMB = Number(req.body?.quotaMB);
      if (!Number.isInteger(quotaMB) || quotaMB < 100 || quotaMB > 1024 * 1024) {
        throw new AppError('Storage quota must be a whole number of MB between 100 and 1048576.', HTTP_STATUS.BAD_REQUEST);
      }
      await updateSetting(STORAGE_SETTINGS_KEY, DEFAULT_STORAGE_SETTINGS, { quotaMB });
      await auditSetting(req, 'BACKUP_STORAGE_UPDATED', `Backup storage quota set to ${quotaMB} MB.`);
      return sendSuccess(res, 'Storage quota saved', await backupSettingsView());
    } catch (err) {
      next(err);
    }
  },

  previewRetention: async (req, res, next) => {
    try {
      return sendSuccess(res, 'Retention preview generated', await backupRetentionService.preview());
    } catch (err) {
      next(err);
    }
  },

  applyRetention: async (req, res, next) => {
    try {
      if (req.body?.confirmationText !== 'APPLY RETENTION') {
        throw new AppError('Type APPLY RETENTION to confirm.', HTTP_STATUS.BAD_REQUEST);
      }
      return sendSuccess(res, 'Retention policy applied', await backupRetentionService.apply({ adminUser: req.adminUser, req }));
    } catch (err) {
      next(err);
    }
  },

  createBackup: async (req, res, next) => {
    try {
      const metadata = await backupService.createDatabaseBackup({
        adminUser: req.adminUser,
        req,
      });
      return sendSuccess(res, 'Database backup created successfully', metadata);
    } catch (err) {
      next(err);
    }
  },

  getBackupOverview: async (req, res, next) => {
    try {
      const overview = await backupService.getBackupOverview();
      return sendSuccess(res, 'Backup overview fetched successfully', overview);
    } catch (err) {
      next(err);
    }
  },

  getBackupHistory: async (req, res, next) => {
    try {
      const { page, limit, type, status } = req.query;
      const history = await backupService.getBackupHistory({ page, limit, type, status });
      return sendSuccess(res, 'Backup history fetched successfully', history);
    } catch (err) {
      next(err);
    }
  },

  getBackupDetails: async (req, res, next) => {
    try {
      const { backupId } = req.params;
      const details = await backupService.getBackupDetails(backupId);
      return sendSuccess(res, 'Backup details fetched successfully', details);
    } catch (err) {
      next(err);
    }
  },

  // Streamed one chunk at a time so a large backup is never held in memory whole.
  // Password hashes and other credentials are removed from every record (see backup.service.js).
  downloadBackup: async (req, res, next) => {
    const backupId = String(req.params.backupId);
    if (!/^[A-Z]+-[0-9A-Z-]+$/.test(backupId)) return next(new AppError('Backup not found.', HTTP_STATUS.NOT_FOUND));
    const parts = backupService.downloadParts(backupId);
    let started = false;
    try {
      for await (const part of parts) {
        if (!started) {
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Content-Disposition', `attachment; filename="${backupId}_FULL_SNAPSHOT.json"`);
          res.setHeader('Cache-Control', 'no-store');
          started = true;
        }
        if (!res.write(part)) await new Promise((resolve) => res.once('drain', resolve));
        if (res.destroyed) return undefined;
      }
      res.end();
      await backupService.recordDownload(backupId, req.adminUser, req);
      return undefined;
    } catch (err) {
      if (!started) return next(err);
      // Headers are already sent: cut the response so the file is visibly incomplete instead of silently wrong
      res.destroy(err);
      return undefined;
    }
  },

  deleteBackup: async (req, res, next) => {
    try {
      const { backupId } = req.params;
      const { confirmationText } = req.body;
      const result = await backupService.deleteBackup(backupId, confirmationText, req.adminUser, req);
      return sendSuccess(res, 'Backup deleted successfully', result);
    } catch (err) {
      next(err);
    }
  },

  // RESTORE ENDPOINTS
  analyzeRestore: async (req, res, next) => {
    try {
      const { backupId } = req.params;
      const { targetUserId } = req.body;
      const analysis = await restoreService.analyzeBackupForRestore({
        backupId,
        targetUserId,
      });
      return sendSuccess(res, 'Restore analysis generated successfully', analysis);
    } catch (err) {
      next(err);
    }
  },

  executeRestore: async (req, res, next) => {
    try {
      const { backupId } = req.params;
      const { targetUserId, selectedCollections, confirmationText, ticketId } = req.body;
      const result = await restoreService.executeRestore({
        backupId,
        targetUserId,
        selectedCollections,
        confirmationText,
        ticketId,
        adminUser: req.adminUser,
        req,
      });
      return sendSuccess(res, 'Missing-records-only restore executed successfully', result);
    } catch (err) {
      next(err);
    }
  },

  getRestoreHistory: async (req, res, next) => {
    try {
      const history = await restoreService.getRestoreHistory();
      return sendSuccess(res, 'Restore history fetched successfully', history);
    } catch (err) {
      next(err);
    }
  },
};
