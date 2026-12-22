import helmet from 'helmet';
import cors from 'cors';
import compression from 'compression';
import rateLimit from 'express-rate-limit';
import mongoSanitize from 'express-mongo-sanitize';
import { envConfig } from '../config/env.config.js';
import { getRedisClient } from '../config/redis.config.js';
import { AppError } from '../utils/appError.js';
import { HTTP_STATUS } from '../common/httpStatuses.js';
import { logger } from '../config/logger.config.js';
import { getClientIp } from '../utils/ip.utils.js';

/**
 * Production-ready distributed Redis store for express-rate-limit using ioredis.
 * Uses atomic Lua script for INCR + PEXPIRE to guarantee accurate distributed rate limits.
 *
 * Request counts for rate limits, shared by all servers through Redis.
 * While Redis is down or failing, each server keeps counting in its own memory with the same
 * limits, so requests are still limited and the API stays up. The limits are then per server:
 * with N servers a client can make up to N × the limit. A warning is logged once per outage.
 * The memory counts are dropped when Redis answers again.
 */
export class RedisRateLimitStore {
  constructor(prefix = 'rl:') {
    this.prefix = prefix;
    this.memoryStore = new Map(); // key -> { count: number, resetTime: number }
    this.usingMemory = false;
  }

  init(options) {
    this.windowMs = options.windowMs || 900000;
  }

  handleUnavailable(key, reason = 'offline') {
    if (!this.usingMemory) {
      this.usingMemory = true;
      logger.warn(`[Rate limiting] Redis is ${reason}: limits for '${this.prefix}' are now counted on this server only until Redis is back`);
    }
    return this.incrementMemory(key);
  }

  async increment(key) {
    const client = getRedisClient();
    if (!client || client.status !== 'ready') {
      return this.handleUnavailable(key, 'offline');
    }

    const redisKey = `${this.prefix}${key}`;
    const lua = `
      local current = redis.call('incr', KEYS[1])
      if current == 1 then
        redis.call('pexpire', KEYS[1], ARGV[1])
      end
      local pttl = redis.call('pttl', KEYS[1])
      return { current, pttl }
    `;
    try {
      const res = await client.eval(lua, 1, redisKey, this.windowMs);
      if (this.usingMemory) {
        this.usingMemory = false;
        logger.info(`[Rate limiting] Redis is back: limits for '${this.prefix}' are shared again`);
      }
      if (this.memoryStore.size > 0) {
        this.memoryStore.clear();
      }
      const [totalHits, pttl] = res;
      const resetTime = new Date(Date.now() + (pttl > 0 ? pttl : this.windowMs));
      return { totalHits: Number(totalHits), resetTime };
    } catch (_err) {
      return this.handleUnavailable(key, 'erroring');
    }
  }

  incrementMemory(key) {
    const now = Date.now();
    // Bounded in-memory fallback with eviction to prevent memory leak
    if (this.memoryStore.size > 2000) {
      for (const [k, v] of this.memoryStore.entries()) {
        if (v.resetTime <= now) {
          this.memoryStore.delete(k);
        }
      }
    }

    const entry = this.memoryStore.get(key);
    if (!entry || entry.resetTime <= now) {
      const resetTime = now + this.windowMs;
      this.memoryStore.set(key, { count: 1, resetTime });
      return { totalHits: 1, resetTime: new Date(resetTime) };
    }

    entry.count += 1;
    return { totalHits: entry.count, resetTime: new Date(entry.resetTime) };
  }

  async decrement(key) {
    const client = getRedisClient();
    if (client && client.status === 'ready') {
      try {
        await client.decr(`${this.prefix}${key}`);
        return;
      } catch {
        // Counted in memory instead; fall through
      }
    }
    const entry = this.memoryStore.get(key);
    if (entry && entry.count > 0) entry.count -= 1;
  }

  async resetKey(key) {
    const client = getRedisClient();
    if (client && client.status === 'ready') {
      try {
        await client.del(`${this.prefix}${key}`);
      } catch {
        // Nothing more to do; the memory count is dropped below
      }
    }
    this.memoryStore.delete(key);
  }
}

// Dedicated Rate Limiters for Public Analytics
export const analyticsIpLimiter = rateLimit({
  windowMs: envConfig.rateLimit.windowMs,
  max: envConfig.rateLimit.maxAnalytics || 60,
  standardHeaders: true,
  legacyHeaders: false,
  store: new RedisRateLimitStore('rl:analytics:ip:'),
  keyGenerator: (req) => getClientIp(req),
  skip: (req) => {
    if (req.method === 'OPTIONS') return true;
    if (envConfig.env === 'development' && process.env.ENABLE_DEV_RATE_LIMIT !== 'true') return true;
    return false;
  },
  handler: (_req, res) => {
    return res.status(HTTP_STATUS.TOO_MANY_REQUESTS).json({
      success: false,
      message: 'Analytics rate limit exceeded. Please slow down requests.',
      statusCode: HTTP_STATUS.TOO_MANY_REQUESTS,
    });
  },
});

