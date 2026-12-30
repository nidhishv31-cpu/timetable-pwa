/* ==========================================================================
   Timetable PWA — Cloudflare Worker Web Push Service
   - Endpoints:
     GET    /api/push/health     -> health check + public VAPID key
     POST   /api/push/subscribe  -> save/update push subscription & alert prefs
     DELETE /api/push/subscribe  -> remove current device subscription
     POST   /api/push/test       -> send immediate test notification
   - Cron Trigger (every 5 min Mon–Sat 08:30–18:25 IST):
     Evaluates schedule.json, friends.json, & calendar.json and pushes due alerts.
   ========================================================================== */

import { buildAes128GcmPushRequest } from './web-push.js';
import { verifyFirebaseIdToken } from './firebase-auth.js';
import { getDueNotifications, getIstParts } from './schedule-engine.js';
import schedule from '../../schedule.json';
import friendsData from '../../friends.json';
import calendar from '../../calendar.json';

const MAX_DEVICES_PER_USER = 5;
const DEDUP_TTL_SECONDS = 48 * 60 * 60;
const VALID_LAB_BATCHES = new Set(['both', 'mon-fpga', 'mon-mw']);

function getAllowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || 'https://nidhishv31-cpu.github.io')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function corsHeaders(request, env) {
  const origin = request.headers.get('Origin') || '';
  const allowed = getAllowedOrigins(env);
  const matched = allowed.includes(origin) ? origin : allowed[0] || '';
  return {
    'Access-Control-Allow-Origin': matched,
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  };
}

function jsonResponse(data, status, request, env) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(request, env)
    }
  });
}

async function hashEndpoint(endpoint) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(endpoint));
  return [...new Uint8Array(digest)]
    .slice(0, 12)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function isValidPushSubscription(sub) {
  if (!sub || typeof sub !== 'object') return false;
  if (typeof sub.endpoint !== 'string' || !sub.endpoint.startsWith('https://') || sub.endpoint.length > 2048) {
    return false;
  }
  if (!sub.keys || typeof sub.keys.p256dh !== 'string' || typeof sub.keys.auth !== 'string') {
    return false;
  }
  if (sub.keys.p256dh.length < 32 || sub.keys.auth.length < 12) return false;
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
    throw new Error('Missing Authorization Bearer token');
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

async function handleSubscribe(request, env) {
  const user = await authenticateRequest(request, env);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    return jsonResponse({ error: 'Invalid JSON body' }, 400, request, env);
  }

  const record = await readUserRecord(env, user.uid);
  if (body.prefs && typeof body.prefs === 'object') {
    record.prefs = sanitizePrefs(body.prefs);
  }

  if (body.subscription) {
    if (!isValidPushSubscription(body.subscription)) {
      return jsonResponse({ error: 'Invalid PushSubscription payload' }, 400, request, env);
    }
    const deviceId = await hashEndpoint(body.subscription.endpoint);
    record.devices[deviceId] = {
      subscription: {
        endpoint: body.subscription.endpoint,
        expirationTime: body.subscription.expirationTime ?? null,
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
  const body = await request.json().catch(() => ({}));
  const record = await readUserRecord(env, user.uid);

  if (body && typeof body.endpoint === 'string' && body.endpoint) {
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

  for (const [deviceId, item] of devices) {
    try {
      const result = await sendWebPush(item.subscription, testNotification, env);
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
    } catch (err) {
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

async function runScheduledTick(env, now = Date.now()) {
  const ist = getIstParts(now);
  let cursor = undefined;
  let usersChecked = 0;
  let pushesSent = 0;

  do {
    const listed = await env.PUSH_KV.list({ prefix: 'sub:', cursor, limit: 100 });
    cursor = listed.list_complete ? undefined : listed.cursor;

    for (const key of listed.keys) {
      const uid = key.name.slice(4);
      const record = await readUserRecord(env, uid);
      usersChecked += 1;

      const deviceEntries = Object.entries(record.devices || {});
      if (deviceEntries.length === 0 || record.prefs.enabled === false) continue;

      const due = getDueNotifications({
        now,
        schedule,
        friendsData,
        calendar,
        prefs: record.prefs,
        windowMin: 5
      });

      if (due.length === 0) continue;

      const dedupKey = `sent:${uid}:${ist.dateKey}`;
      const sentList = (await env.PUSH_KV.get(dedupKey, 'json')) || [];
      const sentSet = new Set(Array.isArray(sentList) ? sentList : []);

      let dedupDirty = false;
      let devicesDirty = false;

      for (const notif of due) {
        if (sentSet.has(notif.eventKey)) continue;

        let anySuccess = false;
        for (const [deviceId, item] of deviceEntries) {
          if (!record.devices[deviceId]) continue;
          try {
            const res = await sendWebPush(item.subscription, notif, env);
            if (res.ok) {
              anySuccess = true;
              pushesSent += 1;
            } else if (res.expired) {
              delete record.devices[deviceId];
              devicesDirty = true;
            }
          } catch {
            // Continue sending to other devices
          }
        }

        if (anySuccess) {
          sentSet.add(notif.eventKey);
          dedupDirty = true;
        }
      }

      if (dedupDirty) {
        await env.PUSH_KV.put(dedupKey, JSON.stringify([...sentSet]), {
          expirationTtl: DEDUP_TTL_SECONDS
        });
      }
      if (devicesDirty) {
        await writeUserRecord(env, uid, record);
      }
    }
  } while (cursor);

  return { usersChecked, pushesSent, dateKey: ist.dateKey };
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
      const msg = err && err.message ? err.message : 'Internal error';
      const isAuthErr =
        /token|jwt|issuer|audience|subject|expired|signature|authorization|signing key/i.test(msg);
      return jsonResponse({ error: msg }, isAuthErr ? 401 : 500, request, env);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduledTick(env, event.scheduledTime || Date.now()));
  }
};
