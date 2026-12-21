import Redis from 'ioredis';
import { envConfig } from './env.config.js';
import { logger } from './logger.config.js';

let redisClient = null;
const readyListeners = new Set();

export const onRedisReady = (listener) => {
  if (typeof listener === 'function') {
    readyListeners.add(listener);
  }
  return () => readyListeners.delete(listener);
};

export const connectRedis = () => {
  if (redisClient) {
    if (redisClient.status === 'wait') {
      redisClient.connect().catch(() => {});
    }
    return redisClient;
  }

  redisClient = new Redis({
    host: envConfig.redis.host,
    port: envConfig.redis.port,
    password: envConfig.redis.password,
    maxRetriesPerRequest: null,
    lazyConnect: true,
    retryStrategy(times) {
      const delay = Math.min(times * 50, 2000);
      return delay;
    },
  });

  redisClient.on('connect', () => {
    logger.info('Redis connection established successfully.');
  });

  redisClient.on('ready', () => {
    for (const listener of readyListeners) {
      try {
        listener();
      } catch (_err) {
        // Ignore listener errors during reconnect cleanup
      }
    }
  });

  redisClient.on('error', (_err) => {
    // Suppress unhandled error crash when Redis is offline locally
  });

  redisClient.connect().catch(() => {
    // Handled by error listener and retryStrategy when Redis is unavailable
  });

  return redisClient;
};

export const getRedisClient = () => {
  if (!redisClient) {
    return connectRedis();
  }
  if (redisClient.status === 'wait') {
    redisClient.connect().catch(() => {});
  }
  return redisClient;
};

export const disconnectRedis = async () => {
  if (redisClient) {
    if (redisClient.status === 'ready') {
      await redisClient.quit();
    } else {
      redisClient.disconnect();
    }
    redisClient = null;
    logger.info('Redis connection closed cleanly.');
  }
};
