import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { envConfig } from '../config/env.config.js';

// sid: the device session the token belongs to (see modules/auth/session.service.js). Without it the token
// has the pre-multi-device format, which is accepted only during the migration window.
export const generateAccessToken = (userId, role, sid = null) => {
  const secret = process.env.JWT_SECRET || envConfig.jwt.secret;
  if (!secret || !secret.trim()) {
    throw new Error('[JWT SECURITY ERROR] JWT_SECRET is missing or empty. Cannot sign access token.');
  }
  // A unique id per token: two logins in the same second must not share a
  // token, or logging out one device would log out the other.
  return jwt.sign({ id: userId, role, ...(sid ? { sid } : {}) }, secret, {
    expiresIn: envConfig.jwt.expiresIn || '7d',
    jwtid: crypto.randomUUID(),
  });
};

// With { sid, jti }: a refresh token for one device session, with its own id (each token is unique, so a
// token that was already exchanged can be recognised). Without: the pre-multi-device format.
export const generateRefreshToken = (userId, { sid = null, jti = null } = {}) => {
  const refreshSecret = process.env.JWT_REFRESH_SECRET || envConfig.jwt.refreshSecret;
  if (!refreshSecret || !refreshSecret.trim()) {
    throw new Error('[JWT SECURITY ERROR] JWT_REFRESH_SECRET is missing or empty. Cannot sign refresh token.');
  }
  return jwt.sign({ id: userId, ...(sid ? { sid } : {}) }, refreshSecret, {
    expiresIn: envConfig.jwt.refreshExpiresIn || '7d',
    ...(jti ? { jwtid: jti } : {}),
  });
};

export const verifyAccessToken = (token) => {
  const secret = process.env.JWT_SECRET || envConfig.jwt.secret;
  if (!secret || !secret.trim()) {
    throw new Error('[JWT SECURITY ERROR] JWT_SECRET is missing or empty. Cannot verify access token.');
  }
  return jwt.verify(token, secret);
};

export const verifyRefreshToken = (token) => {
  const refreshSecret = process.env.JWT_REFRESH_SECRET || envConfig.jwt.refreshSecret;
  if (!refreshSecret || !refreshSecret.trim()) {
    throw new Error('[JWT SECURITY ERROR] JWT_REFRESH_SECRET is missing or empty. Cannot verify refresh token.');
  }
  return jwt.verify(token, refreshSecret);
};
