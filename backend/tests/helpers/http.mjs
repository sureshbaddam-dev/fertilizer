const { default: app } = await import('../../src/app.js');
const { UserSubscription } = await import('../../src/modules/subscription/userSubscription.model.js');
const jwtUtils = await import('../../src/utils/jwt.utils.js');

/** Starts the real Express app on a free local port. */
export const startServer = async () => {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}/api/v1`;

  const request = async (method, path, { body, headers = {}, ...rest } = {}) => {
    // FormData (file uploads) is sent as multipart; fetch sets its content type and boundary
    const isForm = body instanceof FormData;
    const res = await fetch(base + path, {
      method,
      headers: { ...(body && !isForm ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
      ...rest,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, text, json, data: json?.data, headers: res.headers };
  };

  return {
    base,
    request,
    /** A client signed in as the given user, with an active subscription. */
    signIn: async (user) => {
      await UserSubscription.updateOne(
        { userId: user._id },
        { $setOnInsert: { planCode: 'T', planName: 'Test', subscriptionType: 'PAID', status: 'ACTIVE', expiryDate: new Date(Date.now() + 1e9) } },
        { upsert: true }
      );
      const headers = { authorization: `Bearer ${jwtUtils.generateAccessToken(user._id.toString(), user.role)}` };
      return (method, path, body) => request(method, path, { body, headers });
    },
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
};
