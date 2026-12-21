import { removeEdgeBackground, CUTOUT_REASONS } from './edgeBackgroundRemoval.js';

// Product images are shown at most a few hundred pixels wide, and the server accepts up to 3 MB per file.
const SIZE_STEPS = [1000, 700];
const MAX_CUTOUT_BYTES = Math.floor(2.8 * 1024 * 1024);
const SUPPORTED_TYPES = ['image/png', 'image/jpeg', 'image/jpg', 'image/webp'];

const EXTRA_REASONS = Object.freeze({
  'unsupported-format': 'this file type cannot be processed',
  'not-supported-by-browser': 'this browser cannot process images',
  'could-not-read-image': 'the image could not be read',
  'cutout-too-large': 'the processed image would be too large',
  'processing-failed': 'processing failed',
});

/** Plain-language reason why the original image was kept. */
export const describeKeptReason = (reason) => CUTOUT_REASONS[reason] || EXTRA_REASONS[reason] || 'it could not be processed';

const keep = (reason) => ({ status: 'kept-original', reason, message: describeKeptReason(reason) });

const canvasToPng = (canvas) => new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));

/**
 * Makes a transparent PNG cutout of a product photo on a plain white background, once, at upload time.
 * Never changes the original file. Any image that is not suitable, or any failure, returns
 * { status: 'kept-original', reason, message } so the caller simply uploads the original.
 *
 * @param {File} file
 * @returns {Promise<{ status: 'cutout', file: File, width: number, height: number, removedShare: number }
 *                  | { status: 'kept-original', reason: string, message: string }>}
 */
export async function createProductCutout(file) {
  if (!file || !SUPPORTED_TYPES.includes(file.type)) return keep('unsupported-format');
  if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return keep('not-supported-by-browser');

  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return keep('could-not-read-image');
  }

  try {
    for (const maxSide of SIZE_STEPS) {
      const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));

      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, width, height);
      const pixels = ctx.getImageData(0, 0, width, height);

      const result = removeEdgeBackground(pixels.data, width, height);
      if (!result.ok) return keep(result.reason);

      pixels.data.set(result.data);
      ctx.putImageData(pixels, 0, 0);
      const { x, y, width: w, height: h } = result.bbox;
      const trimmed = document.createElement('canvas');
      trimmed.width = w;
      trimmed.height = h;
      trimmed.getContext('2d').drawImage(canvas, x, y, w, h, 0, 0, w, h);

      const blob = await canvasToPng(trimmed);
      if (blob && blob.size <= MAX_CUTOUT_BYTES) {
        const baseName = (file.name || 'product').replace(/\.[^.]+$/, '');
        return {
          status: 'cutout',
          file: new File([blob], `${baseName}-cutout.png`, { type: 'image/png' }),
          width: w,
          height: h,
          removedShare: result.removedShare,
        };
      }
    }
    return keep('cutout-too-large');
  } catch {
    return keep('processing-failed');
  } finally {
    bitmap.close?.();
  }
}

