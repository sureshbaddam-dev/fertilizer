// Rules of the advertisement popup that run in the browser. Pure functions, tested in Node.

/** The popup cannot be closed in any way for this long after the advertisement appears on screen. */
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

/**
 * If the poster still has not appeared this long after the popup opened (a very slow or broken connection), the
 * 5-second wait starts anyway so nobody is kept behind a popup that cannot be closed. Nothing is counted as seen
 * until the advertisement is actually on screen.
 */
export const MEDIA_WAIT_MS = 15000;

/**
 * What a key does while an advertisement is open. The page behind never receives any key (F2 New Bill, "/" search
 * and every other shortcut), the 5-second wait applies to Escape like to every other way of closing, and Tab moves
 * only between the popup's own buttons and links. The browser's own handling (Enter or Space pressing the focused
 * button, scrolling the popup) is left alone.
 *   TRAP_FOCUS: move focus within the popup.  CLOSE: close it.  BLOCK: swallow the key completely.
 *   PAGE_BLOCKED: the key does what it does inside the popup, but no page shortcut sees it.
 */
export const popupKeyAction = (key, canClose) => {
  if (key === 'Tab') return 'TRAP_FOCUS';
  if (key === 'Escape' || key === 'Esc') return canClose ? 'CLOSE' : 'BLOCK';
  return 'PAGE_BLOCKED';
};

/** Index of the element Tab (or Shift+Tab) moves to among `count` focusable elements, wrapping around. */
export const nextFocusIndex = (current, count, backwards = false) => {
  if (!count) return -1;
  if (current < 0 || current >= count) return backwards ? count - 1 : 0;
  return (current + (backwards ? count - 1 : 1)) % count;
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

// ---- Live delivery: the website asks again while it is open, so a campaign started (or a scheduled time
// reached) while the shop already has VEDIXA open arrives without signing in again or reloading.

/** Checks run about every 45 seconds (35 to 55, so many shops never ask at the same moment). */
export const POLL_BASE_MS = 45_000;
export const POLL_JITTER_MS = 10_000;
/** Never check twice within this time (for example the tab is hidden and shown again quickly). */
export const POLL_MIN_GAP_MS = 5_000;
/** While an advertisement is waiting for the shop to finish its work, how often to look again. */
export const HOLD_CHECK_MS = 1_000;

/** Milliseconds until the next check: 45 seconds, give or take 10. */
export const nextPollDelay = (random = Math.random) => {
  const r = Number(random());
  const unit = Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0.5;
  return Math.round(POLL_BASE_MS - POLL_JITTER_MS + unit * 2 * POLL_JITTER_MS);
};

/** Pages where a popup must never appear: paying for the subscription. */
export const BUSY_PATHS = ['/subscription'];
export const isBusyPath = (pathname = '') =>
  BUSY_PATHS.some((p) => pathname === p || String(pathname).startsWith(`${p}/`));

const DIALOG_SELECTOR = '[aria-modal="true"], [role="dialog"], [role="alertdialog"], .app-modal-backdrop';

/** True while some other dialog (not this popup) is open on the page. */
export const otherDialogOpen = (doc = globalThis.document) => {
  if (!doc?.querySelectorAll) return false;
  for (const el of doc.querySelectorAll(DIALOG_SELECTOR)) {
    if (el.closest?.('[data-promotion-popup]')) continue;
    if (el.isConnected === false) continue;
    return true;
  }
  return false;
};

/**
 * The moment (on the page's own clock, performance.now()) after which a scheduled advertisement must not be
 * shown, because its time window has closed. Once-per-shop advertisements have no window: Infinity.
 */
export const showDeadline = (ad, receivedAt) => {
  const left = Number(ad?.msLeftInWindow);
  return ad?.occurrenceKey && Number.isFinite(left) ? receivedAt + Math.max(0, left) : Infinity;
};

/** True while an advertisement popup (not the bell's details view) is open on the page. */
export const isPromotionPopupOpen = (doc = globalThis.document) => Boolean(doc?.querySelector?.('[data-promotion-popup]'));
