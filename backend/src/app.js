import express from 'express';
import cors from 'cors';
import pinoHttp from 'pino-http';
import { envConfig } from './config/env.config.js';
import { logger } from './config/logger.config.js';
import { configureSecurityMiddlewares } from './middlewares/security.middleware.js';
import { globalErrorHandler, notFoundHandler } from './middlewares/error.middleware.js';
import { requestIdMiddleware } from './middlewares/requestId.middleware.js';
import { sendSuccess } from './common/apiResponse.js';
import mongoose from 'mongoose';
import { getRedisClient } from './config/redis.config.js';

import authRoutes from './modules/auth/auth.routes.js';
import masterRoutes from './modules/masters/master.routes.js';
import supplierRoutes from './modules/suppliers/supplier.routes.js';
import productRoutes from './modules/products/product.routes.js';
import purchaseRoutes from './modules/purchases/purchase.routes.js';
import salesInvoiceRoutes from './modules/sales/routes/salesInvoice.routes.js';
import customerRoutes from './modules/customers/routes/customer.routes.js';
import settingsRoutes from './modules/settings/settings.routes.js';
import dashboardRoutes from './modules/dashboard/dashboard.routes.js';
import reportsRoutes from './modules/reports/reports.routes.js';

import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();

// Trust reverse proxy headers (Render, Vercel, Cloudflare) for rate limiting & IP tracking
app.set('trust proxy', 1);

// Correlation id for every request (used in error logs and error responses)
app.use(requestIdMiddleware);

// Serve uploaded assets statically with cross-origin access enabled
app.use(
  '/uploads',
  cors(),
  express.static(path.join(__dirname, '../uploads'), {
    dotfiles: 'ignore',
    index: false,
    maxAge: '1d',
    etag: true,
    lastModified: true,
    setHeaders: (res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    },
  })
);

// Pino HTTP logger (disabled by default in normal mode to keep console silent)
if (process.env.DEBUG_LOGS === 'true') {
  app.use(
    pinoHttp({
      logger,
      autoLogging: true,
    })
  );
}

import cookieParser from 'cookie-parser';

// Body Parsers & Cookie Parser
app.use(
  express.json({
    limit: '10mb',
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(express.urlencoded({ extended: true, limit: '10mb' }));
app.use(cookieParser());

// Security Middlewares (CORS, Helmet, Rate Limiter, Compression, Mongo Sanitize)
configureSecurityMiddlewares(app);

// CSRF Protection for Cookie-Authenticated Requests (Exempts Bearer Mobile/Admin and Safe Methods)
import { csrfProtection } from './middlewares/csrf.middleware.js';
app.use(csrfProtection);

// Root & Health Check Endpoints for Render / Vercel Status Monitoring
app.get('/', (_req, res) => {
  res.status(200).json({
    success: true,
    message: 'VEDIXA API is running',
  });
});

app.get('/health', (_req, res) => {
  res.status(200).json({
    success: true,
    message: 'API healthy',
  });
});

// Readiness: can this server do real work right now? /health only says the
// process is running. Point the hosting health check here.
app.get('/health/ready', async (_req, res) => {
  let database = false;
  if (mongoose.connection.readyState === 1) {
    try {
      await mongoose.connection.db.admin().ping();
      database = true;
    } catch {
      database = false;
    }
  }
  const redis = getRedisClient()?.status === 'ready';
  // Without Redis the server still works: rate limits are counted per server and logouts are
  // checked in MongoDB. It reports "degraded" so monitoring can alert, but stays in rotation.
  const ready = database;
  res.set('Cache-Control', 'no-store');
  res.status(ready ? 200 : 503).json({
    success: ready,
    status: !database ? 'down' : (redis ? 'ok' : 'degraded'),
    database: database ? 'up' : 'down',
    redis: redis ? 'up' : 'down',
  });
});

app.get('/ping', (_req, res) => res.status(200).send('pong'));

app.get(`${envConfig.apiPrefix}/health`, (_req, res) => {
  return sendSuccess(res, 'MANDHI ERP API System is Healthy', {
    status: 'UP',
    timestamp: new Date().toISOString(),
    env: envConfig.env,
  });
});

// Auth Routes
app.use(`${envConfig.apiPrefix}/auth`, authRoutes);

// Master Data Routes
app.use(`${envConfig.apiPrefix}/masters`, masterRoutes);

// Supplier Routes
app.use(`${envConfig.apiPrefix}/suppliers`, supplierRoutes);

// Product Routes
app.use(`${envConfig.apiPrefix}/products`, productRoutes);

// Purchase Routes
app.use(`${envConfig.apiPrefix}/purchases`, purchaseRoutes);

// Sales Invoice Routes
app.use(`${envConfig.apiPrefix}/invoices`, salesInvoiceRoutes);

// Customer Routes
app.use(`${envConfig.apiPrefix}/customers`, customerRoutes);

// Settings Routes
app.use(`${envConfig.apiPrefix}/settings`, settingsRoutes);

// Dashboard Routes
app.use(`${envConfig.apiPrefix}/dashboard`, dashboardRoutes);

// Reports Routes
app.use(`${envConfig.apiPrefix}/reports`, reportsRoutes);

import supportRoutes from './modules/support/support.routes.js';
import subscriptionRoutes from './modules/subscription/subscription.routes.js';
import adminRoutes from './modules/admin/admin.routes.js';
import notificationRoutes from './modules/notifications/notification.routes.js';
import promotionRoutes from './modules/promotions/promotion.routes.js';
import { trackWebsiteVisitor, recordVisitorHit, validateAnalyticsPayload } from './modules/admin/middlewares/visitorTracking.middleware.js';
import { analyticsIpLimiter, analyticsVisitorLimiter } from './middlewares/security.middleware.js';
import { getClientIp } from './utils/ip.utils.js';

// Public Visitor Ping Endpoint for live tracking (protected with dedicated IP and VisitorId rate limiters)
app.post(
  `${envConfig.apiPrefix}/analytics/ping`,
  analyticsIpLimiter,
  validateAnalyticsPayload,
  analyticsVisitorLimiter,
  async (req, res) => {
    try {
      const ip = getClientIp(req);
      const { path: pagePath, visitorId } = req.body || {};
      const userAgent = req.headers['user-agent'] || '';
      await recordVisitorHit({ ip, path: pagePath || '/', userAgent, visitorId });
      return sendSuccess(res, 'Visitor activity recorded');
    } catch (_e) {
      return sendSuccess(res, 'Visitor activity recorded');
    }
  }
);

// Visitor Analytics Tracking Middleware for Public Routes
app.use(trackWebsiteVisitor);

// Support & Ticket Routes
app.use(`${envConfig.apiPrefix}/support`, supportRoutes);

// SaaS Subscription Routes
app.use(`${envConfig.apiPrefix}/subscriptions`, subscriptionRoutes);

// Admin Control Panel Routes
app.use(`${envConfig.apiPrefix}/admin`, adminRoutes);

// Web Push & Notifications Routes
app.use(`${envConfig.apiPrefix}/notifications`, notificationRoutes);
// Advertisements for the signed-in shop (Dashboard popup, Promotions section)
app.use(`${envConfig.apiPrefix}/promotions`, promotionRoutes);

// 404 Not Found Handler
app.use(notFoundHandler);

// Global Error Handler
app.use(globalErrorHandler);

export default app;