export const analyticsVisitorLimiter = rateLimit({
  windowMs: envConfig.rateLimit.windowMs,
  max: envConfig.rateLimit.maxAnalyticsVisitor || 60,
  standardHeaders: true,
  legacyHeaders: false,
  store: new RedisRateLimitStore('rl:analytics:vid:'),
  keyGenerator: (req) => {
    const vid = req.body?.visitorId;
    return typeof vid === 'string' && vid.trim() ? vid.trim() : getClientIp(req);
  },
  skip: (req) => {
    if (req.method === 'OPTIONS') return true;
    if (envConfig.env === 'development' && process.env.ENABLE_DEV_RATE_LIMIT !== 'true') return true;
    const vid = req.body?.visitorId;
    return !vid || typeof vid !== 'string' || !vid.trim();
  },
  handler: (_req, res) => {
    return res.status(HTTP_STATUS.TOO_MANY_REQUESTS).json({
      success: false,
      message: 'Analytics rate limit exceeded for this visitor. Please slow down requests.',
      statusCode: HTTP_STATUS.TOO_MANY_REQUESTS,
    });
  },
});

export const configureSecurityMiddlewares = (app) => {
  // Helmet for security headers (allowing cross-origin images for static assets)
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: 'cross-origin' },
    })
  );

  // CORS
  const isDevLocalOrigin = (origin) => {
    return /^http:\/\/(localhost|127\.0\.0\.1|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|192\.168\.\d+\.\d+|10\.\d+\.\d+\.\d+)(:\d+)?$/i.test(origin);
  };

  app.use(
    cors({
      origin: (origin, callback) => {
        // 1. Requests without Origin header (e.g. mobile apps, curl, server-to-server webhooks)
        if (!origin) {
          return callback(null, true);
        }

        const isDev = envConfig.env === 'development';
        const allowedOriginsSet = new Set(envConfig.cors.allowedOrigins);

        // 2. Development mode: allow explicit origins or local/LAN development IPs
        if (isDev) {
          if (allowedOriginsSet.has(origin) || isDevLocalOrigin(origin)) {
            return callback(null, true);
          }
          return callback(new AppError('Not allowed by CORS', HTTP_STATUS.FORBIDDEN));
        }

        // 3. Production mode: strictly accept only explicitly configured HTTPS origins
        if (origin.startsWith('https://') && allowedOriginsSet.has(origin)) {
          return callback(null, true);
        }

        return callback(new AppError('Not allowed by CORS', HTTP_STATUS.FORBIDDEN));
      },
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-XSRF-TOKEN', 'X-CSRF-Token'],
    })
  );

  // Compression
  app.use(compression());

  // Mongo Sanitization against NoSQL injection (Express 5 safe)
  app.use((req, _res, next) => {
    if (req.body) mongoSanitize.sanitize(req.body);
    if (req.params) mongoSanitize.sanitize(req.params);
    next();
  });

  // Rate Limiting Tier 1A: IP-Based Auth Limiter (Strict protection against brute-force from single IP)
  const authLimiter = rateLimit({
    windowMs: envConfig.rateLimit.windowMs,
    max: envConfig.rateLimit.maxAuth || 30,
    standardHeaders: true,
    legacyHeaders: false,
    store: new RedisRateLimitStore('rl:auth:ip:'),
    skip: (req) => {
      if (req.method === 'OPTIONS') return true;
      if (envConfig.env === 'development') return true;
      return false;
    },
    handler: (_req, res) => {
      return res.status(HTTP_STATUS.TOO_MANY_REQUESTS).json({
        success: false,
        message: 'Too many authentication attempts. Please try again after 15 minutes.',
        statusCode: HTTP_STATUS.TOO_MANY_REQUESTS,
      });
    },
  });

  // Rate Limiting Tier 1B: Identifier-Based Auth Limiter (Protects accounts against distributed attacks across rotating IPs)
  // The account is named by mobile or email (shop sign-in) or by username (Admin Panel sign-in). Admin usernames get
  // their own key space, so an admin name can never share a counter with a shop's mobile number or email.
  const accountIdentifier = (req) => {
    const raw = req.body?.mobile || req.body?.email;
    if (raw) {
      return typeof raw === 'string' && raw.trim() ? raw.trim().toLowerCase().replace(/[\s\-()]/g, '') : null;
    }
    const username = req.body?.username;
    if (typeof username === 'string' && username.trim()) return `admin:${username.trim().toLowerCase()}`;
    return null;
  };
  const authIdentifierLimiter = rateLimit({
    windowMs: envConfig.rateLimit.windowMs,
    max: 15, // Max 15 attempts per account identifier per 15 minutes
    standardHeaders: true,
    legacyHeaders: false,
    store: new RedisRateLimitStore('rl:auth:id:'),
    keyGenerator: (req) => accountIdentifier(req) || 'anonymous',
    skip: (req) => {
      if (req.method === 'OPTIONS') return true;
      if (envConfig.env === 'development') return true;
      if (!accountIdentifier(req)) return true;
      return false;
    },
    handler: (_req, res) => {
      return res.status(HTTP_STATUS.TOO_MANY_REQUESTS).json({
        success: false,
        message: 'Too many authentication attempts for this account. Please try again after 15 minutes.',
        statusCode: HTTP_STATUS.TOO_MANY_REQUESTS,
      });
    },
  });

  // Rate Limiting Tier 2: General Authenticated ERP API (Generous threshold for ERP multi-tab & reporting usage)
  const generalApiLimiter = rateLimit({
    windowMs: envConfig.rateLimit.windowMs,
    max: envConfig.rateLimit.max || 2000,
    standardHeaders: true,
    legacyHeaders: false,
    store: new RedisRateLimitStore('rl:gen:'),
    skip: (req) => {
      if (req.method === 'OPTIONS') return true;
      if (req.path === '/health' || req.path === '/ping' || req.path.endsWith('/health')) return true;
      if (envConfig.env === 'development') return true;
      return false;
    },
    handler: (_req, res) => {
      return res.status(HTTP_STATUS.TOO_MANY_REQUESTS).json({
        success: false,
        message: 'API rate limit exceeded. Please slow down requests.',
        statusCode: HTTP_STATUS.TOO_MANY_REQUESTS,
      });
    },
  });

  // Rate Limiting Tier 3: heavy or sensitive Admin Panel data operations (create/verify/delete backups, restore,
  // retention, settings, downloads). Reading lists and details is not counted.
  const sensitiveAdminOpsLimiter = rateLimit({
    windowMs: envConfig.rateLimit.windowMs,
    max: Number(process.env.RATE_LIMIT_MAX_ADMIN_DATA_OPS) || 20,
    standardHeaders: true,
    legacyHeaders: false,
    store: new RedisRateLimitStore('rl:admin-sensitive:'),
    skip: (req) => {
      if (req.method === 'OPTIONS') return true;
      if (envConfig.env === 'development') return true;
      if (req.method === 'GET') return !/\/download\/?$/.test(req.path);
      return false;
    },
    handler: (_req, res) => {
      return res.status(HTTP_STATUS.TOO_MANY_REQUESTS).json({
        success: false,
        message: 'Too many backup, restore or download requests. Please wait a few minutes and try again.',
        statusCode: HTTP_STATUS.TOO_MANY_REQUESTS,
      });
    },
  });

  // Apply Auth limiter to auth sensitive routes (both IP and Account-identifier protection)
  app.use(`${envConfig.apiPrefix}/auth/login`, authLimiter, authIdentifierLimiter);
  app.use(`${envConfig.apiPrefix}/auth/signup`, authLimiter, authIdentifierLimiter);
  app.use(`${envConfig.apiPrefix}/auth/forgot-password`, authLimiter, authIdentifierLimiter);
  app.use(`${envConfig.apiPrefix}/auth/verify-forgot-otp`, authLimiter, authIdentifierLimiter);
  app.use(`${envConfig.apiPrefix}/auth/reset-password`, authLimiter);
  app.use(`${envConfig.apiPrefix}/auth/change-password`, authLimiter);
  app.use(`${envConfig.apiPrefix}/auth/verify-signup-otp`, authLimiter, authIdentifierLimiter);
  app.use(`${envConfig.apiPrefix}/admin/auth/login`, authLimiter, authIdentifierLimiter);
  app.use(`${envConfig.apiPrefix}/admin/auth/change-password`, authLimiter);
  app.use(`${envConfig.apiPrefix}/admin/backups`, sensitiveAdminOpsLimiter);
  app.use(`${envConfig.apiPrefix}/admin/data-transfer`, sensitiveAdminOpsLimiter);

  // Apply General API limiter to all other API endpoints
  app.use(`${envConfig.apiPrefix}/`, generalApiLimiter);
};
