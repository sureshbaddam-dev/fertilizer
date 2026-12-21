import crypto from 'crypto';
import { envConfig } from '../config/env.config.js';

// Production requires CSRF_SECRET (checked at startup). In development the JWT secret is used.
// There is no built-in value: a secret known from the source code would let anyone forge tokens.
const getCsrfSecret = () => {
  const secret = process.env.CSRF_SECRET || process.env.JWT_SECRET;
  if (!secret || !secret.trim()) {
    throw new Error('CSRF_SECRET (or JWT_SECRET) must be configured');
  }
  return secret;
};

/**
 * Generates a cryptographically strong, HMAC-signed CSRF token.
 * Token structure: <randomHex(32)>.<hmacSha256Signature(32)>
 */
export const generateSignedCsrfToken = () => {
  const secret = getCsrfSecret();
  const rawValue = crypto.randomBytes(32).toString('hex');
  const signature = crypto.createHmac('sha256', secret).update(rawValue).digest('hex');
  return `${rawValue}.${signature}`;
};

/**
 * Validates whether a given token is a genuine HMAC-signed CSRF token issued by this server.
 * Uses timingSafeEqual to prevent side-channel timing attacks.
 */
export const verifySignedCsrfToken = (token) => {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;

  const [rawValue, signature] = parts;
  if (!rawValue || !signature || rawValue.length !== 64 || signature.length !== 64) {
    return false;
  }

  const secret = getCsrfSecret();
  const expectedSignature = crypto.createHmac('sha256', secret).update(rawValue).digest('hex');

  const sigBuffer = Buffer.from(signature, 'hex');
  const expectedBuffer = Buffer.from(expectedSignature, 'hex');

  if (sigBuffer.length !== expectedBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(sigBuffer, expectedBuffer);
};

