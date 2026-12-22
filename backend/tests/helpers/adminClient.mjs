import assert from 'node:assert/strict';

const { default: bcrypt } = await import('bcryptjs');
const { User } = await import('../../src/modules/auth/user.model.js');

export const ORIGIN = 'https://shop.example.test';

/** A browser-like Admin Panel client: keeps cookies and sends the CSRF token on writes. */
export const panelClient = (server) => {
  const jar = new Map();
  let csrf = null;
  const call = async (method, path, { body, token } = {}) => {
    if (!csrf && method !== 'GET') await call('GET', '/auth/csrf-token');
    const headers = { origin: ORIGIN };
    if (jar.size) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    if (token) headers.authorization = `Bearer ${token}`;
    if (csrf && method !== 'GET') headers['x-xsrf-token'] = csrf;
    const res = await server.request(method, path, { body, headers });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(';');
      const [name, ...rest] = pair.split('=');
      jar.set(name, rest.join('='));
    }
    if (res.data?.csrfToken) csrf = res.data.csrfToken;
    return res;
  };
  return call;
};

/** Creates an admin with the given role, signs in through the real login route, returns a caller. */
export const adminAs = async (server, role, n) => {
  const email = `${role.replace('_', '')}${n}@example.test`;
  const user = await User.create({
    ownerName: `${role} ${n}`,
    mobile: `90000008${String(n).padStart(2, '0')}`,
    email,
    role,
    passwordHash: await bcrypt.hash('Adm1n!pass', 4),
  });
  const call = panelClient(server);
  const res = await call('POST', '/admin/auth/login', { body: { username: email, password: 'Adm1n!pass' } });
  assert.equal(res.status, 200, res.text);
  const token = res.data.accessToken;
  const caller = (method, path, body) => call(method, path, { body, token });
  caller.user = user;
  return caller;
};
