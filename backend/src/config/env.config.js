import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config();
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

export const envConfig = {
  env: process.env.NODE_ENV || 'development',
  port: parseInt(process.env.PORT || '5000', 10),
  apiPrefix: process.env.API_PREFIX || '/api/v1',
  mongo: {
    uri: process.env.MAIN_MONGODB_URI || process.env.MONGO_URI || 'mongodb://localhost:27017/mandhi_erp',
    mainUri: process.env.MAIN_MONGODB_URI || process.env.MONGO_URI || 'mongodb://localhost:27017/mandhi_erp',
    backupUri: process.env.BACKUP_MONGODB_URI || process.env.MAIN_MONGODB_URI || process.env.MONGO_URI || 'mongodb://localhost:27017/mandhi_erp_backups',
  },
  redis: {
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: parseInt(process.env.REDIS_PORT || '6379', 10),
    password: process.env.REDIS_PASSWORD || undefined,
  },
  jwt: {
    secret: process.env.JWT_SECRET || '',
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
    refreshSecret: process.env.JWT_REFRESH_SECRET || '',
    refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '7d',
  },
  cors: {
    allowedOrigins: (
      process.env.ALLOWED_ORIGINS ||
      'http://localhost:5173,http://localhost:5174,http://localhost:5175,http://localhost:3000,http://127.0.0.1:5173,http://127.0.0.1:5174,https://vedixaerp.com,https://www.vedixaerp.com,https://admin.vedixaerp.com,https://vedixaadmin.vercel.app'
    )
      .split(',')
      .map((origin) => origin.trim())
      .filter(Boolean),
  },
  cookie: {
    domain: process.env.COOKIE_DOMAIN || undefined,
  },
  rateLimit: {
    windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '900000', 10),
    maxAuth: parseInt(process.env.RATE_LIMIT_AUTH_MAX || '30', 10),
    max: parseInt(process.env.RATE_LIMIT_MAX_REQUESTS || '2000', 10),
    maxAnalytics: parseInt(process.env.RATE_LIMIT_ANALYTICS_MAX || '60', 10),
    maxAnalyticsVisitor: parseInt(process.env.RATE_LIMIT_ANALYTICS_VISITOR_MAX || '60', 10),
  },
  razorpay: {
    keyId: process.env.RAZORPAY_KEY_ID || '',
    keySecret: process.env.RAZORPAY_KEY_SECRET || '',
    webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET || '',
  },
  cloudinary: {
    cloudName: process.env.CLOUDINARY_CLOUD_NAME || '',
    apiKey: process.env.CLOUDINARY_API_KEY || '',
    apiSecret: process.env.CLOUDINARY_API_SECRET || '',
  },
  brevo: {
    apiKey: process.env.BREVO_API_KEY || '',
    senderEmail: process.env.EMAIL_FROM || process.env.BREVO_SENDER_EMAIL || 'info@vedixaerp.com',
    senderName: process.env.EMAIL_FROM_NAME || process.env.BREVO_SENDER_NAME || 'VEDIXA ERP',
    templateId: parseInt(process.env.BREVO_TEMPLATE_ID || '2', 10),
  },
  admin: {
    username: process.env.ADMIN_USERNAME || '',
    passwordHash: process.env.ADMIN_PASSWORD_HASH || '',
    jwtSecret: process.env.ADMIN_JWT_SECRET || '',
  },
  vapid: {
    publicKey: process.env.VAPID_PUBLIC_KEY || '',
    privateKey: process.env.VAPID_PRIVATE_KEY || '',
    subject: process.env.VAPID_SUBJECT || 'mailto:info@vedixaerp.com',
  },
};

/**
 * Centralized Security Environment Validation
 * Validates all required secrets and authentication parameters at startup before accepting requests.
 * Fails closed with an explicit error identifying the missing variable without exposing secret values.
 */
