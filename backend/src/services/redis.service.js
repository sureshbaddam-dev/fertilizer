import { getRedisClient, onRedisReady } from '../config/redis.config.js';
import { logger } from '../config/logger.config.js';

const memoryStore = new Map();
const MAX_MEMORY_ENTRIES = 5000;

const setMemoryEntry = (key, value, ttlInSeconds) => {
  const now = Date.now();
  if (memoryStore.size >= MAX_MEMORY_ENTRIES) {
    for (const [k, v] of memoryStore.entries()) {
      if (v.expiresAt && now > v.expiresAt) {
        memoryStore.delete(k);
      }
    }
    while (memoryStore.size >= MAX_MEMORY_ENTRIES) {
      const oldestKey = memoryStore.keys().next().value;
      if (oldestKey === undefined) break;
      memoryStore.delete(oldestKey);
    }
  }
  const expiresAt = ttlInSeconds ? now + ttlInSeconds * 1000 : null;
  memoryStore.set(key, { value, expiresAt });
};

// Clear transient fallback entries whenever Redis recovers so stale outage state never persists.
onRedisReady(() => {
  memoryStore.clear();
});

export const redisService = {
  clearFallbackStore() {
    memoryStore.clear();
  },

  getFallbackStoreSize() {
    return memoryStore.size;
  },

  async get(key) {
    try {
      const client = getRedisClient();
      if (client && client.status === 'ready') {
        const data = await client.get(key);
        memoryStore.delete(key);
        return data ? JSON.parse(data) : null;
      }
    } catch (_error) {
      // Fall through to memoryStore fallback
    }
    const entry = memoryStore.get(key);
    if (!entry) return null;
    if (entry.expiresAt && Date.now() > entry.expiresAt) {
      memoryStore.delete(key);
      return null;
    }
    return entry.value;
  },

  async set(key, value, ttlInSeconds = 3600) {
    try {
      const client = getRedisClient();
      const serialized = JSON.stringify(value);
      if (client && client.status === 'ready') {
        if (ttlInSeconds) {
          await client.set(key, serialized, 'EX', ttlInSeconds);
        } else {
          await client.set(key, serialized);
        }
        memoryStore.delete(key);
        return true;
      }
    } catch (_error) {
      // Fall through to memoryStore fallback
    }
    setMemoryEntry(key, value, ttlInSeconds);
    return true;
  },

  async del(key) {
    try {
      const client = getRedisClient();
      if (client && client.status === 'ready') {
        await client.del(key);
      }
    } catch (_error) {
      // Memory store fallback will delete the key below
    }
    memoryStore.delete(key);
    return true;
  },

  /**
   * Atomic SET NX EX - returns true if key was set, false if key already existed.
   * Guarantees atomic cooldown locking across concurrent requests.
   */
  async setNx(key, value, ttlInSeconds = 60) {
    try {
      const client = getRedisClient();
      if (client && client.status === 'ready') {
        const serialized = JSON.stringify(value);
        const res = await client.set(key, serialized, 'EX', ttlInSeconds, 'NX');
        memoryStore.delete(key);
        return res === 'OK';
      }
    } catch (err) {
      logger.error(`[Redis setNx Error] ${err.message}`);
    }

    const entry = memoryStore.get(key);
    if (entry && (!entry.expiresAt || Date.now() <= entry.expiresAt)) {
      return false; // key already exists and has not expired
    }
    setMemoryEntry(key, value, ttlInSeconds);
    return true;
  },

  /**
   * Atomic GETDEL - retrieves the value and deletes the key in a single atomic cycle.
   * Guarantees single-use token consumption under concurrent requests.
   */
  async getDel(key) {
    try {
      const client = getRedisClient();
      if (client && client.status === 'ready') {
        // Atomic Lua script (supported across all Redis versions including < 6.2)
        const lua = `
          local val = redis.call('get', KEYS[1])
          if val then
            redis.call('del', KEYS[1])
          end
          return val
        `;
        const res = await client.eval(lua, 1, key);
        memoryStore.delete(key);
        if (res) return JSON.parse(res);
        return null;
      }
    } catch (err) {
      logger.error(`[Redis getDel Error] ${err.message}`);
    }

    const entry = memoryStore.get(key);
    if (!entry) return null;
    memoryStore.delete(key);
    if (entry.expiresAt && Date.now() > entry.expiresAt) {
      return null;
    }
    return entry.value;
  },

  /**
   * Truly atomic OTP attempt verification using a Redis Lua script.
   * Atomically:
   * 1. Checks if session exists and is unexpired.
   * 2. Checks if attempt limit is already reached.
   * 3. Compares submittedHash:
   *    - Match: deletes key immediately (single-use) and returns session.
   *    - Mismatch: increments attempts atomically. If attempts >= maxAttempts, deletes key and locks out.
   *      If attempts < maxAttempts, updates session preserving remaining TTL.
   *
   * Return codes:
   *   1 = MATCH (session consumed and returned)
   *   2 = MISMATCH (attempts incremented)
   *   0 = LIMIT_REACHED (5th attempt reached, session deleted)
   *  -1 = EXPIRED / NOT FOUND
   *  -2 = LOCKED_OUT (attempts were already >= maxAttempts)
   */
  async verifyOtpAttempt(key, submittedHash, maxAttempts = 5) {
    try {
      const client = getRedisClient();
      if (client && client.status === 'ready') {
        const lua = `
          local data = redis.call('get', KEYS[1])
          if not data then
            return { -1, 0, "EXPIRED" }
          end
          local session = cjson.decode(data)
          if (session.attempts or 0) >= tonumber(ARGV[2]) then
            redis.call('del', KEYS[1])
            return { -2, session.attempts, "LOCKED_OUT" }
          end
          if session.otpHash == ARGV[1] then
            redis.call('del', KEYS[1])
            return { 1, session.attempts, data }
          else
            session.attempts = (session.attempts or 0) + 1
            local ttl = redis.call('ttl', KEYS[1])
            if session.attempts >= tonumber(ARGV[2]) then
              redis.call('del', KEYS[1])
              return { 0, session.attempts, "LIMIT_REACHED" }
            else
              if ttl > 0 then
                redis.call('set', KEYS[1], cjson.encode(session), 'EX', ttl)
              else
                redis.call('set', KEYS[1], cjson.encode(session))
              end
              return { 2, session.attempts, "MISMATCH" }
            end
          end
        `;
        const res = await client.eval(lua, 1, key, submittedHash, maxAttempts);
        memoryStore.delete(key);
        const [code, attempts, payload] = res;
        return {
          code: Number(code),
          attempts: Number(attempts),
          session: (code === 1 && payload) ? JSON.parse(payload) : null,
        };
      }
    } catch (err) {
      logger.error(`[Redis verifyOtpAttempt Error] ${err.message}`);
    }

    // MemoryStore fallback (synchronized for memory fallback mode)
    const entry = memoryStore.get(key);
    if (!entry || (entry.expiresAt && Date.now() > entry.expiresAt)) {
      if (entry) memoryStore.delete(key);
      return { code: -1, attempts: 0, session: null };
    }
    const session = entry.value;
    if ((session.attempts || 0) >= maxAttempts) {
      memoryStore.delete(key);
      return { code: -2, attempts: session.attempts, session: null };
    }
    if (session.otpHash === submittedHash) {
      memoryStore.delete(key);
      return { code: 1, attempts: session.attempts, session };
    } else {
      session.attempts = (session.attempts || 0) + 1;
      if (session.attempts >= maxAttempts) {
        memoryStore.delete(key);
        return { code: 0, attempts: session.attempts, session: null };
      }
      return { code: 2, attempts: session.attempts, session: null };
    }
  },
};
