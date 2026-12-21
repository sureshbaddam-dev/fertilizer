// Allowed values for the user preference settings. 'light' is the original Agriculture Green theme
// (kept as the stored value so existing shops need no migration).
export const THEMES = ['light', 'emerald-modern'];
export const LANGUAGES = ['en', 'te'];
// Idle screen: seconds without activity before the Customer Selection screen shows.
// 30, 40, 50 seconds, then 1 to 10 minutes.
export const IDLE_SCREEN_SECONDS = [30, 40, 50, 60, 120, 180, 240, 300, 360, 420, 480, 540, 600];
export const IDLE_SCREEN_DEFAULT_SECONDS = 30;
