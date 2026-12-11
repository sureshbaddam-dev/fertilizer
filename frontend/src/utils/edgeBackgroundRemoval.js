/**
 * Removes a plain white (or near-white) background from a product photo.
 *
 * Only background that is CONNECTED TO THE IMAGE EDGES is removed (a flood fill that starts at the
 * border), so white labels and white areas inside the packaging stay as they are. Images that are not
 * a clear "product on a plain white background" are refused, and the caller keeps the original.
 *
 * Pure function on RGBA pixels (no DOM), so it can be tested without a browser.
 *
 * @param {Uint8ClampedArray|Uint8Array} data RGBA pixels, row by row
 * @returns {{ ok: true, data: Uint8ClampedArray, bbox: {x,y,width,height}, removedShare: number, background: number[] }
 *         | { ok: false, reason: string, background?: number[] }}
 */
export const CUTOUT_DEFAULTS = Object.freeze({
  minBackgroundBrightness: 236, // the darkest colour channel of the background must be at least this (near white)
  tolerance: 16,                // a pixel is background when no channel differs from the background colour by more
  edgeBand: 2,                  // how many pixels into the product an edge blend can reach
  minBorderMatch: 0.97,         // share of the border that must be plain background (else: product touches the edge or uneven background)
  maxTransparentBorder: 0.05,   // more transparent border than this: already a cutout
  minRemovedShare: 0.04,        // less background than this: nothing worth removing
  minKeptShare: 0.02,           // less product than this: the product was not found
  padding: 0.03,                // margin kept around the product after trimming, as a share of the longer side
});

export const CUTOUT_REASONS = Object.freeze({
  'too-small': 'the image is too small',
  'already-transparent': 'it already has a transparent background',
  'background-not-white': 'the background is not plain white',
  'uneven-background': 'the background is uneven, or the product touches the edge of the photo',
  'no-background-to-remove': 'there is no white background to remove',
  'product-not-found': 'the product could not be separated from the background',
});

const channelMedian = (data, indices, channel) => {
  const counts = new Uint32Array(256);
  for (const p of indices) counts[data[p * 4 + channel]] += 1;
  const half = indices.length / 2;
  let seen = 0;
  for (let v = 0; v < 256; v += 1) {
    seen += counts[v];
    if (seen >= half) return v;
  }
  return 255;
};

