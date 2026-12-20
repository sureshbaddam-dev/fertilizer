/* global URL, process -- runs in Node during "vite build" */
// Production builds must know the real API address. Without it the app used to fall back to
// http://<host>:5000 and fail in the browser (mixed content / wrong host). Values are never printed.

const LOCAL_HOSTS = /^(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])$/i;
// Names reserved for testing (RFC 2606): they can never be a real server
const RESERVED_HOSTS = /(^|\.)(test|example|invalid|localhost)$/i;
export const TEST_API_URL = 'https://api.example.test';

const hostOf = (value) => {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
};

/**
 * Checks the API address variables of a production build.
 * names: accepted variable names, first one present wins.
 * Returns { ok, variable, status: [{ name, present }], errors: [text] }; never includes the value.
 */
export function checkProductionApiUrl(env = {}, names = []) {
  const read = (name) => String(env[name] ?? '').trim();
  const status = names.map((name) => ({ name, present: read(name) !== '' }));
  const variable = names.find((name) => read(name) !== '') || null;
  const errors = [];
  if (!variable) {
    errors.push(`Set ${names.join(' or ')} to the https address of the API (for example in the hosting project's environment variables).`);
  } else {
    let url = null;
    try {
      url = new URL(read(variable));
    } catch {
      errors.push(`${variable} is not a complete URL (it must start with https://).`);
    }
    if (url) {
      if (url.protocol !== 'https:') errors.push(`${variable} must use https.`);
      if (LOCAL_HOSTS.test(url.hostname)) errors.push(`${variable} must not point to this computer (localhost).`);
      if (url.username || url.password) errors.push(`${variable} must not contain a user name or password.`);
    }
    // Only the first name is used. If another one names a different server, one of them is a mistake
    // (for example a test address while .env.production supplies the live one).
    const other = names.find((name) => name !== variable && read(name) !== '' && hostOf(read(name)) !== hostOf(read(variable)));
    if (other) errors.push(`${variable} and ${other} point to different servers; ${variable} would be used. Set only one, or the same server in both.`);
  }
  return { ok: errors.length === 0, variable, status, errors };
}

/** Test builds ("npm run build:test") may only contain an address that cannot be a real server. */
export function checkTestApiUrl(env = {}, names = []) {
  const errors = names
    .filter((name) => String(env[name] ?? '').trim() !== '')
    .filter((name) => {
      const host = hostOf(String(env[name]).trim());
      return !host || !(LOCAL_HOSTS.test(host) || RESERVED_HOSTS.test(host));
    })
    .map((name) => `${name} must be a local or reserved test address (for example ${TEST_API_URL}) in a test build.`);
  return { ok: errors.length === 0, errors };
}

/**
 * Vite plugin. Production builds stop when the API address is missing, invalid or ambiguous. Test builds
 * (vite build --mode test) never read .env.production, default to a reserved address, and stop if any
 * other file or variable names a real server.
 */
export function apiUrlCheckPlugin({ names, appName }) {
  return {
    name: 'vedixa-production-api-url-check',
    config(_config, { command, mode }) {
      if (command !== 'build' || mode !== 'test') return;
      for (const name of names) process.env[name] ??= TEST_API_URL;
    },
    configResolved(config) {
      if (config.command === 'build' && config.mode === 'test') {
        const test = checkTestApiUrl({ ...config.env, ...pickProcessEnv(names) }, names);
        if (!test.ok) throw new Error(`[${appName}] test build stopped:\n  - ${test.errors.join('\n  - ')}`);
        return;
      }
      if (config.command !== 'build' || config.mode !== 'production') return;
      const result = checkProductionApiUrl({ ...config.env, ...pickProcessEnv(names) }, names);
      const lines = result.status.map((s) => `  ${s.name}: ${s.present ? 'PRESENT' : 'MISSING'}`);
      config.logger.info(`[${appName}] production API address check\n${lines.join('\n')}`);
      if (!result.ok) {
        throw new Error(`[${appName}] production build stopped:\n  - ${result.errors.join('\n  - ')}`);
      }
    },
  };
}

// Variables set in the build environment (e.g. Vercel) take priority, as in Vite itself
function pickProcessEnv(names) {
  const picked = {};
  for (const name of names) {
    if (process.env[name] !== undefined) picked[name] = process.env[name];
  }
  return picked;
}
