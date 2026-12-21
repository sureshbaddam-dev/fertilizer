// Admin Panel sign-in is limited per account, like shop sign-in: 15 attempts per username per window, from any
// mix of addresses. Before the fix only the per-address limit applied, so an attacker rotating addresses could
// keep guessing the super admin password.
//
// The test server has no proxy in front of it, so X-Forwarded-For (trusted for one hop, as on Render) sets the
// client address; every attempt below comes from a different address.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb } from './helpers/testEnv.mjs';
import { startServer } from './helpers/http.mjs';
import { createShop } from './helpers/fixtures.mjs';
import bcrypt from 'bcryptjs';
import { User } from '../src/modules/auth/user.model.js';

let srv;
let address = 0;
const from = () => ({ 'x-forwarded-for': `10.20.${Math.floor(address / 250)}.${(address++ % 250) + 1}` });
const adminLogin = (username, password) => srv.request('POST', '/admin/auth/login', { body: { username, password }, headers: from() });

before(async () => {
  await connectTestDb();
  srv = await startServer();
});
after(async () => {
  await srv?.close();
  await closeTestDb();
});

test('admin sign-in: the 16th attempt for one username is refused, even from changing addresses', async () => {
  const statuses = [];
  for (let i = 0; i < 16; i++) statuses.push((await adminLogin('admin.test', `wrong-${i}`)).status);
  assert.deepEqual(statuses.slice(0, 15), Array(15).fill(401));
  const locked = await adminLogin('admin.test', 'wrong-again');
  assert.equal(statuses[15], 429);
  assert.equal(locked.status, 429);
  assert.match(locked.json.message, /for this account/);
});

test('admin sign-in: the limit is per username (case-insensitive); other admins can still sign in', async () => {
  for (let i = 0; i < 15; i++) await adminLogin('Locked.Admin', `wrong-${i}`);
  assert.equal((await adminLogin('locked.admin', 'wrong')).status, 429);
  assert.equal((await adminLogin('  LOCKED.ADMIN  ', 'wrong')).status, 429);
  assert.equal((await adminLogin('another.admin', 'wrong')).status, 401);
});

test('a database admin signing in by email is limited too; shop accounts keep their own limit', async () => {
  await User.create({ ownerName: 'Finance', mobile: '9000000071', email: 'finance@example.test', role: 'finance_admin', passwordHash: await bcrypt.hash('Fin!pass-test1', 4) });
  for (let i = 0; i < 15; i++) await adminLogin('finance@example.test', `wrong-${i}`);
  assert.equal((await adminLogin('finance@example.test', 'Fin!pass-test1')).status, 429, 'locked even with the right password');

  // Shop sign-in: unchanged behaviour (counted by email, 15 per window, separate from admin usernames)
  const shop = await createShop('Limits');
  const shopLogin = (password) => srv.request('POST', '/auth/login', { body: { email: shop.user.email, password }, headers: from() });
  const shopStatuses = [];
  for (let i = 0; i < 16; i++) shopStatuses.push((await shopLogin(`wrong-${i}`)).status);
  assert.deepEqual(shopStatuses.slice(0, 15), Array(15).fill(401));
  assert.equal(shopStatuses[15], 429);
});

test('requests without any account name are not counted per account (only per address)', async () => {
  const res = await srv.request('POST', '/admin/auth/login', { body: { password: 'x' }, headers: from() });
  assert.equal(res.status, 401);
});
