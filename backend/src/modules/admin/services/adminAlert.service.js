import { AdminAlert } from '../models/adminAlert.model.js';
import { emailService } from '../../../services/email.service.js';
import { logger } from '../../../config/logger.config.js';

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export const adminAlertService = {
  /**
   * Records an alert for the Admin Panel and, when ADMIN_ALERT_EMAIL and SMTP are configured, e-mails it.
   * Never throws: an alert that cannot be stored or sent is logged instead of breaking the job that raised it.
   * Messages must not contain secrets or shop data beyond ids and names.
   */
  async raise({ type, severity = 'WARNING', title, message, relatedId = null }) {
    let alert = null;
    try {
      alert = await AdminAlert.create({ type, severity, title, message, relatedId });
    } catch (err) {
      logger.error({ err: err.message, type }, '[alerts] Could not store an admin alert');
    }

    const to = (process.env.ADMIN_ALERT_EMAIL || '').trim();
    if (!to || !process.env.SMTP_HOST) return alert;
    try {
      await emailService.sendEmail({
        to,
        subject: `[VEDIXA ${severity}] ${title}`,
        text: `${title}\n\n${message}\n\nOpen the Admin Panel (Backup & Recovery) for details.`,
        html: `<p><strong>${escapeHtml(title)}</strong></p><p>${escapeHtml(message)}</p><p>Open the Admin Panel (Backup &amp; Recovery) for details.</p>`,
      });
      if (alert) await AdminAlert.updateOne({ _id: alert._id }, { $set: { emailStatus: 'SENT' } });
    } catch (err) {
      logger.error({ err: err.message, type }, '[alerts] Alert e-mail could not be sent');
      if (alert) await AdminAlert.updateOne({ _id: alert._id }, { $set: { emailStatus: 'FAILED' } }).catch(() => {});
    }
    return alert;
  },

  async list({ unreadOnly = false, limit = 50 } = {}) {
    const query = unreadOnly ? { isRead: false } : {};
    const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
    const [items, unreadCount] = await Promise.all([
      AdminAlert.find(query).sort({ createdAt: -1 }).limit(safeLimit).lean(),
      AdminAlert.countDocuments({ isRead: false }),
    ]);
    return { items, unreadCount };
  },

  async markRead(id) {
    const res = await AdminAlert.updateOne({ _id: id }, { $set: { isRead: true } });
    return { updated: res.modifiedCount };
  },
};
