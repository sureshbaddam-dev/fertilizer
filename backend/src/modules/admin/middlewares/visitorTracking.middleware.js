import { VisitorAnalytics } from '../models/visitorAnalytics.model.js';
import { getRedisClient } from '../../../config/redis.config.js';
import { getClientIp } from '../../../utils/ip.utils.js';
import { logger } from '../../../config/logger.config.js';

// Bounded in-memory operational caches
const MAX_RECENT_LOGS = 50;
const MAX_TOP_PAGES = 100;
const MAX_HOURLY_IPS = 2000;
const MAX_DAILY_FALLBACK_IPS = 5000;

const recentActivityLogs = []; // Array of max 50 recent hits
const topPagesHitsMap = new Map(); // path -> count (max 100 entries)

// Hourly hits store for today: hour -> count
const hourlyHitsToday = new Array(24).fill(0);
const hourlyUniqueToday = new Array(24).fill(0);
const hourlyIpsToday = Array.from({ length: 24 }, () => new Set());
let currentTrackingDate = new Date().toISOString().split('T')[0];

// Fallback in-memory daily unique IP set when Redis is offline (dateStr -> Set of max 5000)
const dailyUniqueIpsFallback = new Map();

export const getTopPagesBreakdown = () => {
  const list = [];
  for (const [path, views] of topPagesHitsMap.entries()) {
    list.push({ path, views });
  }
  if (list.length === 0) {
    return [
      { path: '/pricing', views: 0 },
      { path: '/', views: 0 },
      { path: '/features', views: 0 },
    ];
  }
  return list.sort((a, b) => b.views - a.views).slice(0, 10);
};

export const getRecentActivityTimeline = () => {
  return recentActivityLogs.slice(0, 20);
};

export const getHourlyAnalyticsToday = () => {
  const todayStr = new Date().toISOString().split('T')[0];
  if (currentTrackingDate !== todayStr) {
    currentTrackingDate = todayStr;
    hourlyHitsToday.fill(0);
    hourlyUniqueToday.fill(0);
    hourlyIpsToday.forEach((s) => s.clear());
    topPagesHitsMap.clear();
    dailyUniqueIpsFallback.clear();
  }
  return hourlyHitsToday.map((hits, hour) => ({
    hour: `${hour.toString().padStart(2, '0')}:00`,
    hits,
    unique: hourlyUniqueToday[hour],
  }));
};

const isDisallowedCharCode = (code) =>
  (code >= 0 && code <= 31) || code === 127 || code === 60 || code === 62;

const hasDisallowedChars = (str) => {
  for (let i = 0; i < str.length; i++) {
    if (isDisallowedCharCode(str.charCodeAt(i))) return true;
  }
  return false;
};

const stripDisallowedChars = (str) => {
  let out = '';
  for (let i = 0; i < str.length; i++) {
    if (!isDisallowedCharCode(str.charCodeAt(i))) out += str[i];
  }
  return out;
};

/**
 * Validates public analytics payload before rate limiting and processing.
 * Strictly verifies data types, enforces string bounds, and protects against XSS/injection.
 */
export const validateAnalyticsPayload = (req, res, next) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return res.status(400).json({
      success: false,
      message: 'Invalid analytics payload: request body must be a JSON object.',
      statusCode: 400,
    });
  }

  const { path: pagePath, visitorId } = body;

  // 1. Validate path
  if (typeof pagePath !== 'string' || !pagePath.startsWith('/') || pagePath.length > 255) {
    return res.status(400).json({
      success: false,
      message: 'Invalid analytics payload: path must be a string starting with "/" and at most 255 characters.',
      statusCode: 400,
    });
  }

  // Reject control characters (0x00-0x1F, 0x7F) and HTML/script tags (<, >)
  if (hasDisallowedChars(pagePath)) {
    return res.status(400).json({
      success: false,
      message: 'Invalid analytics payload: path contains disallowed characters.',
      statusCode: 400,
    });
  }

  // 2. Validate visitorId
  // PageTracker format: v_<alphanumeric>_<timestamp> (e.g. v_3k2b8z1a_1731845123456)
  if (visitorId !== undefined && visitorId !== null) {
    if (typeof visitorId !== 'string' || !/^[a-zA-Z0-9_-]{8,64}$/.test(visitorId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid analytics payload: visitorId must be an alphanumeric string between 8 and 64 characters.',
        statusCode: 400,
      });
    }
  }

  next();
};

/**
 * Sanitizes page path: strips query strings, control characters, script/html tags,
 * and caps to 255 characters to prevent memory pollution and stored XSS.
 */
export const sanitizePagePath = (rawPath) => {
  if (typeof rawPath !== 'string') return '/';
  let clean = rawPath.split('?')[0].trim();
  clean = stripDisallowedChars(clean).substring(0, 255);
  if (!clean.startsWith('/')) clean = '/' + clean;
  return clean || '/';
};

