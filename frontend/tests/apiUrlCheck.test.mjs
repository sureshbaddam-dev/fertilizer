import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TEST_API_URL, checkProductionApiUrl, checkTestApiUrl } from '../build-tools/apiUrlCheck.mjs';

const NAMES = ['VITE_API_BASE_URL', 'VITE_API_URL'];

test('missing address: build stops; status shows names only', () => {
  const r = checkProductionApiUrl({}, NAMES);
  assert.equal(r.ok, false);
  assert.deepEqual(r.status, [{ name: 'VITE_API_BASE_URL', present: false }, { name: 'VITE_API_URL', present: false }]);
  assert.match(r.errors[0], /VITE_API_BASE_URL or VITE_API_URL/);
  assert.equal(checkProductionApiUrl({ VITE_API_BASE_URL: '   ' }, NAMES).ok, false, 'blank counts as missing');
});

test('valid https address passes; either name is accepted', () => {
  assert.equal(checkProductionApiUrl({ VITE_API_BASE_URL: 'https://api.example.test/api/v1' }, NAMES).ok, true);
  const alias = checkProductionApiUrl({ VITE_API_URL: 'https://api.example.test' }, NAMES);
  assert.deepEqual([alias.ok, alias.variable], [true, 'VITE_API_URL']);
});

test('invalid addresses stop the build and the value is never echoed', () => {
  const cases = {
    'http://api.example.test/api/v1': /must use https/,
    'https://localhost:5000/api/v1': /localhost/,
    'https://127.0.0.1/api/v1': /localhost/,
    '/api/v1': /not a complete URL/,
    'api.example.test': /not a complete URL/,
    'https://user:secret-token@api.example.test': /user name or password/,
  };
  for (const [value, expected] of Object.entries(cases)) {
    const r = checkProductionApiUrl({ VITE_API_BASE_URL: value }, NAMES);
    assert.equal(r.ok, false, value);
    assert.match(r.errors.join(' '), expected, value);
    assert.ok(!JSON.stringify(r).includes(value), 'the value is not in the result');
  }
});

test('a test build accepts only addresses that cannot be a real server', () => {
  const allowed = [TEST_API_URL, 'http://127.0.0.1:5998', 'http://localhost:5998/api/v1', 'https://api.invalid'];
  for (const value of allowed) assert.equal(checkTestApiUrl({ [NAMES[0]]: value }, NAMES).ok, true, value);
  const refused = ['https://live-api.onrender.com/api/v1', 'https://api.vedixaerp.com', 'https://example.test.evil.com', 'not a url'];
  for (const value of refused) {
    const r = checkTestApiUrl({ [NAMES[0]]: value }, NAMES);
    assert.equal(r.ok, false, value);
    assert.ok(!JSON.stringify(r).includes(value), 'the value is not in the result');
  }
});

test('two variables naming different servers stop the build; the same server in both is fine', () => {
  const r = checkProductionApiUrl({ VITE_API_BASE_URL: 'https://live.example.com/api/v1', VITE_API_URL: 'https://api.example.test' }, NAMES);
  assert.equal(r.ok, false);
  assert.match(r.errors.join(' '), /different servers/);
  assert.equal(checkProductionApiUrl({ VITE_API_BASE_URL: 'https://a.example.com/api/v1', VITE_API_URL: 'https://a.example.com' }, NAMES).ok, true);
});
