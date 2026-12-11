import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkProductionApiUrl } from '../build-tools/apiUrlCheck.mjs';

const NAMES = ['VITE_API_URL'];

test('missing address: build stops; status shows names only', () => {
  const r = checkProductionApiUrl({}, NAMES);
  assert.equal(r.ok, false);
  assert.deepEqual(r.status, [{ name: 'VITE_API_URL', present: false }]);
  assert.match(r.errors[0], /VITE_API_URL/);
  assert.equal(checkProductionApiUrl({ VITE_API_URL: '   ' }, NAMES).ok, false, 'blank counts as missing');
});

test('valid https address passes', () => {
  assert.equal(checkProductionApiUrl({ VITE_API_URL: 'https://api.example.test' }, NAMES).ok, true);
  assert.equal(checkProductionApiUrl({ VITE_API_BASE_URL: 'https://api.example.test' }, NAMES).ok, false, 'the admin panel reads VITE_API_URL only');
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
    const r = checkProductionApiUrl({ VITE_API_URL: value }, NAMES);
    assert.equal(r.ok, false, value);
    assert.match(r.errors.join(' '), expected, value);
    assert.ok(!JSON.stringify(r).includes(value), 'the value is not in the result');
  }
});
