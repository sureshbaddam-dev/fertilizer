// Rules of the advertisement popup that run in the browser. Pure functions, tested in Node.

/** The popup cannot be closed in any way for this long after it opens. */
export const POPUP_CLOSE_DELAY_MS = 5000;

const VISIT_KEY = 'vedixa_visit_id';

const randomId = () => {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  globalThis.crypto?.getRandomValues?.(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('') || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
};

/**
 * This website visit's ID. A visit is one browser tab session: a page refresh keeps the ID, a new tab or a new
 * session gets a new one. Without storage (private mode limits), each page load is its own visit; the server's
 * 30-minute gap still applies.
 */
export const getVisitId = (storage = globalThis.sessionStorage) => {
  try {
    const existing = storage?.getItem(VISIT_KEY);
    if (existing && /^[A-Za-z0-9_-]{8,64}$/.test(existing)) return existing;
    const id = randomId();
    storage?.setItem(VISIT_KEY, id);
    return id;
  } catch {
    return randomId();
  }
};

/**
 * Whether the popup may be closed yet, from the moment it opened (a monotonic clock reading taken once when it
 * opened, so re-rendering never restarts the wait).
 */
export const closeGate = (openedAt, now, delay = POPUP_CLOSE_DELAY_MS) => {
  const elapsed = Math.max(0, now - openedAt);
  const remaining = Math.max(0, delay - elapsed);
  return { canClose: remaining === 0, secondsLeft: Math.ceil(remaining / 1000) };
};

/** An advertiser link may be opened only if it is a full https address. */
export const safeAdvertiserLink = (url) => {
  try {
    const u = new URL(String(url || ''));
    return u.protocol === 'https:' ? u.href : '';
  } catch {
    return '';
  }
};
