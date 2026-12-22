import express from 'express';
import { requireAdminRole } from './middlewares/admin.middleware.js';
import { adminController } from './controllers/admin.controller.js';

import adminAuthRoutes from './adminAuth.routes.js';
import backupRoutes from './backup.routes.js';
import { adminAlertController } from './controllers/adminAlert.controller.js';
import { adminActivityController } from './controllers/adminActivity.controller.js';
import { systemHealthController } from './controllers/systemHealth.controller.js';
import { announcementController } from './controllers/announcement.controller.js';
import { dataTransferController } from './controllers/dataTransfer.controller.js';
import { adminNotificationController } from './controllers/adminNotification.controller.js';
import { parseNotificationMedia } from './middlewares/notificationMedia.middleware.js';
import { advertisementController } from '../promotions/controllers/promotion.controller.js';

const router = express.Router();

// Public Admin Auth Endpoints (/api/v1/admin/auth/send-otp, /verify-otp, etc.)
router.use('/auth', adminAuthRoutes);

// Require Admin role & token signed with ADMIN_JWT_SECRET for all protected admin routes
router.use(requireAdminRole());

// Granular Least-Privilege Role Authorizers
const superAdminOnly = requireAdminRole(['super_admin']);
const adminOnly = requireAdminRole(['super_admin', 'admin']);
const financeAdminAuth = requireAdminRole(['super_admin', 'admin', 'finance_admin']);
const supportAdminAuth = requireAdminRole(['super_admin', 'admin', 'support_admin']);

// Dashboard & Stats (Accessible to all valid authenticated admins)
router.get('/dashboard/stats', adminController.getDashboardStats);
router.get('/dashboard/analytics', adminController.getDashboardAnalytics);
router.get('/dashboard/activity', adminController.getRecentActivity);

// User Management
router.get('/users', adminController.getUsersList);
router.get('/users/:userId', adminController.getUserDetails);
router.patch('/users/:userId/status', adminOnly, adminController.toggleUserStatus);

// Backups & Recovery Console (Specific least-privilege endpoints enforced in backup.routes.js)
router.use('/backups', backupRoutes);

// System alerts (failed, skipped or corrupted backups) for super_admin and admin
router.get('/alerts', adminOnly, adminAlertController.list);
router.patch('/alerts/:alertId/read', adminOnly, adminAlertController.markRead);

// Subscriptions & Financial Management (Restricted strictly to super_admin, admin, finance_admin)
router.post('/subscriptions/grant-plan', financeAdminAuth, adminController.grantAdminSubscription);
router.post('/subscriptions/grant-demo', financeAdminAuth, adminController.grantCustomDemoSubscription);
router.post('/subscriptions/pause', financeAdminAuth, adminController.pauseUserSubscription);
router.post('/subscriptions/resume', financeAdminAuth, adminController.resumeUserSubscription);
router.post('/subscriptions/cancel', financeAdminAuth, adminController.cancelUserSubscription);
router.post('/subscriptions/revoke-demo', financeAdminAuth, adminController.revokeDemoSubscription);
router.get('/subscription-settings', financeAdminAuth, adminController.getSubscriptionSettings);
router.put('/subscription-settings', financeAdminAuth, adminController.updateSubscriptionSettings);
router.get('/subscriptions/history', financeAdminAuth, adminController.getSubscriptionHistory);

// Visitor Analytics
router.get('/analytics/visitors', adminController.getVisitorAnalytics);

// Payments & Transactions (Restricted to finance-authorized roles)
router.get('/payments', financeAdminAuth, adminController.getPaymentsList);

// Admins & Roles Management
router.get('/admins', adminOnly, adminController.getAdminsList);
router.post('/admins', adminOnly, adminController.createAdminUser);
router.patch('/admins/:adminId/role', superAdminOnly, adminController.updateAdminRole);
router.patch('/admins/:adminId/status', superAdminOnly, adminController.updateAdminStatus);
router.delete('/admins/:adminId', superAdminOnly, adminController.deleteAdminUser);

// Notifications
router.post('/notifications/user', supportAdminAuth, adminController.sendSingleUserNotification);
router.post('/notifications/users', supportAdminAuth, adminController.sendSingleUserNotification);
// Broadcast or one shop; a promotional notification may carry one image and one video (super_admin, admin)
router.post('/notifications/send', adminOnly, parseNotificationMedia, adminNotificationController.send);

// Paid advertisements: create, edit (poster image and/or video), activate, pause, end, figures
router.get('/advertisements', adminOnly, advertisementController.list);
router.post('/advertisements', adminOnly, parseNotificationMedia, advertisementController.create);
router.get('/advertisements/places', adminOnly, advertisementController.places);
router.post('/advertisements/audience', adminOnly, advertisementController.audience);
router.get('/advertisements/:id', adminOnly, advertisementController.get);
router.patch('/advertisements/:id', adminOnly, parseNotificationMedia, advertisementController.update);
router.post('/advertisements/:id/activate', adminOnly, advertisementController.activate);
router.post('/advertisements/:id/pause', adminOnly, advertisementController.pause);
router.post('/advertisements/:id/end', adminOnly, advertisementController.end);
router.get('/advertisements/:id/analytics', adminOnly, advertisementController.analytics);
router.get('/notifications/recipients', adminOnly, adminNotificationController.recipients);
router.get('/notifications/history', adminNotificationController.history);

// Audit Logs (Restricted to super_admin and admin)
router.get('/audit-logs', adminOnly, adminController.getAuditLogs);

// Admin Activity: sign-ins and admin actions, filtered and paged on the server
router.get('/activity/summary', adminOnly, adminActivityController.summary);
router.get('/activity/logins', adminOnly, adminActivityController.logins);
router.get('/activity/audit-logs', adminOnly, adminActivityController.auditLogs);

// System Health: live checks of the API, databases, backups, scheduler, storage and recent errors
router.get('/system/health', adminOnly, systemHealthController.report);

// Announcements: drafts, scheduling, publish / unpublish to all or selected shops
router.get('/announcements', adminOnly, announcementController.list);
router.post('/announcements', adminOnly, announcementController.create);
router.get('/announcements/:id', adminOnly, announcementController.get);
router.patch('/announcements/:id', adminOnly, announcementController.update);
router.post('/announcements/:id/publish', adminOnly, announcementController.publish);
router.post('/announcements/:id/unpublish', adminOnly, announcementController.unpublish);

// Shop Data Transfer: COPY only (the source is never changed). Super admin only.
router.post('/data-transfer/preview', superAdminOnly, dataTransferController.preview);
router.get('/data-transfer/history', superAdminOnly, dataTransferController.history);
router.post('/data-transfer', superAdminOnly, dataTransferController.execute);
router.get('/data-transfer/:id', superAdminOnly, dataTransferController.get);
router.post('/data-transfer/:id/undo', superAdminOnly, dataTransferController.undo);

// System Settings (Read: adminOnly; Write: superAdminOnly)
router.get('/settings', adminOnly, adminController.getSystemSettings);
router.patch('/settings', superAdminOnly, adminController.updateSystemSetting);

export default router;
