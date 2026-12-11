import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import { envConfig } from '../config/env.config.js';

export const generateAccessToken = (userId, role) => {
  const secret = process.env.JWT_SECRET || envConfig.jwt.secret;
  if (!secret || !secret.trim()) {
    throw new Error('[JWT SECURITY ERROR] JWT_SECRET is missing or empty. Cannot sign access token.');
  }
  // A unique id per token: two logins in the same second must not share a
  // token, or logging out one device would log out the other.
  return jwt.sign({ id: userId, role }, secret, {
    expiresIn: envConfig.jwt.expiresIn || '7d',
    jwtid: crypto.randomUUID(),
  });
};

export const generateRefreshToken = (userId) => {
  const refreshSecret = process.env.JWT_REFRESH_SECRET || envConfig.jwt.refreshSecret;
  if (!refreshSecret || !refreshSecret.trim()) {
    throw new Error('[JWT SECURITY ERROR] JWT_REFRESH_SECRET is missing or empty. Cannot sign refresh token.');
  }
  return jwt.sign({ id: userId }, refreshSecret, {
    expiresIn: envConfig.jwt.refreshExpiresIn || '7d',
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
