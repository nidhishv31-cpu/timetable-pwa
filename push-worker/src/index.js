/* ==========================================================================
   Timetable PWA — Cloudflare Worker Web Push Service (Hardened & Scaled)
   - Endpoints:
     GET    /api/push/health     -> health check + public VAPID key
     POST   /api/push/subscribe  -> save/update push subscription & alert prefs
     DELETE /api/push/subscribe  -> remove current device subscription
     POST   /api/push/test       -> rate-limited immediate test notification
   - Cron Trigger (every 5 min Mon–Sat 08:30–18:25 IST):
     Short-circuits on non-class days / off-hours before KV access, then
     evaluates schedule.json, friends.json, & calendar.json in parallel batches.
   ========================================================================== */

import { buildAes128GcmPushRequest, fromBase64Url } from './web-push.js';
import { AuthError, verifyFirebaseIdToken } from './firebase-auth.js';
import { getDueNotifications, getIstParts, resolveActiveDayKey } from './schedule-engine.js';
import schedule from '../../schedule.json';
import friendsData from '../../friends.json';
import calendar from '../../calendar.json';

const MAX_DEVICES_PER_USER = 5;
const MAX_BODY_BYTES = 16 * 1024;
const DEDUP_TTL_SECONDS = 48 * 60 * 60;
const TEST_PUSH_COOLDOWN_MS = 30 * 1000;
const USER_BATCH_SIZE = 5;
const VALID_LAB_BATCHES = new Set(['both', 'mon-fpga', 'mon-mw']);
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const IPV4_LITERAL_RE = /^\d{1,3}(\.\d{1,3}){3}$/;

// Strict allowlist of official Web Push service providers (prevents SSRF)
const ALLOWED_PUSH_EXACT_HOSTS = new Set([
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
  'web.push.apple.com'
]);
const ALLOWED_PUSH_HOST_SUFFIXES = [
  '.push.apple.com',
  '.notify.windows.com',
  '.push.services.mozilla.com'
];

// Fast-path isolate-local rate limit tracker for /api/push/test
const testPushCooldownMap = new Map();

class PayloadTooLargeError extends Error {
  constructor(message = 'Request body too large') {
    super(message);
    this.name = 'PayloadTooLargeError';
    this.status = 413;
  }
}

export function resetTestRateLimitForTests() {
  testPushCooldownMap.clear();
}

function getAllowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || 'https://nidhishv31-cpu.github.io')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = getAllowedOrigins(env);
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  };
  if (origin && allowed.includes(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  } else if (!origin && allowed[0]) {
    headers['Access-Control-Allow-Origin'] = allowed[0];
  }
  return headers;
}

function jsonResponse(data, status, request, env, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...corsHeaders(request, env),
      ...extraHeaders
    }
  });
}

async function readJsonBody(request, { allowEmpty = false } = {}) {
  const contentLength = Number(request.headers.get('Content-Length') || '0');
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    throw new PayloadTooLargeError(`Request body exceeds ${MAX_BODY_BYTES} byte limit`);
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) {
    throw new PayloadTooLargeError(`Request body exceeds ${MAX_BODY_BYTES} byte limit`);
  }
  if (!text.trim()) {
    return allowEmpty ? {} : null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function hashEndpoint(endpoint) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  return [...new Uint8Array(digest)]
    .slice(0, 12)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function isAllowedPushEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length < 16 || endpoint.length > 2048) {
    return false;
  }
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== '443') return false;

  const host = parsed.hostname.toLowerCase();
  if (!host || host.includes(':') || IPV4_LITERAL_RE.test(host)) return false;

  if (ALLOWED_PUSH_EXACT_HOSTS.has(host)) return true;
  return ALLOWED_PUSH_HOST_SUFFIXES.some(
    (suffix) => host.endsWith(suffix) && host.length > suffix.length
  );
}

export function isValidPushSubscription(sub) {
  if (!sub || typeof sub !== 'object' || Array.isArray(sub)) return false;
  if (!isAllowedPushEndpoint(sub.endpoint)) return false;
  if (!sub.keys || typeof sub.keys.p256dh !== 'string' || typeof sub.keys.auth !== 'string') {
    return false;
  }
  const { p256dh, auth } = sub.keys;
  if (p256dh.length < 80 || p256dh.length > 100 || !BASE64URL_RE.test(p256dh)) return false;
  if (auth.length < 20 || auth.length > 32 || !BASE64URL_RE.test(auth)) return false;

  try {
    const pubBytes = fromBase64Url(p256dh);
    const authBytes = fromBase64Url(auth);
    if (pubBytes.length !== 65 || pubBytes[0] !== 0x04) return false;
    if (authBytes.length !== 16) return false;
  } catch {
    return false;
  }

  return true;
}

