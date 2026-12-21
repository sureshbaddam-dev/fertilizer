// The profile rule says the login mobile number cannot be changed. Before the fix, a signed-in shop could change it
// anyway (and have it marked verified without an OTP) by calling complete-onboarding again after setup.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connectTestDb, closeTestDb } from './helpers/testEnv.mjs';
import { startServer } from './helpers/http.mjs';
import { createShop } from './helpers/fixtures.mjs';
import { User } from '../src/modules/auth/user.model.js';

let srv;
before(async () => {
  await connectTestDb();
  srv = await startServer();
});
after(async () => {
  await srv?.close();
  await closeTestDb();
});

const onboarding = (mobile) => ({ ownerName: 'Owner', mobile, shopName: 'Sri Lakshmi', address: 'Main Road' });

test('after setup is complete, complete-onboarding cannot change the login mobile number', async () => {
  const shop = await createShop('Done');
  await User.updateOne({ _id: shop.userId }, { isProfileComplete: true });
  const api = await srv.signIn(shop.user);

  const res = await api('POST', '/auth/complete-onboarding', onboarding('6999999901'));
  assert.equal(res.status, 400, res.text);
  assert.match(res.json.message, /cannot be changed/);
  const after = await User.findById(shop.userId).lean();
  assert.equal(after.mobile, shop.user.mobile, 'mobile unchanged');
});

test('repeating the same setup (for example a retried request) still succeeds', async () => {
  const shop = await createShop('Retry');
  await User.updateOne({ _id: shop.userId }, { isProfileComplete: true });
  const api = await srv.signIn(shop.user);
  const res = await api('POST', '/auth/complete-onboarding', onboarding(shop.user.mobile));
  assert.equal(res.status, 200, res.text);
});

test('first-time setup still sets the mobile number', async () => {
  const shop = await createShop('New');
  await User.updateOne({ _id: shop.userId }, { isProfileComplete: false, mobile: `pending_${shop.userId}` });
  const api = await srv.signIn(await User.findById(shop.userId));
  const res = await api('POST', '/auth/complete-onboarding', onboarding('6999999902'));
  assert.equal(res.status, 200, res.text);
  const after = await User.findById(shop.userId).lean();
  assert.ok(['6999999902', '+916999999902'].includes(after.mobile), after.mobile);
  assert.equal(after.isProfileComplete, true);
});