export function removeEdgeBackground(data, width, height, options = {}) {
  const o = { ...CUTOUT_DEFAULTS, ...options };
  if (!data || width < 16 || height < 16 || data.length < width * height * 4) return { ok: false, reason: 'too-small' };
  const n = width * height;

  const border = [];
  for (let x = 0; x < width; x += 1) border.push(x, (height - 1) * width + x);
  for (let y = 1; y < height - 1; y += 1) border.push(y * width, y * width + width - 1);

  let transparent = 0;
  for (const p of border) if (data[p * 4 + 3] < 250) transparent += 1;
  if (transparent / border.length > o.maxTransparentBorder) return { ok: false, reason: 'already-transparent' };

  const bg = [channelMedian(data, border, 0), channelMedian(data, border, 1), channelMedian(data, border, 2)];
  if (Math.min(...bg) < o.minBackgroundBrightness) return { ok: false, reason: 'background-not-white', background: bg };

  const distance = (p) => {
    const i = p * 4;
    return Math.max(Math.abs(data[i] - bg[0]), Math.abs(data[i + 1] - bg[1]), Math.abs(data[i + 2] - bg[2]));
  };

  let matching = 0;
  for (const p of border) if (distance(p) <= o.tolerance) matching += 1;
  if (matching / border.length < o.minBorderMatch) return { ok: false, reason: 'uneven-background', background: bg };

  // Flood fill from the border: 1 = background reachable from the edge without crossing the product
  const mask = new Uint8Array(n);
  const queue = new Int32Array(n);
  let head = 0;
  let tail = 0;
  for (const p of border) {
    if (!mask[p] && distance(p) <= o.tolerance) { mask[p] = 1; queue[tail] = p; tail += 1; }
  }
  while (head < tail) {
    const p = queue[head]; head += 1;
    const x = p % width;
    const next = [x > 0 ? p - 1 : -1, x < width - 1 ? p + 1 : -1, p - width, p + width];
    for (const q of next) {
      if (q >= 0 && q < n && !mask[q] && distance(q) <= o.tolerance) { mask[q] = 1; queue[tail] = q; tail += 1; }
    }
  }

  const removedShare = tail / n;
  if (removedShare < o.minRemovedShare) return { ok: false, reason: 'no-background-to-remove', background: bg };
  if (1 - removedShare < o.minKeptShare) return { ok: false, reason: 'product-not-found', background: bg };

  const out = new Uint8ClampedArray(data);
  for (let p = 0; p < n; p += 1) if (mask[p]) out[p * 4 + 3] = 0;

  // Soft edge: product pixels next to the removed background are often a blend of product and background
  // (anti-aliasing). For each one, the solid product colour F is read a little further inside, and the pixel C
  // is unmixed: C = a*F + (1-a)*B. It gets transparency a and the background is taken out of its colour, so no
  // white halo is left. A pixel whose inner colour is itself close to white (white packaging) is never faded,
  // and the fade only spreads through pixels that were faded, so solid product stops it.
  const visited = new Uint8Array(n);
  const minContrast = (o.tolerance * 2) ** 2;
  let previous = mask;
  for (let band = 0; band < o.edgeBand; band += 1) {
    const faded = new Uint8Array(n);
    for (let p = 0; p < n; p += 1) {
      if (mask[p] || visited[p]) continue;
      const x = p % width;
      const y = (p - x) / width;
      let dx = 0; let dy = 0;
      if (x > 0 && previous[p - 1]) dx = -1;
      else if (x < width - 1 && previous[p + 1]) dx = 1;
      else if (y > 0 && previous[p - width]) dy = -1;
      else if (y < height - 1 && previous[p + width]) dy = 1;
      else continue;
      visited[p] = 1;

      // solid product colour: two pixels further inside, else one
      let fx = x - 2 * dx; let fy = y - 2 * dy;
      if (fx < 0 || fx >= width || fy < 0 || fy >= height || mask[fy * width + fx]) { fx = x - dx; fy = y - dy; }
      if (fx < 0 || fx >= width || fy < 0 || fy >= height || mask[fy * width + fx]) continue;
      const fi = (fy * width + fx) * 4;
      const i = p * 4;
      const fb = [data[fi] - bg[0], data[fi + 1] - bg[1], data[fi + 2] - bg[2]];
      const denom = fb[0] * fb[0] + fb[1] * fb[1] + fb[2] * fb[2];
      if (denom < minContrast) continue; // white or near-white product: keep solid
      const cb = [data[i] - bg[0], data[i + 1] - bg[1], data[i + 2] - bg[2]];
      const alpha = Math.min(1, Math.max(0, (cb[0] * fb[0] + cb[1] * fb[1] + cb[2] * fb[2]) / denom));
      if (alpha >= 0.97) continue;
      faded[p] = 1;
      if (alpha <= 0.03) { out[i + 3] = 0; continue; }
      for (let c = 0; c < 3; c += 1) out[i + c] = Math.round((data[i + c] - (1 - alpha) * bg[c]) / alpha);
      out[i + 3] = Math.round(alpha * data[i + 3]);
    }
    previous = faded;
  }

  // Trim the empty margin around the product (never into the product itself)
  let minX = width; let minY = height; let maxX = -1; let maxY = -1;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (out[(y * width + x) * 4 + 3] > 8) {
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return { ok: false, reason: 'product-not-found', background: bg };
  const pad = Math.round(Math.max(maxX - minX + 1, maxY - minY + 1) * o.padding);
  const x0 = Math.max(0, minX - pad);
  const y0 = Math.max(0, minY - pad);
  const bbox = { x: x0, y: y0, width: Math.min(width, maxX + pad + 1) - x0, height: Math.min(height, maxY + pad + 1) - y0 };

  return { ok: true, data: out, bbox, removedShare, background: bg };
}
