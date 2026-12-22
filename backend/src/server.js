import app from './app.js';
import { envConfig, validateEnv } from './config/env.config.js';
import { logger } from './config/logger.config.js';
import { connectDatabase, disconnectDatabase } from './config/database.config.js';
import { connectRedis, disconnectRedis } from './config/redis.config.js';
import { startRetentionCleanupScheduler, stopRetentionCleanupScheduler } from './jobs/retentionCleanup.job.js';
import { startBackupScheduler, stopBackupScheduler } from './jobs/backupScheduler.job.js';
import { startAnnouncementScheduler, stopAnnouncementScheduler } from './jobs/announcementScheduler.job.js';

// VEDIXA ERP Server Instance

let server;

const startServer = async () => {
  try {
    // 0. Validate Critical Security Configuration
    validateEnv();

    // 1. Connect MongoDB
    await connectDatabase();



    // 3. Connect Redis
    connectRedis();

    // 3. Start Server Listener
    server = app.listen(envConfig.port, '0.0.0.0', () => {
      logger.info(`Server running on port ${envConfig.port} bound to 0.0.0.0`);
    });

    // 4. Start 90-Day Retention Cleanup Scheduler
    startRetentionCleanupScheduler();

    // 5. Daily backup check (backs up only when switched on in the Admin Panel; off by default)
    startBackupScheduler();
    startAnnouncementScheduler();
  } catch (error) {
    // Include the reason: without it the log shows only that startup failed, not why.
    // The logger keeps it on one line and redacts secrets; validateEnv names variables, never their values.
    logger.error(`Failed to start MANDHI Backend ERP server: ${error?.message || String(error)}`);
    process.exit(1);
  }
};

const gracefulShutdown = async (signal) => {
  logger.info(`Received ${signal}. Starting graceful shutdown...`);

  // Stop background jobs & schedulers
  stopRetentionCleanupScheduler();
  stopBackupScheduler();
  stopAnnouncementScheduler();

  if (server) {
    server.close(async () => {
      logger.info('HTTP server closed.');
      await disconnectDatabase();
      await disconnectRedis();
      logger.info('Graceful shutdown completed successfully.');
      process.exit(0);
    });
  } else {
    process.exit(0);
  }
};

process.on('unhandledRejection', (reason) => {
  logger.error({ reason }, 'Unhandled Promise Rejection detected');
});

process.on('uncaughtException', (error) => {
  logger.error({ error }, 'Uncaught Exception detected');
  process.exit(1);
});

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

startServer();
