/**
 * Isolated test environment.
 *  - Uses only a local throwaway MongoDB (TEST_MONGODB_HOST, default 127.0.0.1:27999)
 *  - Replaces every credential with a dummy value before any application code loads .env
 *  - Blocks all outbound network calls, so no real payment, e-mail or upload can happen
 *
 * Start a database first (transactions need a replica set):
 *   mongod --port 27999 --bind_ip 127.0.0.1 --replSet rstest --dbpath <empty temp folder>
 *   mongosh --port 27999 --eval "rs.initiate()"
 */
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';

const host = process.env.TEST_MONGODB_HOST || '127.0.0.1:27999';
if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) {
  throw new Error('Tests may only run against a MongoDB on this computer.');
}

const dbName = `vedixa_test_${process.env.TEST_DB_SUFFIX || process.pid}`;
process.env.TEST_DB_SUFFIX = dbName.replace('vedixa_test_', '');
const uri = (name) => `mongodb://${host}/${name}?directConnection=true`;

Object.assign(process.env, {
  NODE_ENV: 'test',
  APP_ENV: 'test',
  MAIN_MONGODB_URI: uri(dbName),
  BACKUP_MONGODB_URI: uri(`${dbName}_backup`),
  MONGO_URI: uri(dbName),
  REDIS_HOST: '127.0.0.1',
  REDIS_PORT: '6399',
  REDIS_PASSWORD: 'test',
  REDIS_URL: '',
  JWT_SECRET: 'test-only-jwt-secret-000000000000000000',
  JWT_REFRESH_SECRET: 'test-only-refresh-secret-00000000000000',
  JWT_EXPIRES_IN: '1d',
  JWT_REFRESH_EXPIRES_IN: '7d',
  ADMIN_JWT_SECRET: 'test-only-admin-secret-0000000000000000',
  ADMIN_USERNAME: 'admin.test',
  ADMIN_PASSWORD_HASH: '$2b$10$abcdefghijklmnopqrstuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuu',
  ADMIN_PHONE_NUMBER: '+910000000000',
  RAZORPAY_KEY_ID: 'test-key',
  RAZORPAY_KEY_SECRET: 'test-key-secret',
  RAZORPAY_WEBHOOK_SECRET: 'test-webhook-secret-0000',
  GOOGLE_CLIENT_ID: 'test',
  GOOGLE_CLIENT_SECRET: 'test',
  GOOGLE_REDIRECT_URI: 'http://localhost',
  CLOUDINARY_CLOUD_NAME: 'test',
  CLOUDINARY_API_KEY: 'test',
  CLOUDINARY_API_SECRET: 'test',
  BREVO_API_KEY: 'test',
  BREVO_TEMPLATE_ID: '1',
  EMAIL_FROM: 'test@example.test',
  EMAIL_FROM_NAME: 'Test',
  APP_BASE_URL: 'http://localhost',
  VAPID_PUBLIC_KEY: 'test',
  VAPID_PRIVATE_KEY: 'test',
  VAPID_SUBJECT: 'mailto:test@example.test',
  ALLOWED_ORIGINS: 'https://shop.example.test',
  API_PREFIX: '/api/v1',
  PORT: '5999',
  RATE_LIMIT_WINDOW_MS: '60000',
  RATE_LIMIT_MAX_REQUESTS: '100000',
});

const isLocal = (hostname) => hostname === '127.0.0.1' || hostname === 'localhost';
const realFetch = globalThis.fetch;
globalThis.fetch = (url, ...rest) =>
  isLocal(new URL(String(url?.url || url)).hostname)
    ? realFetch(url, ...rest)
    : Promise.reject(new Error('Outbound network is blocked in tests'));
const blocked = () => {
  throw new Error('Outbound network is blocked in tests');
};
https.request = blocked;
https.get = blocked;
const realHttpRequest = http.request;
http.request = (target, ...rest) => {
  const hostname = typeof target === 'string' || target instanceof URL
    ? new URL(String(target)).hostname
    : target?.hostname || target?.host || 'localhost';
  return isLocal(hostname) ? realHttpRequest(target, ...rest) : blocked();
};
syncBuiltinESMExports();

const { default: mongoose } = await import('mongoose');

/** reset: false joins the database of the parent test process (used to imitate a second server). */
export const connectTestDb = async ({ reset = true } = {}) => {
  await mongoose.connect(process.env.MAIN_MONGODB_URI, { autoIndex: true, serverSelectionTimeoutMS: 5000 });
  if (!mongoose.connection.name.startsWith('vedixa_test_')) {
    throw new Error('Refusing to run tests outside a vedixa_test_ database.');
  }
  if (!reset) return;
  await mongoose.connection.dropDatabase();
  for (const model of Object.values(mongoose.models)) {
    await model.createCollection().catch(() => {});
    await model.syncIndexes();
  }
};

export const closeTestDb = async () => {
  if (mongoose.connection.name?.startsWith('vedixa_test_')) {
    await mongoose.connection.dropDatabase();
  }
  await mongoose.disconnect();
  const { disconnectRedis } = await import('../../src/config/redis.config.js');
  await disconnectRedis();
};

export { mongoose };
