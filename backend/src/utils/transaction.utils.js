import mongoose from 'mongoose';
import { logger } from '../config/logger.config.js';

/**
 * Checks whether an error indicates a standalone MongoDB deployment without transaction support.
 */
export const isTransactionUnsupportedError = (err) => {
  const msg = String(err?.message || '');
  return (
    msg.includes('replica set member') ||
    msg.includes('Transaction numbers are only allowed') ||
    msg.includes('Transactions are not supported')
  );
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

