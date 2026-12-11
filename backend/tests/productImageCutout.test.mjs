import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { connectTestDb, closeTestDb } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';
import { startServer } from './helpers/http.mjs';

const jwtUtils = await import('../src/utils/jwt.utils.js');
const { cloudinary } = await import('../src/config/cloudinary.config.js');
const { cloudinaryProductImageService } = await import('../src/modules/products/services/cloudinaryProductImage.service.js');

// Cloudinary is replaced by an in-memory stand-in: nothing leaves this computer and nothing is written to backend/uploads.
let uploads; let contextUpdates; let failFolder; let duplicate;
const realUploadStream = cloudinary.uploader.upload_stream;
const realAddContext = cloudinary.uploader.add_context;
const realFindDuplicate = cloudinaryProductImageService.findExactDuplicateBySha256;

let server; let shop;
before(async () => {
  await connectTestDb();
  server = await startServer();
  shop = await createShop('CutoutShop');
  await server.signIn(shop.user); // active subscription for the upload routes
  cloudinary.uploader.upload_stream = (options, callback) => {
    const chunks = [];
    return new Writable({
      write(chunk, _enc, done) { chunks.push(chunk); done(); },
      final(done) {
        if (options.folder === failFolder) { callback(new Error('Simulated Cloudinary outage')); return done(); }
        const publicId = `${options.folder}/${options.public_id}`;
        uploads.push({ folder: options.folder, publicId, context: options.context, bytes: Buffer.concat(chunks) });
        callback(null, { public_id: publicId, secure_url: `https://res.cloudinary.com/test/image/upload/v1/${publicId}` });
        done();
      },
    });
  };
  cloudinary.uploader.add_context = async (ctx, ids) => { contextUpdates.push({ ctx, ids }); return {}; };
  cloudinaryProductImageService.findExactDuplicateBySha256 = async (sha) => (duplicate && duplicate.sha === sha ? duplicate.asset : null);
});
after(async () => {
  cloudinary.uploader.upload_stream = realUploadStream;
  cloudinary.uploader.add_context = realAddContext;
  cloudinaryProductImageService.findExactDuplicateBySha256 = realFindDuplicate;
  await server.close();
  await closeTestDb();
});
beforeEach(() => { uploads = []; contextUpdates = []; failFolder = null; duplicate = null; });

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 1, 2, 3]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 9, 9, 9]);
const sha256 = async (buf) => (await import('node:crypto')).createHash('sha256').update(buf).digest('hex');

const post = (path, parts) => {
  const form = new FormData();
  form.append('productName', 'DAP 50kg');
  form.append('brand', 'IFFCO');
  for (const [field, bytes, name, type] of parts) form.append(field, new Blob([bytes], { type }), name);
  const token = jwtUtils.generateAccessToken(shop.userId.toString(), shop.user.role);
  return fetch(`${server.base}${path}`, { method: 'POST', body: form, headers: { authorization: `Bearer ${token}` } })
    .then(async (res) => ({ status: res.status, body: await res.json() }));
};
const cutoutAndOriginal = [['image', PNG, 'dap-cutout.png', 'image/png'], ['originalImage', JPG, 'dap.jpg', 'image/jpeg']];

