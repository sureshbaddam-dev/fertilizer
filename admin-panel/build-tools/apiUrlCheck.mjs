/* global URL, process -- runs in Node during "vite build" */
// Production builds must know the real API address. Without it the app used to fall back to
// http://<host>:5000 and fail in the browser (mixed content / wrong host). Values are never printed.

const LOCAL_HOSTS = /^(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])$/i;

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
  }
  return { ok: errors.length === 0, variable, status, errors };
}

/** Vite plugin: fails `vite build` in production mode when the API address is missing or invalid. */
export function apiUrlCheckPlugin({ names, appName }) {
  return {
    name: 'vedixa-production-api-url-check',
    configResolved(config) {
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
