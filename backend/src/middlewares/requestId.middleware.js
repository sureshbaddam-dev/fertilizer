import { randomUUID } from 'node:crypto';

// A short, safe id sent by a trusted proxy may be reused; anything else gets a fresh one.
const SAFE_ID = /^[A-Za-z0-9._-]{8,64}$/;

/**
 * Gives every request a correlation id: written in the server log for each error and returned to the
 * browser (X-Request-Id header and requestId in error responses), so support can find the log entry
 * without the user ever seeing technical details.
 */
export const requestIdMiddleware = (req, res, next) => {
  const incoming = req.headers['x-request-id'];
  req.id = typeof incoming === 'string' && SAFE_ID.test(incoming) ? incoming : randomUUID();
  res.setHeader('X-Request-Id', req.id);
  next();
};