test('a cutout is stored with its untouched original, and linked to it', async () => {
  const res = await post('/products/upload-image-cutout', cutoutAndOriginal);
  assert.equal(res.status, 200, JSON.stringify(res.body));

  assert.deepEqual(uploads.map((u) => u.folder), ['fertilizer_erp/product_originals', 'fertilizer_erp/products'], 'original first, outside the shared library');
  const [original, cutout] = uploads;
  assert.ok(original.bytes.equals(JPG), 'the original is stored byte-for-byte');
  assert.ok(cutout.bytes.equals(PNG));
  assert.equal(original.context.variant, 'original');
  assert.equal(original.context.sha256, await sha256(JPG));
  assert.equal(cutout.context.variant, 'cutout');
  assert.equal(cutout.context.originalImageUrl, `https://res.cloudinary.com/test/image/upload/v1/${original.publicId}`);
  assert.equal(cutout.context.originalSha256, await sha256(JPG));
  assert.equal(cutout.context.sha256, await sha256(PNG));
  assert.equal(cutout.context.productName, 'DAP 50kg');

  assert.equal(res.body.data.imageUrl, `https://res.cloudinary.com/test/image/upload/v1/${cutout.publicId}`, 'the product uses the cutout');
  assert.equal(res.body.data.originalImageUrl, `https://res.cloudinary.com/test/image/upload/v1/${original.publicId}`);
  // The library context step after upload keeps the link to the original
  assert.equal(contextUpdates.length, 1);
  assert.match(contextUpdates[0].ctx, /variant=cutout/);
  assert.match(contextUpdates[0].ctx, /originalImageUrl=https:\/\/res\.cloudinary\.com\/test\/image\/upload\/v1\/fertilizer_erp\/product_originals\//);
});

test('a duplicate cutout uploads nothing, so no stray original is left behind', async () => {
  duplicate = { sha: await sha256(PNG), asset: { secure_url: 'https://res.cloudinary.com/test/image/upload/v1/fertilizer_erp/products/prod-1.png', context: { productName: 'DAP 50kg' } } };
  const res = await post('/products/upload-image-cutout', cutoutAndOriginal);
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'EXACT_DUPLICATE_IMAGE');
  assert.equal(res.body.duplicate.imageUrl, duplicate.asset.secure_url);
  assert.equal(uploads.length, 0);

  const forced = await post('/products/upload-image-cutout?forceUpload=true', cutoutAndOriginal);
  assert.equal(forced.status, 200, '"Upload anyway" still works');
  assert.equal(uploads.length, 2);
});

test('if the original cannot be stored, the cutout is not stored either', async () => {
  failFolder = 'fertilizer_erp/product_originals';
  const res = await post('/products/upload-image-cutout', cutoutAndOriginal);
  assert.ok(res.status >= 500, `status ${res.status}`);
  assert.equal(uploads.length, 0);
});

test('bad cutout requests are refused before anything is uploaded', async () => {
  const onlyCutout = await post('/products/upload-image-cutout', [cutoutAndOriginal[0]]);
  assert.equal(onlyCutout.status, 400);
  assert.match(onlyCutout.body.message, /Both the processed image and the original image are required/);

  const jpegCutout = await post('/products/upload-image-cutout', [['image', JPG, 'cut.png', 'image/png'], cutoutAndOriginal[1]]);
  assert.equal(jpegCutout.status, 400);
  assert.match(jpegCutout.body.message, /must be a PNG/);

  const fakeOriginal = await post('/products/upload-image-cutout', [cutoutAndOriginal[0], ['originalImage', Buffer.from('<html></html>'), 'dap.jpg', 'image/jpeg']]);
  assert.equal(fakeOriginal.status, 400);
  assert.match(fakeOriginal.body.message, /not a real JPG, PNG or WEBP/);

  const tooBig = await post('/products/upload-image-cutout', [cutoutAndOriginal[0], ['originalImage', Buffer.concat([JPG, Buffer.alloc(3 * 1024 * 1024)]), 'big.jpg', 'image/jpeg']]);
  assert.equal(tooBig.status, 413);

  const noLogin = await fetch(`${server.base}/products/upload-image-cutout`, { method: 'POST', body: new FormData() });
  assert.ok([401, 403].includes(noLogin.status), `refused without login (CSRF or auth): ${noLogin.status}`);
  assert.equal(uploads.length, 0);
});

test('the existing single-image upload is unchanged', async () => {
  const res = await post('/products/upload-image', [['image', JPG, 'dap.jpg', 'image/jpeg']]);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(uploads.map((u) => u.folder), ['fertilizer_erp/products']);
  assert.equal(uploads[0].context.variant, undefined);
  assert.equal(res.body.data.originalImageUrl, undefined);
  assert.equal(res.body.data.imageUrl, `https://res.cloudinary.com/test/image/upload/v1/${uploads[0].publicId}`);

  duplicate = { sha: await sha256(JPG), asset: { secure_url: 'https://res.cloudinary.com/test/image/upload/v1/fertilizer_erp/products/old.jpg' } };
  const dup = await post('/products/upload-image', [['image', JPG, 'dap.jpg', 'image/jpeg']]);
  assert.equal(dup.status, 409);
  assert.deepEqual(Object.keys(dup.body).sort(), ['asset', 'code', 'duplicate', 'existingAsset', 'isDuplicate', 'isExactDuplicate', 'message', 'success']);
});
