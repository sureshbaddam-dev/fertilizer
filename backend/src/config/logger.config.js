const isDebug = process.env.DEBUG_LOGS === 'true';

// Sensitive patterns to scrub from log messages
const SENSITIVE_PATTERNS = [
  /password["':\s=]+[^"'\s&,]+/gi,
  /token["':\s=]+[^"'\s&,]+/gi,
  /secret["':\s=]+[^"'\s&,]+/gi,
  /otp["':\s=]+[^"'\s&,]+/gi,
  /bearer\s+[a-zA-Z0-9_.-]+/gi,
  /mongodb(?:\+srv)?:\/\/[^\s]+/gi,
];

export const redactSensitiveText = (text) => {
  if (typeof text !== 'string') return text;
  let redacted = text;
  for (const pattern of SENSITIVE_PATTERNS) {
    redacted = redacted.replace(pattern, '[REDACTED]');
  }
  return redacted;
};

// Allowed startup messages for normal terminal output
function isAllowedInfo(msgStr) {
  if (!msgStr) return false;
  const str = String(msgStr).trim();
  if (str === 'MongoDB connected') return true;
  if (str.startsWith('Server running on port ')) return true;
  return false;
}

function formatError(arg1, arg2) {
  let raw = '';
  if (typeof arg1 === 'string') {
    raw = arg1;
  } else if (typeof arg2 === 'string') {
    raw = arg2;
  } else if (arg1?.message) {
    raw = arg1.message;
  } else if (arg2?.message) {
    raw = arg2.message;
  } else {
    raw = String(arg1 || arg2 || 'An error occurred');
  }

  // Ensure clean single line format: ERROR: <short message>
  const singleLine = raw.replace(/^ERROR:\s*/i, '').replace(/\r?\n|\r/g, ' ').replace(/\s+/g, ' ').trim();
  const safeLine = redactSensitiveText(singleLine);
  return `ERROR: ${safeLine}`;
}

export const logger = {
  info: (arg1, arg2) => {
    let msgStr = '';
    if (typeof arg1 === 'string') {
      msgStr = arg1;
    } else if (typeof arg2 === 'string') {
      msgStr = arg2;
    } else if (arg1?.msg) {
      msgStr = arg1.msg;
    }

    if (isAllowedInfo(msgStr) || isDebug) {
      if (msgStr) {
        console.log(redactSensitiveText(msgStr));
      }
    }
  },

  error: (arg1, arg2) => {
    const errorLine = formatError(arg1, arg2);
    console.error(errorLine);

    if (isDebug) {
      const stack = arg1?.stack || arg1?.err?.stack || arg1?.error?.stack || arg2?.stack;
      if (stack) {
        console.error(redactSensitiveText(stack));
      }
    }
  },

  warn: (arg1, arg2) => {
    if (isDebug) {
      const msgStr = typeof arg1 === 'string' ? arg1 : typeof arg2 === 'string' ? arg2 : arg1?.msg || arg1?.error || '';
      if (msgStr) {
        console.warn(`WARN: ${redactSensitiveText(typeof msgStr === 'object' ? JSON.stringify(msgStr) : msgStr)}`);
      }
    }
  },

  debug: (arg1, arg2) => {
    if (isDebug) {
      const msgStr = typeof arg1 === 'string' ? arg1 : typeof arg2 === 'string' ? arg2 : arg1?.msg || '';
      if (msgStr) {
        console.log(`DEBUG: ${redactSensitiveText(msgStr)}`);
      }
    }
  },
};

