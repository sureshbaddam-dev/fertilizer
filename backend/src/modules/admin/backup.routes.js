import express from 'express';
import { requireAdminRole } from './middlewares/admin.middleware.js';
import { backupController } from './controllers/backup.controller.js';

const router = express.Router();

// Role-based Access Levels for Backup & Disaster Recovery
const superAdminOnly = requireAdminRole(['super_admin']);
const backupAdminAuth = requireAdminRole(['super_admin', 'admin']);

// Admin Database Backup Endpoints (super_admin, admin)
router.post('/create', backupAdminAuth, backupController.createBackup);
router.post('/', backupAdminAuth, backupController.createBackup);
router.get('/overview', backupAdminAuth, backupController.getBackupOverview);
router.get('/', backupAdminAuth, backupController.getBackupHistory);

// One shop's data only (super_admin, admin): find the shop, see what its backup would hold, back it up
router.get('/shops', backupAdminAuth, backupController.searchShops);
router.get('/shop/preview', backupAdminAuth, backupController.previewShopBackup);
router.post('/shop', backupAdminAuth, backupController.createShopBackup);

// Storage, daily schedule and retention. Viewing: super_admin, admin. Changing: super_admin only.
router.get('/settings', backupAdminAuth, backupController.getSettings);
router.patch('/settings/schedule', superAdminOnly, backupController.updateSchedule);
router.patch('/settings/storage', superAdminOnly, backupController.updateStorage);
router.get('/retention/preview', backupAdminAuth, backupController.previewRetention);
router.post('/retention/apply', superAdminOnly, backupController.applyRetention);

// Restore History (super_admin, admin)
router.get('/restore/history', backupAdminAuth, backupController.getRestoreHistory);

// Specific Backup Details (super_admin, admin)
router.get('/:backupId', backupAdminAuth, backupController.getBackupDetails);

// Re-check a backup's checksums (super_admin, admin; reads only)
router.post('/:backupId/verify', backupAdminAuth, backupController.verifyBackup);

// Highly Sensitive / Destructive Operations: STRICTLY SUPER_ADMIN ONLY
router.get('/:backupId/download', superAdminOnly, backupController.downloadBackup);
router.delete('/:backupId', superAdminOnly, backupController.deleteBackup);

// Restore Analysis & Execution: STRICTLY SUPER_ADMIN ONLY
router.post('/:backupId/restore/analyze', superAdminOnly, backupController.analyzeRestore);
router.post('/:backupId/restore/preview', superAdminOnly, backupController.analyzeRestore);
router.post('/:backupId/restore/execute', superAdminOnly, backupController.executeRestore);
router.post('/:backupId/restore', superAdminOnly, backupController.executeRestore);

// One shop of a backup into an existing shop, adding only what is missing: STRICTLY SUPER_ADMIN ONLY
router.post('/:backupId/shop-restore/preview', superAdminOnly, backupController.previewShopRestore);
router.post('/:backupId/shop-restore/execute', superAdminOnly, backupController.executeShopRestore);

export default router;
