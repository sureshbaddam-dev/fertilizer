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

