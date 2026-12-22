// Advertisement posters: a right-sized, compressed copy instead of the original upload (a 2.4 MB PNG became
// 80-250 KB), loaded before the popup opens so it never opens half-empty or jumps in size.
import { getImageUrl } from './imageUtils.js';

/** Widths Cloudinary is asked for. Few, so the same few copies are reused by every shop. */
export const POSTER_WIDTHS = [480, 640, 800, 960, 1280];

/** The widest the popup ever shows the poster, in CSS pixels. */
export const POSTER_MAX_CSS_WIDTH = 448;

/** How long the Dashboard waits for the poster before opening the popup without it (it keeps loading inside). */
export const POSTER_PRELOAD_TIMEOUT_MS = 10000;

const CLOUDINARY_IMAGE = /^(https:\/\/res\.cloudinary\.com\/[^/]+\/image\/upload\/)(.+)$/;
// The first path part after /upload/ is a transformation when it looks like "w_480" or "c_limit,w_480"
const TRANSFORMATION = /^[a-z]{1,3}_[^/]*$/;

/** The smallest listed width that is still sharp at this display width (screens denser than 2x get the 2x copy). */
export const posterWidthFor = (cssWidth = POSTER_MAX_CSS_WIDTH, dpr = 1) => {
  const css = Math.min(POSTER_MAX_CSS_WIDTH, Math.max(1, Number(cssWidth) || POSTER_MAX_CSS_WIDTH));
  const needed = Math.ceil(css * Math.min(2, Math.max(1, Number(dpr) || 1)));
  return POSTER_WIDTHS.find((w) => w >= needed) || POSTER_WIDTHS[POSTER_WIDTHS.length - 1];
};

/**
 * The address to load a poster from. A Cloudinary image gets a resized copy in the best format the browser takes
 * (never enlarged: c_limit). Any other address (local uploads in development, a URL that already has a
 * transformation) is used as it is.
 */
export const posterUrl = (url, cssWidth = POSTER_MAX_CSS_WIDTH, dpr = 1) => {
  const full = getImageUrl(url);
  const m = CLOUDINARY_IMAGE.exec(full);
  if (!m) return full;
  const [firstPart] = m[2].split('/');
  if (TRANSFORMATION.test(firstPart)) return full;
  return `${m[1]}c_limit,w_${posterWidthFor(cssWidth, dpr)},f_auto,q_auto/${m[2]}`;
};

/** The poster address for this screen: the popup is at most 448px wide and 16px from each side of the screen. */
export const posterUrlForScreen = (url, win = globalThis.window) => {
  const css = Math.min(POSTER_MAX_CSS_WIDTH, Math.max(1, (win?.innerWidth || POSTER_MAX_CSS_WIDTH) - 32));
  return posterUrl(url, css, win?.devicePixelRatio || 1);
};

/**
 * Loads (and decodes) a poster before it is shown. Resolves, never rejects, with
 * { status: 'loaded' | 'failed' | 'timeout', src, width, height }. If the resized copy cannot be loaded the
 * original is tried once. On timeout the popup opens anyway and the image keeps loading inside it.
 */
export const preloadPoster = (url, { timeoutMs = POSTER_PRELOAD_TIMEOUT_MS, win = globalThis.window } = {}) => {
  const original = getImageUrl(url);
  const first = posterUrlForScreen(url, win);
  const ImageCtor = win?.Image;
  if (!original || !ImageCtor) return Promise.resolve({ status: 'failed', src: first || original, width: 0, height: 0 });
  return new Promise((resolve) => {
    let done = false;
    let src = first;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => finish({ status: 'timeout', src, width: 0, height: 0 }), timeoutMs);
    const load = () => {
      const img = new ImageCtor();
      img.decoding = 'async';
      img.onload = async () => {
        try { await img.decode?.(); } catch { /* shown as soon as it is painted anyway */ }
        finish({ status: 'loaded', src, width: img.naturalWidth || 0, height: img.naturalHeight || 0 });
      };
      img.onerror = () => {
        if (src !== original) {
          src = original;
          load();
        } else {
          finish({ status: 'failed', src, width: 0, height: 0 });
        }
      };
      img.src = src;
    };
    load();
  });
};