function sanitizePrefs(raw = {}) {
  const customVenues = {};
  if (raw.customVenues && typeof raw.customVenues === 'object' && !Array.isArray(raw.customVenues)) {
    let count = 0;
    for (const [code, val] of Object.entries(raw.customVenues)) {
      if (count >= 20) break;
      if (/^[A-Z0-9]{2,16}$/.test(code) && typeof val === 'string') {
        const clean = val.replace(/[\u0000-\u001F\u007F]/g, '').trim().slice(0, 48);
        if (clean) {
          customVenues[code] = clean;
          count += 1;
        }
      }
    }
  }

  return {
    enabled: raw.enabled !== false,
    nextClass: raw.nextClass !== false,
    leadMinutes: raw.leadMinutes === 5 ? 5 : 10,
    freeGap: raw.freeGap !== false,
    bothFree: raw.bothFree !== false,
    eodCheckIn: raw.eodCheckIn !== false,
    eodMode: raw.eodMode === 'fixed' ? 'fixed' : 'after-last',
    labBatch: VALID_LAB_BATCHES.has(raw.labBatch) ? raw.labBatch : 'both',
    customVenues
  };
}

function getVapidConfig(env) {
  if (!env.VAPID_PUBLIC_KEY || !env.VAPID_PRIVATE_KEY) {
    throw new Error('VAPID keys are not configured on this worker');
  }
  return {
    subject: env.VAPID_SUBJECT || 'mailto:nidhishv31@gmail.com',
    publicKey: env.VAPID_PUBLIC_KEY,
    privateKey: env.VAPID_PRIVATE_KEY
  };
}

async function sendWebPush(subscription, notification, env) {
  if (!isAllowedPushEndpoint(subscription?.endpoint)) {
    return { ok: false, status: 400, expired: true };
  }
  const vapid = getVapidConfig(env);
  const reqInit = await buildAes128GcmPushRequest(
    {
      title: notification.title,
      body: notification.body,
      url: notification.url || './?tab=today',
      tag: notification.tag || 'timetable-push'
    },
    subscription,
    vapid,
    { ttl: 900, urgency: 'high' }
  );

  const res = await fetch(subscription.endpoint, reqInit);
  return {
    ok: res.ok,
    status: res.status,
    expired: res.status === 404 || res.status === 410
  };
}

async function authenticateRequest(request, env) {
  const authHeader = request.headers.get('Authorization') || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    throw new AuthError('Missing Authorization Bearer token');
  }
  return verifyFirebaseIdToken(match[1].trim(), env.FIREBASE_PROJECT_ID || 'timetable-ece69');
}

async function readUserRecord(env, uid) {
  const raw = await env.PUSH_KV.get(`sub:${uid}`, 'json');
  if (!raw || typeof raw !== 'object') {
    return { devices: {}, prefs: sanitizePrefs({}) };
  }
  return {
    devices: raw.devices && typeof raw.devices === 'object' ? raw.devices : {},
    prefs: sanitizePrefs(raw.prefs || {})
  };
}

async function writeUserRecord(env, uid, record) {
  const deviceIds = Object.keys(record.devices || {});
  if (deviceIds.length === 0) {
    await env.PUSH_KV.delete(`sub:${uid}`);
    return;
  }
  await env.PUSH_KV.put(
    `sub:${uid}`,
    JSON.stringify({
      devices: record.devices,
      prefs: record.prefs,
      updatedAt: Date.now()
    })
  );
}

async function checkTestPushRateLimit(env, uid) {
  const now = Date.now();
  const localLast = testPushCooldownMap.get(uid) || 0;
  if (now - localLast < TEST_PUSH_COOLDOWN_MS) {
    return Math.ceil((TEST_PUSH_COOLDOWN_MS - (now - localLast)) / 1000);
  }

  const kvKey = `rl:test:${uid}`;
  const raw = await env.PUSH_KV.get(kvKey);
  const kvLast = raw ? Number(raw) : 0;
  if (Number.isFinite(kvLast) && now - kvLast < TEST_PUSH_COOLDOWN_MS) {
    testPushCooldownMap.set(uid, kvLast);
    return Math.ceil((TEST_PUSH_COOLDOWN_MS - (now - kvLast)) / 1000);
  }

  if (testPushCooldownMap.size >= 500) testPushCooldownMap.clear();
  testPushCooldownMap.set(uid, now);
  await env.PUSH_KV.put(kvKey, String(now), { expirationTtl: 60 });
  return 0;
}