export const recordVisitorHit = async ({ ip, path, userAgent, visitorId }) => {
  try {
    const now = new Date();
    const todayStr = now.toISOString().split('T')[0];
    const hour = now.getHours();

    if (currentTrackingDate !== todayStr) {
      currentTrackingDate = todayStr;
      hourlyHitsToday.fill(0);
      hourlyUniqueToday.fill(0);
      hourlyIpsToday.forEach((s) => s.clear());
      topPagesHitsMap.clear();
      dailyUniqueIpsFallback.clear();
    }

    const cleanPath = sanitizePagePath(path);
    const safeIp = typeof ip === 'string' ? stripDisallowedChars(ip).substring(0, 45) : '127.0.0.1';

    const effectiveId = visitorId || `${safeIp}_${(userAgent || '').substring(0, 30)}`;
    const anonId = 'Visitor #' + (Math.abs(hashCode(effectiveId)) % 1000).toString().padStart(3, '0');

    // 1. Update Bounded Top Pages Map
    const currentPathHits = topPagesHitsMap.get(cleanPath) || 0;
    if (topPagesHitsMap.has(cleanPath) || topPagesHitsMap.size < MAX_TOP_PAGES) {
      topPagesHitsMap.set(cleanPath, currentPathHits + 1);
    }

    // 2. Update Bounded Recent Activity Log
    recentActivityLogs.unshift({
      timestamp: now.getTime(),
      timeStr: now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      path: cleanPath,
      visitorId: anonId,
    });
    if (recentActivityLogs.length > MAX_RECENT_LOGS) recentActivityLogs.pop();

    // 3. Update Bounded Hourly Statistics
    hourlyHitsToday[hour] += 1;
    if (!hourlyIpsToday[hour].has(safeIp)) {
      if (hourlyIpsToday[hour].size < MAX_HOURLY_IPS) {
        hourlyIpsToday[hour].add(safeIp);
      }
      hourlyUniqueToday[hour] += 1;
    }

    // 4. Redis HyperLogLog Distributed Unique Visitor Counting
    let uniqueVisitorsCount = 0;
    const redisClient = getRedisClient();
    if (redisClient && redisClient.status === 'ready') {
      try {
        const hllKey = `analytics:unique:${todayStr}`;
        await redisClient.pfadd(hllKey, safeIp);
        await redisClient.expire(hllKey, 60 * 86400); // 60 days retention
        uniqueVisitorsCount = await redisClient.pfcount(hllKey);
      } catch (err) {
        logger.warn('[Analytics] Redis HyperLogLog error, using fallback count', err);
      }
    }

    // Fallback when Redis is offline or unavailable: bounded local memory set
    if (!uniqueVisitorsCount) {
      let inMemoryDailySet = dailyUniqueIpsFallback.get(todayStr);
      if (!inMemoryDailySet) {
        dailyUniqueIpsFallback.clear();
        inMemoryDailySet = new Set();
        dailyUniqueIpsFallback.set(todayStr, inMemoryDailySet);
      }
      if (inMemoryDailySet.size < MAX_DAILY_FALLBACK_IPS) {
        inMemoryDailySet.add(safeIp);
      }
      uniqueVisitorsCount = inMemoryDailySet.size;
    }

    // 5. Update Daily Analytics in MongoDB
    // CRITICAL: We NEVER store unbounded raw IP arrays ($addToSet: visitorIps).
    // The document size remains small and constant (~150 bytes), preventing 16MB BSON DoS.
    const updateDoc = {
      $inc: { totalHits: 1 },
    };
    if (uniqueVisitorsCount > 0) {
      updateDoc.$max = { uniqueVisitors: uniqueVisitorsCount };
    }

    await VisitorAnalytics.updateOne(
      { dateStr: todayStr },
      updateDoc,
      { upsert: true }
    );
  } catch (_err) {
    // Non-blocking telemetry
  }
};

function hashCode(str) {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash |= 0;
  }
  return hash;
}

// Regex to identify scanner, crawler and exploit probe paths
const SCANNER_PATH_REGEX = /(\/\.env|\/\.git|\/wp-|\/wordpress|\/phpmyadmin|\/pma|\/admin\.php|\/setup\.php|\/config\.|\/vendor\/|\/actuator\/|\/solr\/|\/autodiscover|\/\.well-known|\.(php|asp|aspx|jsp|cgi|action|xml|bak|swp|yml|yaml|ini|conf|sql|tar|gz|zip)$)/i;

export const trackWebsiteVisitor = (req, res, next) => {
  try {
    const path = (req.path || req.originalUrl || '').toLowerCase();
    const userAgent = (req.headers['user-agent'] || '').toLowerCase();

    // 1. Skip backend API calls
    if (path.startsWith('/api/v1') || path.startsWith('/api/')) {
      return next();
    }

    // 2. Skip static uploaded files & assets
    if (
      path.startsWith('/uploads/') ||
      path.endsWith('.js') ||
      path.endsWith('.css') ||
      path.endsWith('.png') ||
      path.endsWith('.jpg') ||
      path.endsWith('.jpeg') ||
      path.endsWith('.svg') ||
      path.endsWith('.webp') ||
      path.endsWith('.ico') ||
      path.endsWith('.json') ||
      path.endsWith('.map')
    ) {
      return next();
    }

    // 3. Skip system health check & favicon
    if (path === '/health' || path === '/favicon.ico' || path === '/ping') {
      return next();
    }

    // 4. Skip scanner, exploit probes, and invalid non-app paths
    if (SCANNER_PATH_REGEX.test(path)) {
      return next();
    }

    // 5. Skip web crawlers, bots, lighthouse, postman, curl
    if (
      userAgent.includes('bot') ||
      userAgent.includes('crawler') ||
      userAgent.includes('spider') ||
      userAgent.includes('lighthouse') ||
      userAgent.includes('headless') ||
      userAgent.includes('curl') ||
      userAgent.includes('postman')
    ) {
      return next();
    }

    // Use normalized Express client IP
    const ip = getClientIp(req);
    const rawVisitorId = req.headers['x-visitor-id'] || req.cookies?.visitor_id;
    const visitorId = (typeof rawVisitorId === 'string' && /^[a-zA-Z0-9_-]{8,64}$/.test(rawVisitorId))
      ? rawVisitorId
      : undefined;

    // Fire and forget non-blocking background hit logging
    recordVisitorHit({ ip, path, userAgent, visitorId }).catch(() => {});
  } catch (_err) {
    // Non-blocking
  }
  next();
};
