/**
 * Extracts a clean, user-friendly error message from either unwrapped apiClient rejections
 * ({ success: false, message, statusCode }) or raw AxiosError objects while stripping stack traces.
 */
export const getSafeErrorMessage = (err, fallback = 'Something went wrong. Please try again.') => {
  const msg = err?.message || err?.response?.data?.message || err?.error;
  if (typeof msg === 'string' && msg.trim() && !msg.includes('\n    at ')) {
    return msg.trim();
  }
  return fallback;
};


export const BILL_SAVE_FAILED_MESSAGE = 'Unable to save the bill. Please try again or contact support.';

// Server and database wording that must never reach a shop user, even inside a 4xx message
const TECHNICAL_TEXT = /mongo|retryable|retrywrites|replica set|topology|transaction numbers|E11000|ECONN|ETIMEDOUT|stack|\bat \w+ \(/i;

/**
 * What to tell the user when a bill could not be saved.
 * A 4xx answer is the shop's own problem to fix (stock ran out, a required field, a closed period)
 * and its message is kept. Anything else (a 5xx, a dropped connection, an unknown error) gets one
 * plain sentence. The server's request ID is passed on so support can find the logged details.
 */
export const getBillSaveError = (err) => {
  const status = Number(err?.statusCode ?? err?.response?.status) || 0;
  const rawId = err?.requestId ?? err?.response?.data?.requestId;
  const requestId = typeof rawId === 'string' && /^[A-Za-z0-9._-]{8,64}$/.test(rawId) ? rawId : null;
  if (status >= 400 && status < 500) {
    const message = getSafeErrorMessage(err, BILL_SAVE_FAILED_MESSAGE);
    if (!TECHNICAL_TEXT.test(message)) return { message, requestId };
  }
  return { message: BILL_SAVE_FAILED_MESSAGE, requestId };
};

/**
 * True when the server answered that it refused the request, so nothing was saved. A dropped
 * connection, a timeout or a 5xx leaves that open (apiClient reports a missing answer as 500).
 */
export const isRejectedByServer = (err) => {
  const status = Number(err?.statusCode ?? err?.response?.status) || 0;
  return status >= 400 && status < 500 && status !== 408;
};

/** Toast arguments for a failed bill save: the message, and the reference ID when there is one. */
export const billSaveErrorToast = (err) => {
  const { message, requestId } = getBillSaveError(err);
  return [message, requestId ? { description: `Reference: ${requestId}` } : undefined];
};