async function handleSubscribe(request, env) {
  const user = await authenticateRequest(request, env);
  const body = await readJsonBody(request);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ error: 'Invalid JSON body' }, 400, request, env);
  }

  const record = await readUserRecord(env, user.uid);
  if (body.prefs && typeof body.prefs === 'object') {
    record.prefs = sanitizePrefs(body.prefs);
  }

  if (body.subscription) {
    if (!isValidPushSubscription(body.subscription)) {
      return jsonResponse({ error: 'Invalid or unsupported PushSubscription payload' }, 400, request, env);
    }
    const deviceId = await hashEndpoint(body.subscription.endpoint);
    record.devices[deviceId] = {
      subscription: {
        endpoint: body.subscription.endpoint,
        expirationTime:
          typeof body.subscription.expirationTime === 'number'
            ? body.subscription.expirationTime
            : null,
        keys: {
          p256dh: body.subscription.keys.p256dh,
          auth: body.subscription.keys.auth
        }
      },
      addedAt: Date.now()
    };

    // Cap devices per user (evict oldest)
    const entries = Object.entries(record.devices).sort((a, b) => (b[1].addedAt || 0) - (a[1].addedAt || 0));
    record.devices = Object.fromEntries(entries.slice(0, MAX_DEVICES_PER_USER));
  }

  await writeUserRecord(env, user.uid, record);
  return jsonResponse(
    {
      ok: true,
      deviceCount: Object.keys(record.devices).length,
      prefs: record.prefs
    },
    200,
    request,
    env
  );
}

async function handleUnsubscribe(request, env) {
  const user = await authenticateRequest(request, env);
  const body = await readJsonBody(request, { allowEmpty: true });
  const record = await readUserRecord(env, user.uid);

  if (body && typeof body.endpoint === 'string' && body.endpoint && body.endpoint.length <= 2048) {
    const deviceId = await hashEndpoint(body.endpoint);
    delete record.devices[deviceId];
    await writeUserRecord(env, user.uid, record);
  } else {
    await env.PUSH_KV.delete(`sub:${user.uid}`);
  }

  return jsonResponse({ ok: true }, 200, request, env);
}

async function handleTestPush(request, env) {
  const user = await authenticateRequest(request, env);
  const retryAfterSec = await checkTestPushRateLimit(env, user.uid);
  if (retryAfterSec > 0) {
    return jsonResponse(
      { error: `Please wait ${retryAfterSec}s before sending another test push.` },
      429,
      request,
      env,
      { 'Retry-After': String(retryAfterSec) }
    );
  }

  const record = await readUserRecord(env, user.uid);
  const devices = Object.entries(record.devices || {});

  if (devices.length === 0) {
    return jsonResponse(
      { error: 'No push subscription registered for this account yet. Enable push first.' },
      404,
      request,
      env
    );
  }

  const testNotification = {
    title: 'Timetable Push Active',
    body: 'Test delivered! Class, break, Sanjana & EOD alerts will arrive here.',
    url: './?tab=today',
    tag: `test-${Date.now()}`
  };

  let delivered = 0;
  let failed = 0;
  let dirty = false;
  const statuses = [];

  const outcomes = await Promise.allSettled(
    devices.map(async ([deviceId, item]) => {
      const result = await sendWebPush(item.subscription, testNotification, env);
      return { deviceId, result };
    })
  );

  for (const outcome of outcomes) {
    if (outcome.status === 'fulfilled') {
      const { deviceId, result } = outcome.value;
      statuses.push(result.status);
      if (result.ok) {
        delivered += 1;
      } else {
        failed += 1;
        if (result.expired) {
          delete record.devices[deviceId];
          dirty = true;
        }
      }
    } else {
      failed += 1;
      statuses.push(0);
    }
  }

  if (dirty) {
    await writeUserRecord(env, user.uid, record);
  }

  return jsonResponse(
    { ok: delivered > 0, delivered, failed, statuses },
    delivered > 0 ? 200 : 502,
    request,
    env
  );
}

