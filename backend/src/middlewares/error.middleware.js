import { HTTP_STATUS } from '../common/httpStatuses.js';
import { logger, redactSensitiveText } from '../config/logger.config.js';
import { AppError } from '../utils/appError.js';

export const GENERIC_PRODUCTION_ERROR_MESSAGE = 'An unexpected internal server error occurred. Please try again later.';

export const globalErrorHandler = (err, req, res, _next) => {
  let error = err;

  // 1. Handle Express Body-Parser SyntaxError (Malformed JSON)
  // Must check status === 400 and 'body' in err to avoid misclassifying code syntax errors
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    error = new AppError('Malformed JSON in request body', HTTP_STATUS.BAD_REQUEST);
    error.name = 'MalformedJsonError';
  }

  // 2. Handle JWT Authentication Errors
  else if (err.name === 'JsonWebTokenError') {
    error = new AppError('Invalid authentication token', HTTP_STATUS.UNAUTHORIZED);
    error.name = 'JsonWebTokenError';
  } else if (err.name === 'TokenExpiredError') {
    error = new AppError('Authentication token has expired', HTTP_STATUS.UNAUTHORIZED);
    error.name = 'TokenExpiredError';
  } else if (err.name === 'NotBeforeError') {
    error = new AppError('Authentication token is not active yet', HTTP_STATUS.UNAUTHORIZED);
    error.name = 'NotBeforeError';
  }

  // 3. Handle Mongoose Validation Error
  else if (err.name === 'ValidationError' && err.errors) {
    const fieldErrors = {};
    const fieldMessages = [];
    for (const [key, val] of Object.entries(err.errors)) {
      const msg = val?.message || 'Invalid value';
      fieldErrors[key] = msg;
      fieldMessages.push(msg);
    }
    const message = `Validation Failed: ${fieldMessages.join(', ')}`;
    error = new AppError(message, HTTP_STATUS.BAD_REQUEST, fieldErrors);
    error.name = 'MongooseValidationError';
  }

  // 4. Handle Mongoose CastError (invalid ObjectId or type format)
  // Strip raw err.value to prevent reflection of malicious input / XSS payloads
  else if (err.name === 'CastError') {
    const message = `Invalid format for field '${err.path}'`;
    error = new AppError(message, HTTP_STATUS.BAD_REQUEST);
    error.name = 'MongooseCastError';
  }

  // 5. Handle Mongo Duplicate Key Error (Code 11000)
  // Do not echo raw duplicate value or unredacted keyValue dictionary to prevent tenant enumeration
  else if (err.code === 11000) {
    const field = Object.keys(err.keyValue || {})[0] || 'field';
    const message = `A record with this ${field} already exists.`;
    error = new AppError(message, HTTP_STATUS.CONFLICT);
    error.name = 'MongoDuplicateKeyError';
  }

  // 6. Handle Unknown or Non-Operational Errors
  if (!(error instanceof AppError)) {
    const statusCode = error.statusCode || error.status || HTTP_STATUS.INTERNAL_SERVER_ERROR;
    const message = error.message || 'Internal Server Error';
    error = new AppError(message, statusCode, error.errors || null);
    error.name = err.name || 'UnhandledError';
    error.stack = err.stack || error.stack;
    // Mark as non-operational since it was an unexpected exception
    error.isOperational = false;
  }

  // 7. Structured, Redacted Server-Side Diagnostic Logging
  try {
    const is5xx = error.statusCode >= 500;
    const reqMethod = req?.method || 'UNKNOWN';
    const reqPath = (req?.originalUrl ? req.originalUrl.split('?')[0] : req?.path || '').substring(0, 150);
    const userId = req?.user?._id || req?.adminUser?._id || 'unauthenticated';
    const reqId = req?.id || req?.headers?.['x-request-id'] || '-';

    const safeLogMsg = redactSensitiveText(
      `[${reqMethod}] ${reqPath} - ${error.statusCode} ${error.name || 'Error'}: ${error.message} (User: ${userId}, ReqId: ${reqId})`
    );

    logger.error(safeLogMsg);
    if (is5xx && error.stack) {
      console.error(redactSensitiveText(error.stack));
    }
  } catch (_logErr) {
    // Logging failure must NEVER crash the error handler
  }

  // 8. Safe Client Response Construction
  // Unexpected and server-side failures never reach the browser in any environment: no database
  // messages, connection details or stack traces. The full error is in the server log above, found
  // by the request id that the response carries.
  const is5xxOrNonOperational = error.statusCode >= 500 || !error.isOperational;
  const clientMessage = is5xxOrNonOperational ? GENERIC_PRODUCTION_ERROR_MESSAGE : error.message;
  const clientErrors = is5xxOrNonOperational ? null : error.errors || null;

  const requestId = req?.id || null;
  return res.status(error.statusCode).json({
    success: false,
    message: clientMessage,
    errors: clientErrors,
    ...(requestId ? { requestId } : {}),
  });
};

export const notFoundHandler = (req, res, next) => {
  next(new AppError(`Route ${req.originalUrl} not found`, HTTP_STATUS.NOT_FOUND));
};
