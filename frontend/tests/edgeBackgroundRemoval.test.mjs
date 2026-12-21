// Run with: node --test tests/   (from the frontend folder; no extra packages)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { removeEdgeBackground } from '../src/utils/edgeBackgroundRemoval.js';

const W = 120;
const H = 120;
/** RGBA image: background(x, y) gives the background colour, then rectangles are painted on top. */
const image = (background, rects = [], alpha = 255) => {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const [r, g, b] = background(x, y);
      const i = (y * W + x) * 4;
      data.set([r, g, b, alpha], i);
    }
  }
  for (const { x0, y0, x1, y1, color } of rects) {
    for (let y = y0; y < y1; y += 1) for (let x = x0; x < x1; x += 1) data.set([...color, 255], (y * W + x) * 4);
  }
  return data;
};
const at = (data, x, y) => Array.from(data.slice((y * W + x) * 4, (y * W + x) * 4 + 4));
const WHITE = () => [255, 255, 255];
const GREEN = [21, 128, 61];
// A green bag with a white label inside it
const bag = [{ x0: 35, y0: 15, x1: 85, y1: 105, color: GREEN }, { x0: 45, y0: 40, x1: 75, y1: 70, color: [255, 255, 255] }];

test('white-background product photo: background removed, white label inside the bag kept', () => {
  const r = removeEdgeBackground(image(WHITE, bag), W, H);
  assert.equal(r.ok, true);
  assert.equal(at(r.data, 2, 2)[3], 0, 'corner is transparent');
  assert.equal(at(r.data, 20, 60)[3], 0, 'background beside the bag is transparent');
  assert.deepEqual(at(r.data, 60, 55), [255, 255, 255, 255], 'white label inside the packaging stays solid white');
  assert.deepEqual(at(r.data, 40, 90), [...GREEN, 255], 'packaging colour unchanged');
  assert.ok(r.removedShare > 0.6 && r.removedShare < 0.75);
  // trimmed to the bag plus a small margin, never into it
  assert.ok(r.bbox.x <= 35 && r.bbox.x >= 30 && r.bbox.x + r.bbox.width >= 85 && r.bbox.y <= 15 && r.bbox.y + r.bbox.height >= 105);
});

test('JPEG-like noise in the white background is still removed', () => {
  const noisy = (x, y) => { const v = 255 - ((x * 7 + y * 13) % 9); return [v, v, v - 1]; };
  const r = removeEdgeBackground(image(noisy, bag), W, H);
  assert.equal(r.ok, true);
  assert.equal(at(r.data, 5, 100)[3], 0);
  assert.equal(at(r.data, 60, 55)[3], 255, 'label kept');
});

test('anti-aliased edge pixels fade out with the white taken out of their colour (no halo)', () => {
  // a half-green, half-white edge pixel column next to the bag
  const half = GREEN.map((c) => Math.round((c + 255) / 2));
  const r = removeEdgeBackground(image(WHITE, [...bag, { x0: 34, y0: 15, x1: 35, y1: 105, color: half }]), W, H);
  const [red, green, blue, alpha] = at(r.data, 34, 60);
  assert.ok(alpha > 60 && alpha < 255, `partly transparent, got ${alpha}`);
  assert.ok(Math.abs(red - GREEN[0]) < 40 && Math.abs(green - GREEN[1]) < 40 && Math.abs(blue - GREEN[2]) < 40, `colour is the bag's green, got ${[red, green, blue]}`);
});

test('a white area just inside a dark outline is never faded', () => {
  const outlined = [{ x0: 30, y0: 20, x1: 90, y1: 100, color: [20, 20, 20] }, { x0: 31, y0: 21, x1: 89, y1: 99, color: [255, 255, 255] }];
  const r = removeEdgeBackground(image(WHITE, outlined), W, H);
  assert.equal(r.ok, true);
  assert.deepEqual(at(r.data, 31, 60), [255, 255, 255, 255], 'white pixel right inside the outline');
  assert.deepEqual(at(r.data, 32, 21), [255, 255, 255, 255]);
});

test('already-transparent PNG is left as it is', () => {
  const r = removeEdgeBackground(image(() => [0, 0, 0], bag, 0), W, H);
  assert.deepEqual([r.ok, r.reason], [false, 'already-transparent']);
});

test('off-white background is not touched', () => {
  const r = removeEdgeBackground(image(() => [243, 237, 224], bag), W, H);
  assert.deepEqual([r.ok, r.reason], [false, 'background-not-white']);
});

test('gradient background is not touched', () => {
  const r = removeEdgeBackground(image((x) => { const v = 255 - Math.round((x / W) * 40); return [v, v, v]; }, bag), W, H);
  assert.equal(r.ok, false);
  assert.ok(['uneven-background', 'background-not-white'].includes(r.reason), r.reason);
});

test('product with white areas touching the photo edge keeps the original', () => {
  // bag runs off the bottom edge, with a white label that also reaches the edge
  const r = removeEdgeBackground(image(WHITE, [{ x0: 20, y0: 30, x1: 100, y1: H, color: GREEN }, { x0: 40, y0: 80, x1: 80, y1: H, color: [255, 255, 255] }]), W, H);
  assert.deepEqual([r.ok, r.reason], [false, 'uneven-background']);
});

test('nothing to remove, or nothing left, keeps the original', () => {
  const full = removeEdgeBackground(image(WHITE, [{ x0: 1, y0: 1, x1: W - 1, y1: H - 1, color: GREEN }]), W, H);
  assert.deepEqual([full.ok, full.reason], [false, 'no-background-to-remove']);
  const blank = removeEdgeBackground(image(WHITE), W, H);
  assert.deepEqual([blank.ok, blank.reason], [false, 'product-not-found']);
  assert.deepEqual(removeEdgeBackground(new Uint8ClampedArray(8 * 8 * 4), 8, 8).reason, 'too-small');
});

test('the input pixels are never changed', () => {
  const data = image(WHITE, bag);
  const copy = new Uint8ClampedArray(data);
  removeEdgeBackground(data, W, H);
  assert.deepEqual(data, copy);
});
