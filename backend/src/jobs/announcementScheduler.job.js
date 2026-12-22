import { announcementService } from '../modules/admin/services/announcement.service.js';
import { logger } from '../config/logger.config.js';

const CHECK_EVERY_MS = 60 * 1000;
let timer = null;
let running = false;

const tick = async () => {
  if (running) return;
  running = true;
  try {
    await announcementService.publishDue();
  } catch (err) {
    logger.error({ err: err.message }, '[announcements] Scheduled publish check failed');
  } finally {
    running = false;
  }
};

/** Publishes scheduled announcements once their time comes (checked every minute). */
export function startAnnouncementScheduler() {
  if (timer || process.env.ANNOUNCEMENT_SCHEDULER_DISABLED === 'true') return;
  timer = setInterval(tick, CHECK_EVERY_MS);
  timer.unref?.();
}

export function stopAnnouncementScheduler() {
  clearInterval(timer);
  timer = null;
}
