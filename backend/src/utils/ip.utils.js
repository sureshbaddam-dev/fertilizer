/**
 * IP Extraction and Normalization Utilities
 *
 * Reliably derives the client IP from Express req.ip (which respects 'trust proxy' configuration).
 * Prevents direct reliance on spoofable client-supplied headers (e.g. X-Forwarded-For).
 * Normalizes IPv4-mapped IPv6 strings (::ffff:127.0.0.1 -> 127.0.0.1).
 */

export const getClientIp = (req) => {
  if (!req) return '127.0.0.1';
  let ip = req.ip || req.socket?.remoteAddress || '127.0.0.1';
  if (typeof ip === 'string') {
    ip = ip.trim();
    if (ip.startsWith('::ffff:')) {
      ip = ip.substring(7);
    }
    if (ip === '::1') {
      ip = '127.0.0.1';
    }
  }
  return ip || '127.0.0.1';
};

