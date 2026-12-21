// User preferences saved with the shop settings (theme, language, idle screen).
// The server copy is the source of truth; a per-user copy in localStorage only avoids a flash of
// the default theme/language while the settings load after a refresh.

export const THEME_OPTIONS = [
  { value: 'light', labelKey: 'prefs.theme.agriGreen' },
  { value: 'emerald-modern', labelKey: 'prefs.theme.emeraldModern' },
];
export const LANGUAGE_OPTIONS = [
  { value: 'en', label: 'English' },
  { value: 'te', label: 'తెలుగు (Telugu)' },
];
// Idle screen: seconds without activity before the Customer Selection screen shows: 30, 40, 50 seconds,
// then 1 to 10 minutes. The only place these values are defined on the website (the server checks the same list).
export const IDLE_SCREEN_SECONDS_OPTIONS = [30, 40, 50, 60, 120, 180, 240, 300, 360, 420, 480, 540, 600];
export const IDLE_SCREEN_DEFAULT_SECONDS = 30;

/** How to show an idle duration: under a minute in seconds, otherwise in whole minutes. */
export function idleDurationUnit(seconds) {
  const s = Number(seconds) || 0;
  if (s < 60) return { unit: 'seconds', n: s };
  const n = Math.round(s / 60);
  return { unit: n === 1 ? 'minute' : 'minutes', n };
}

export const DEFAULT_PREFERENCES = Object.freeze({
  theme: 'light',
  language: 'en',
  idleScreenEnabled: true,
  idleScreenTimeoutSeconds: IDLE_SCREEN_DEFAULT_SECONDS,
});

const pick = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);

/** Reads the preference fields from a settings object, falling back to the defaults for anything missing or invalid. */
export function normalizePreferences(settings) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const seconds = Number(s.idleScreenTimeoutSeconds);
  return {
    theme: pick(s.theme, THEME_OPTIONS.map((o) => o.value), DEFAULT_PREFERENCES.theme),
    language: pick(s.language, LANGUAGE_OPTIONS.map((o) => o.value), DEFAULT_PREFERENCES.language),
    // On unless the shop turned it off
    idleScreenEnabled: s.idleScreenEnabled !== false,
    idleScreenTimeoutSeconds: IDLE_SCREEN_SECONDS_OPTIONS.includes(seconds) ? seconds : IDLE_SCREEN_DEFAULT_SECONDS,
  };
}

const cacheKey = (userId) => `vedixa_prefs_${userId}`;

export function readCachedPreferences(userId, storage = globalThis.localStorage) {
  if (!userId || !storage) return null;
  try {
    const raw = storage.getItem(cacheKey(userId));
    return raw ? normalizePreferences(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

export function writeCachedPreferences(userId, prefs, storage = globalThis.localStorage) {
  if (!userId || !storage) return;
  try {
    storage.setItem(cacheKey(userId), JSON.stringify(normalizePreferences(prefs)));
  } catch {
    /* storage full or blocked: the server copy still applies */
  }
}

/** Puts the theme and language on <html>, where the theme CSS and screen readers pick them up. */
export function applyPreferencesToDocument(prefs, doc = globalThis.document) {
  if (!doc?.documentElement) return;
  const { theme, language } = normalizePreferences(prefs);
  if (theme === DEFAULT_PREFERENCES.theme) doc.documentElement.removeAttribute('data-theme');
  else doc.documentElement.setAttribute('data-theme', theme);
  doc.documentElement.setAttribute('lang', language);
}
