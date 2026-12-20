// E-mail addresses are personal data: log lines show a masked form. Before the fix, sign-up, Google sign-in and
// OTP e-mail logs wrote full addresses at info level.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { maskEmail } from '../src/utils/logMask.utils.js';

test('maskEmail keeps two characters and the domain', () => {
  assert.equal(maskEmail('ravi.kumar@example.com'), 'ra********@example.com');
  assert.equal(maskEmail('ab@example.com'), 'ab*@example.com');
  assert.equal(maskEmail('a@example.com'), 'a*@example.com');
  assert.equal(maskEmail('not-an-email'), '***');
  assert.equal(maskEmail(''), '');
  assert.equal(maskEmail(null), '');
});

test('no log line in the backend interpolates a raw e-mail variable', () => {
  const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
  const files = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.js')) files.push(p);
    }
  };
  walk(src);
  const offenders = [];
  for (const f of files) {
    fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
      if (!/logger\.(info|debug|warn|error)\(/.test(line)) return;
      // Raw e-mail placeholders such as ${cleanEmail} or ${user.email}. Allowed: an already masked value, and the
      // configured sender address (the company's own address, not personal data).
      const raw = (line.match(/\$\{[\w.?]*[eE]mail\w*\}/g) || []).filter((p) => !['${maskedEmail}', '${senderEmail}'].includes(p));
      if (raw.length) {
        offenders.push(`${path.relative(src, f)}:${i + 1}`);
      }
    });
  }
  assert.deepEqual(offenders, []);
});
