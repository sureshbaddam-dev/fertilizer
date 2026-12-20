import mongoose from 'mongoose';
import { envConfig } from './env.config.js';
import { logger } from './logger.config.js';

// Billing, purchases and returns use transactions. A standalone server (no replica set) cannot run them,
// so the app falls back to saving without one: fine for local development, but every change of a bill is
// then no longer all-or-nothing. Production (Atlas) is a replica set. Say so once, at startup.
const warnIfStandalone = async () => {
  try {
    const hello = await mongoose.connection.db.admin().command({ hello: 1 });
    if (!hello.setName && hello.msg !== 'isdbgrid') {
      logger.warn('MongoDB is a standalone server: transactions are not available, so bills, purchases and returns are saved without one. Run MongoDB as a replica set (as Atlas does) to keep these saves all-or-nothing.');
    }
  } catch (err) {
    logger.debug(`MongoDB topology check skipped: ${err.message}`);
  }
};

export const connectDatabase = async () => {
  try {
    if (mongoose.connection.readyState === 1) {
      logger.info('MongoDB already connected, reusing existing connection.');
      return mongoose.connection;
    }

    mongoose.connection.on('connected', () => {
      logger.info('MongoDB connected');
    });

    mongoose.connection.on('error', (err) => {
      logger.error(err, 'MongoDB connection failed');
    });

    await mongoose.connect(envConfig.mongo.uri, {
      autoIndex: envConfig.env !== 'production',
      serverSelectionTimeoutMS: 5000,
      socketTimeoutMS: 45000,
      family: 4,
      maxPoolSize: parseInt(process.env.MONGODB_MAX_POOL_SIZE || '25', 10),
      minPoolSize: parseInt(process.env.MONGODB_MIN_POOL_SIZE || '5', 10),
      retryWrites: true,
    });
    logger.info(`Primary MongoDB connected successfully to database: ${mongoose.connection.name}`);
    await warnIfStandalone();
    return mongoose.connection;
  } catch (error) {
    logger.error(`Failed to connect to Primary MongoDB: ${error.message}. Primary database write operations are halted. Do NOT fall back to backup database.`);
    throw error;
  }
};

export const disconnectDatabase = async () => {
  try {
    await mongoose.disconnect();
    logger.info('MongoDB disconnected cleanly.');
  } catch (error) {
    logger.error({ error }, 'Error disconnecting MongoDB.');
  }
};