export const validateEnv = () => {
  const requiredSecurityEnv = [
    { key: 'JWT_SECRET', desc: 'Merchant/User access token signing secret' },
    { key: 'JWT_REFRESH_SECRET', desc: 'Merchant/User refresh token signing secret' },
    { key: 'ADMIN_JWT_SECRET', desc: 'Admin Panel access token signing secret' },
    { key: 'ADMIN_PASSWORD_HASH', desc: 'Super Admin bcrypt credential verifier' },
  ];

  const missing = [];
  for (const item of requiredSecurityEnv) {
    const val = process.env[item.key];
    if (!val || typeof val !== 'string' || !val.trim()) {
      missing.push(`${item.key} (${item.desc})`);
    }
  }

  if (missing.length > 0) {
    const errorMsg = `[SECURITY FATAL] Required environment security secret(s) missing or empty:\n  - ${missing.join('\n  - ')}\nServer initialization halted. Configure these variables in .env before running.`;
    throw new Error(errorMsg);
  }

  // Production-only Security Checks
  if (process.env.NODE_ENV === 'production' || process.env.APP_ENV === 'production') {
    const prodMissing = [];
    const value = (key) => String(process.env[key] || '').trim();
    // The app connects with MAIN_MONGODB_URI or, failing that, MONGO_URI (see envConfig.mongo), so either one is enough.
    if (!value('MAIN_MONGODB_URI') && !value('MONGO_URI')) {
      prodMissing.push('MAIN_MONGODB_URI (production database connection; MONGO_URI is also accepted)');
    }
    for (const [key, desc] of [
      ['CSRF_SECRET', 'signing secret for CSRF tokens'],
      ['APP_BASE_URL', 'public website address used in e-mail links'],
      ['ALLOWED_ORIGINS', 'website addresses allowed to call the API'],
      ['ADMIN_USERNAME', 'super admin login name'],
    ]) {
      if (!value(key)) prodMissing.push(`${key} (${desc})`);
    }
    for (const key of ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'ADMIN_JWT_SECRET', 'CSRF_SECRET']) {
      if (value(key) && value(key).length < 32) prodMissing.push(`${key} (must be at least 32 characters)`);
    }
    const secrets = ['JWT_SECRET', 'JWT_REFRESH_SECRET', 'ADMIN_JWT_SECRET', 'CSRF_SECRET'].map(value).filter(Boolean);
    if (new Set(secrets).size !== secrets.length) prodMissing.push('JWT_SECRET, JWT_REFRESH_SECRET, ADMIN_JWT_SECRET and CSRF_SECRET must all be different');
    const origins = value('ALLOWED_ORIGINS').split(',').map((o) => o.trim()).filter(Boolean);
    if (origins.some((o) => o === '*' || !o.startsWith('https://'))) prodMissing.push('ALLOWED_ORIGINS (only exact https:// addresses, no *)');
    if (value('APP_BASE_URL') && !value('APP_BASE_URL').startsWith('https://')) prodMissing.push('APP_BASE_URL (must start with https://)');
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;

    if (!webhookSecret || typeof webhookSecret !== 'string' || !webhookSecret.trim()) {
      prodMissing.push('RAZORPAY_WEBHOOK_SECRET (Dedicated Razorpay Webhook signature verification secret is required in production)');
    } else if (
      webhookSecret.toLowerCase().includes('dev_') ||
      webhookSecret.toLowerCase().includes('placeholder') ||
      webhookSecret.toLowerCase().includes('your_') ||
      webhookSecret.length < 16
    ) {
      prodMissing.push('RAZORPAY_WEBHOOK_SECRET (Production cannot use development placeholder secret; minimum 16 characters required)');
    }

    if (prodMissing.length > 0) {
      const prodErrorMsg = `[SECURITY FATAL] Production configuration requirement(s) violated:\n  - ${prodMissing.join('\n  - ')}\nProduction startup halted.`;
      throw new Error(prodErrorMsg);
    }
  }
};