async function processUserTick(env, uid, ist, now) {
  const record = await readUserRecord(env, uid);
  const deviceEntries = Object.entries(record.devices || {});
  if (deviceEntries.length === 0 || record.prefs.enabled === false) {
    return 0;
  }

  const due = getDueNotifications({
    now,
    schedule,
    friendsData,
    calendar,
    prefs: record.prefs,
    windowMin: 5
  });
  if (due.length === 0) return 0;

  const dedupKey = `sent:${uid}:${ist.dateKey}`;
  const sentList = (await env.PUSH_KV.get(dedupKey, 'json')) || [];
  const sentSet = new Set(Array.isArray(sentList) ? sentList : []);

  let dedupDirty = false;
  let devicesDirty = false;
  let sentCount = 0;

  for (const notif of due) {
    if (sentSet.has(notif.eventKey)) continue;

    const activeDevices = deviceEntries.filter(([deviceId]) => Boolean(record.devices[deviceId]));
    const outcomes = await Promise.allSettled(
      activeDevices.map(async ([deviceId, item]) => ({
        deviceId,
        res: await sendWebPush(item.subscription, notif, env)
      }))
    );

    let anySuccess = false;
    for (const outcome of outcomes) {
      if (outcome.status !== 'fulfilled') continue;
      const { deviceId, res } = outcome.value;
      if (res.ok) {
        anySuccess = true;
        sentCount += 1;
      } else if (res.expired) {
        delete record.devices[deviceId];
        devicesDirty = true;
      }
    }

    if (anySuccess) {
      sentSet.add(notif.eventKey);
      dedupDirty = true;
    }
  }

  const writes = [];
  if (dedupDirty) {
    writes.push(
      env.PUSH_KV.put(dedupKey, JSON.stringify([...sentSet]), {
        expirationTtl: DEDUP_TTL_SECONDS
      })
    );
  }
  if (devicesDirty) {
    writes.push(writeUserRecord(env, uid, record));
  }
  if (writes.length > 0) {
    await Promise.all(writes);
  }

  return sentCount;
}

async function runScheduledTick(env, now = Date.now()) {
  const ist = getIstParts(now);

  // Short-circuit before any KV reads on holidays, CIA/fest/exam days, weekends, or off-hours
  const activeDayKey = resolveActiveDayKey(ist, calendar);
  if (!activeDayKey || ist.totalMinutes < 8 * 60 + 25 || ist.totalMinutes > 17 * 60 + 30) {
    return { usersChecked: 0, pushesSent: 0, dateKey: ist.dateKey, skipped: true };
  }

  let cursor = undefined;
  let usersChecked = 0;
  let pushesSent = 0;

  do {
    const listed = await env.PUSH_KV.list({ prefix: 'sub:', cursor, limit: 100 });
    cursor = listed.list_complete ? undefined : listed.cursor;

    const keys = listed.keys || [];
    for (let i = 0; i < keys.length; i += USER_BATCH_SIZE) {
      const batch = keys.slice(i, i + USER_BATCH_SIZE);
      const results = await Promise.allSettled(
        batch.map((key) => processUserTick(env, key.name.slice(4), ist, now))
      );
      usersChecked += batch.length;
      for (const r of results) {
        if (r.status === 'fulfilled') pushesSent += r.value;
      }
    }
  } while (cursor);

  return { usersChecked, pushesSent, dateKey: ist.dateKey, skipped: false };
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    const url = new URL(request.url);

    try {
      if (url.pathname === '/api/push/health' && request.method === 'GET') {
        return jsonResponse(
          {
            ok: true,
            configured: Boolean(env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY),
            vapidPublicKey: env.VAPID_PUBLIC_KEY || ''
          },
          200,
          request,
          env
        );
      }

      if (url.pathname === '/api/push/subscribe' && request.method === 'POST') {
        return await handleSubscribe(request, env);
      }

      if (url.pathname === '/api/push/subscribe' && request.method === 'DELETE') {
        return await handleUnsubscribe(request, env);
      }

      if (url.pathname === '/api/push/test' && request.method === 'POST') {
        return await handleTestPush(request, env);
      }

      return jsonResponse({ error: 'Not found' }, 404, request, env);
    } catch (err) {
      if (err instanceof AuthError) {
        return jsonResponse({ error: err.message }, 401, request, env);
      }
      if (err instanceof PayloadTooLargeError) {
        return jsonResponse({ error: err.message }, 413, request, env);
      }
      console.error('Push worker internal error:', err);
      return jsonResponse({ error: 'Internal server error' }, 500, request, env);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduledTick(env, event.scheduledTime || Date.now()));
  }
};
