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

// Restore History (super_admin, admin)
router.get('/restore/history', backupAdminAuth, backupController.getRestoreHistory);

// Specific Backup Details (super_admin, admin)
router.get('/:backupId', backupAdminAuth, backupController.getBackupDetails);

// Highly Sensitive / Destructive Operations: STRICTLY SUPER_ADMIN ONLY
router.get('/:backupId/download', superAdminOnly, backupController.downloadBackup);
router.delete('/:backupId', superAdminOnly, backupController.deleteBackup);

// Restore Analysis & Execution: STRICTLY SUPER_ADMIN ONLY
router.post('/:backupId/restore/analyze', superAdminOnly, backupController.analyzeRestore);
router.post('/:backupId/restore/preview', superAdminOnly, backupController.analyzeRestore);
router.post('/:backupId/restore/execute', superAdminOnly, backupController.executeRestore);
router.post('/:backupId/restore', superAdminOnly, backupController.executeRestore);

export default router;
