import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb } from './helpers/testEnv.mjs';
import { createShop } from './helpers/fixtures.mjs';
import { startServer } from './helpers/http.mjs';

const { User } = await import('../src/modules/auth/user.model.js');
const { default: bcrypt } = await import('bcryptjs');
const jwtUtils = await import('../src/utils/jwt.utils.js');
const { looksLikeAllowedImage } = await import('../src/middlewares/upload.middleware.js');

const OLD_PASSWORD = 'Passw0rd!x';
const NEW_PASSWORD = 'N3w-Passw0rd!';
let server;
let shop;

before(async () => {
  await connectTestDb();
  server = await startServer();
  shop = await createShop('Session');
  await User.updateOne({ _id: shop.userId }, { passwordHash: await bcrypt.hash(OLD_PASSWORD, 4) });
  await server.signIn(shop.user); // active subscription for the upload route
});
after(async () => { await server.close(); await closeTestDb(); });

const freshToken = () => jwtUtils.generateAccessToken(shop.userId.toString(), shop.user.role);
const as = (token) => (method, path, body) => server.request(method, path, { body, headers: { authorization: `Bearer ${token}` } });

test('a logged-out access token stops working at once', async () => {
  const token = freshToken();
  const call = as(token);
  assert.equal((await call('GET', '/auth/me')).status, 200);
  assert.equal((await call('POST', '/auth/logout', {})).status, 200);
  const after = await call('GET', '/auth/me');
  assert.equal(after.status, 401);
  // Another session of the same user is not affected.
  assert.equal((await as(freshToken())('GET', '/auth/me')).status, 200);
});

test('a forged token cannot be used to write revocation entries', async () => {
  const { revokeAccessToken } = await import('../src/modules/auth/accessRevocation.js');
  assert.equal(await revokeAccessToken('not.a.token'), false);
  assert.equal(await revokeAccessToken(jwtUtils.generateRefreshToken(shop.userId.toString())), false, 'only access tokens are stored');
  // Over HTTP a forged Bearer token does not get past the CSRF guard.
  const res = await server.request('POST', '/auth/logout', { body: {}, headers: { authorization: 'Bearer not.a.token' } });
  assert.equal(res.status, 403);
});

test('change password checks the current password and the new password rules', async () => {
  const token = freshToken();
  const call = as(token);
  const wrong = await call('POST', '/auth/change-password', { currentPassword: 'Wrong-pass1!', newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
  assert.equal(wrong.status, 400, 'a wrong current password is a 400, so the session is not thrown away');
  assert.match(wrong.json.message, /current password is incorrect/i);
  const weak = await call('POST', '/auth/change-password', { currentPassword: OLD_PASSWORD, newPassword: 'short', confirmPassword: 'short' });
  assert.equal(weak.status, 400);
  const mismatch = await call('POST', '/auth/change-password', { currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD, confirmPassword: 'Other-pass1!' });
  assert.equal(mismatch.status, 400);
  const same = await call('POST', '/auth/change-password', { currentPassword: OLD_PASSWORD, newPassword: OLD_PASSWORD, confirmPassword: OLD_PASSWORD });
  assert.equal(same.status, 400);
  // Nothing changed, so the session still works.
  assert.equal((await call('GET', '/auth/me')).status, 200);
  const anonymous = await server.request('POST', '/auth/change-password', { body: { currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD } });
  assert.ok([401, 403].includes(anonymous.status), 'needs a signed-in user');
});

test('changing the password ends every session and only the new password logs in', async () => {
  const tokenA = freshToken();
  const tokenB = freshToken();
  // Tokens record their issue time in whole seconds and the change is dated
  // one second back; wait so the change is clearly later than the tokens.
  await new Promise((r) => setTimeout(r, 2100));
  const res = await as(tokenA)('POST', '/auth/change-password', { currentPassword: OLD_PASSWORD, newPassword: NEW_PASSWORD, confirmPassword: NEW_PASSWORD });
  assert.equal(res.status, 200, res.text);
  assert.ok(res.headers.getSetCookie().some((c) => /^token=;/.test(c)), 'this browser’s cookies are cleared');
  assert.equal((await as(tokenA)('GET', '/auth/me')).status, 401);
  assert.equal((await as(tokenB)('GET', '/auth/me')).status, 401, 'other devices are logged out too');

  const oldLogin = await server.request('POST', '/auth/login', { body: { email: shop.user.email, password: OLD_PASSWORD } });
  assert.notEqual(oldLogin.status, 200);
  const newLogin = await server.request('POST', '/auth/login', { body: { email: shop.user.email, password: NEW_PASSWORD } });
  assert.equal(newLogin.status, 200, newLogin.text);
  const stored = await User.findById(shop.userId).select('+passwordHash').lean();
  assert.ok(!JSON.stringify(stored).includes(NEW_PASSWORD), 'the password is stored only as a hash');
});

test('uploads are checked by their content, not their name', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
  assert.ok(looksLikeAllowedImage(png));
  assert.ok(looksLikeAllowedImage(jpg));
  assert.ok(looksLikeAllowedImage(webp));
  assert.ok(!looksLikeAllowedImage(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>')));
  assert.ok(!looksLikeAllowedImage(Buffer.from('<html><script>alert(1)</script></html>')));

  // Over HTTP: an HTML page renamed to .png and declared as image/png is refused before any upload.
  const form = new FormData();
  form.append('logo', new Blob(['<html><script>alert(1)</script></html>'], { type: 'image/png' }), 'logo.png');
  const res = await fetch(`${server.base}/masters/upload-brand-logo`, { method: 'POST', body: form, headers: { authorization: `Bearer ${freshToken()}` } });
  const body = await res.json();
  assert.equal(res.status, 400);
  assert.match(body.message, /not a real JPG, PNG or WEBP/);

  // A wrong file type gets a clear 400, not a 500.
  const form2 = new FormData();
  form2.append('logo', new Blob(['plain text'], { type: 'text/plain' }), 'notes.txt');
  const res2 = await fetch(`${server.base}/masters/upload-brand-logo`, { method: 'POST', body: form2, headers: { authorization: `Bearer ${freshToken()}` } });
  assert.equal(res2.status, 400);
});
