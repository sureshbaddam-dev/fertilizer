import mongoose from 'mongoose';
import { logger } from '../config/logger.config.js';

const TRANSACTION_UNSUPPORTED_TEXT = ['replica set member', 'Transaction numbers are only allowed', 'Transactions are not supported'];

/**
 * Checks whether an error indicates a standalone MongoDB deployment without transaction support.
 * MongoDB driver 7 reports the server's refusal (code 20, "Transaction numbers are only allowed on a
 * replica set member or mongos") under a different message ("This MongoDB deployment does not support
 * retryable writes...") and keeps the server's error as originalError, so the chain is checked too.
 * Only the server's own wording counts: other code-20 errors are not treated as "standalone".
 */
export const isTransactionUnsupportedError = (err) => {
  const seen = new Set();
  for (let e = err; e && typeof e === 'object' && !seen.has(e); e = e.originalError || e.errorResponse?.originalError) {
    seen.add(e);
    const msg = String(e.message || e.errmsg || '');
    if (TRANSACTION_UNSUPPORTED_TEXT.some((text) => msg.includes(text))) return true;
  }
  return false;
};

/**
 * Checks whether a transaction lost against a simultaneous one. Nothing was saved and it may simply run again.
 */
export const isTransactionConflictError = (err) =>
  Boolean(err?.hasErrorLabel?.('TransientTransactionError')) || [112, 251].includes(err?.code);

/**
 * Runs fn(session) in a transaction. If a simultaneous transaction wins, MongoDB undoes this one and
 * it is run again from the start (fn must therefore read everything it needs inside fn).
 * On a standalone development database without transactions, fn(null) runs once.
 */
export const withRetriedTransaction = async (fn) => {
  for (let attempt = 1; ; attempt += 1) {
    const session = await mongoose.startSession();
    try {
      return await session.withTransaction(() => fn(session));
    } catch (err) {
      if (isTransactionUnsupportedError(err)) {
        logger.warn('Standalone MongoDB detected: running without a transaction');
        return await fn(null);
      }
      // Two first-ever documents of a number series created at once: the next attempt finds the series
      if (err?.code === 11000 && err.keyPattern?.prefix && attempt < 3) continue;
      throw err;
    } finally {
      await session.endSession();
    }
  }
};

/**
 * Executes a callback inside a MongoDB transaction when supported, falling back safely
 * to non-transactional execution on standalone MongoDB instances.
 */
export const withOptionalTransaction = async (fn) => {
  let session = null;
  try {
    session = await mongoose.startSession();
    session.startTransaction();
  } catch (sessionErr) {
    logger.warn(`MongoDB transactions not available: ${sessionErr.message}`);
    session = null;
  }

  if (!session) {
    return await fn(null);
  }

  try {
    const result = await fn(session);
    await session.commitTransaction();
    return result;
  } catch (txnErr) {
    try {
      await session.abortTransaction();
    } catch (abortErr) {
      logger.debug(`Session abort failed: ${abortErr.message}`);
    }
    if (isTransactionUnsupportedError(txnErr)) {
      logger.warn('Standalone MongoDB detected during transaction: retrying without session');
      return await fn(null);
    }
    throw txnErr;
  } finally {
    try {
      session.endSession();
    } catch (endErr) {
      logger.debug(`Session end failed: ${endErr.message}`);
    }
  }
};

