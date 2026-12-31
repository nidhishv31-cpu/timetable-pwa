import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

// Support Wrangler-style bare JSON imports under native Node ESM tests
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.json')) {
      const text = readFileSync(fileURLToPath(url), 'utf8');
      return { format: 'module', shortCircuit: true, source: `export default ${text};` };
    }
    return nextLoad(url, context);
  }
});

const { default: worker, isAllowedPushEndpoint, isValidPushSubscription, resetTestRateLimitForTests } =
  await import('../src/index.js');
const { AuthError, resetJwksCache, verifyFirebaseIdToken } = await import('../src/firebase-auth.js');
const { buildVapidAuthorization, clearVapidCache, toBase64Url } = await import('../src/web-push.js');

test('isAllowedPushEndpoint enforces Web Push provider allowlist and blocks SSRF targets', () => {
  // Official providers allowed
  assert.equal(isAllowedPushEndpoint('https://web.push.apple.com/QTestEndpoint12345'), true);
  assert.equal(isAllowedPushEndpoint('https://fcm.googleapis.com/fcm/send/abc12345'), true);
  assert.equal(isAllowedPushEndpoint('https://updates.push.services.mozilla.com/wpush/v2/xyz'), true);
  assert.equal(isAllowedPushEndpoint('https://wns2-bl2p.notify.windows.com/w/?token=123'), true);

  // SSRF / arbitrary targets blocked
  assert.equal(isAllowedPushEndpoint('https://evil.example.com/hook'), false);
  assert.equal(isAllowedPushEndpoint('https://169.254.169.254/latest/meta-data/'), false);
  assert.equal(isAllowedPushEndpoint('https://[::1]/internal'), false);
  assert.equal(isAllowedPushEndpoint('http://fcm.googleapis.com/fcm/send/abc'), false);
  assert.equal(isAllowedPushEndpoint('https://fcm.googleapis.com:8443/fcm/send/abc'), false);
  assert.equal(isAllowedPushEndpoint('https://user:pass@fcm.googleapis.com/fcm/send/abc'), false);
  assert.equal(isAllowedPushEndpoint('https://fcm.googleapis.com.evil.com/fcm/send/abc'), false);
});

test('isValidPushSubscription validates exact P-256 public key (65 bytes) and auth secret (16 bytes)', async () => {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const p256dh = toBase64Url(await crypto.subtle.exportKey('raw', kp.publicKey));
  const auth = toBase64Url(crypto.getRandomValues(new Uint8Array(16)));

  assert.equal(
    isValidPushSubscription({
      endpoint: 'https://fcm.googleapis.com/fcm/send/valid-token',
      keys: { p256dh, auth }
    }),
    true
  );

  // Reject oversized keys (KV bloat protection)
  assert.equal(
    isValidPushSubscription({
      endpoint: 'https://fcm.googleapis.com/fcm/send/valid-token',
      keys: { p256dh: 'A'.repeat(500), auth }
    }),
    false
  );

  // Reject wrong decoded key length
  assert.equal(
    isValidPushSubscription({
      endpoint: 'https://fcm.googleapis.com/fcm/send/valid-token',
      keys: { p256dh: toBase64Url(new Uint8Array(32)), auth }
    }),
    false
  );
});

test('malformed JWTs return HTTP 401 (never 500) and JWKS forceRefresh respects 60s cooldown', async () => {
  resetJwksCache();
  let jwkFetches = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('googleapis.com/service_accounts/v1/jwk')) {
      jwkFetches += 1;
      return new Response(JSON.stringify({ keys: [{ kid: 'known-kid', kty: 'RSA', n: 'abc', e: 'AQAB' }] }), {
        status: 200,
        headers: { 'cache-control': 'public, max-age=3600' }
      });
    }
    return new Response('', { status: 200 });
  };

  try {
    const env = { ALLOWED_ORIGINS: 'https://nidhishv31-cpu.github.io', FIREBASE_PROJECT_ID: 'timetable-ece69' };

    // 1. Malformed base64 JWT must return 401 + nosniff
    const badRes = await worker.fetch(
      new Request('https://worker.test/api/push/test', {
        method: 'POST',
        headers: { Authorization: 'Bearer !!!.@@@.###', Origin: 'https://nidhishv31-cpu.github.io' }
      }),
      env
    );
    assert.equal(badRes.status, 401);
    assert.equal(badRes.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.equal(badRes.headers.get('Access-Control-Allow-Origin'), 'https://nidhishv31-cpu.github.io');

    // 2. Disallowed origin must not receive Access-Control-Allow-Origin
    const badOriginRes = await worker.fetch(
      new Request('https://worker.test/api/push/health', {
        method: 'GET',
        headers: { Origin: 'https://evil.example.com' }
      }),
      env
    );
    assert.equal(badOriginRes.headers.get('Access-Control-Allow-Origin'), null);

    // 3. 10 forged JWTs with random kids must NOT trigger 10 outbound Google JWK fetches
    const nowSec = Math.floor(Date.now() / 1000);
    const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    const payloadB64 = b64u({
      aud: 'timetable-ece69',
      iss: 'https://securetoken.google.com/timetable-ece69',
      sub: 'attacker',
      exp: nowSec + 3600,
      iat: nowSec - 10,
      auth_time: nowSec - 10
    });
    for (let i = 0; i < 10; i += 1) {
      const hdrB64 = b64u({ alg: 'RS256', kid: `forged-kid-${i}` });
      await assert.rejects(
        () => verifyFirebaseIdToken(`${hdrB64}.${payloadB64}.AAAA`, 'timetable-ece69'),
        AuthError
      );
    }
    assert.ok(jwkFetches <= 2, `Expected <= 2 JWK fetches due to cooldown, got ${jwkFetches}`);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('cron short-circuits on holidays and off-hours with zero KV operations', async () => {
  let kvCalls = 0;
  const env = {
    PUSH_KV: {
      async list() {
        kvCalls += 1;
        return { keys: [], list_complete: true };
      },
      async get() {
        kvCalls += 1;
        return null;
      }
    }
  };

  let waitPromise;
  const ctx = { waitUntil: (p) => { waitPromise = p; } };

  // Pongal holiday (2027-01-15 08:35 IST)
  await worker.scheduled({ scheduledTime: Date.UTC(2027, 0, 15, 3, 5, 0) }, env, ctx);
  await waitPromise;
  assert.equal(kvCalls, 0);

  // Exam day (2027-04-29 08:35 IST)
  await worker.scheduled({ scheduledTime: Date.UTC(2027, 3, 29, 3, 5, 0) }, env, ctx);
  await waitPromise;
  assert.equal(kvCalls, 0);

  // Working day off-hours (2027-01-04 18:10 IST)
  await worker.scheduled({ scheduledTime: Date.UTC(2027, 0, 4, 12, 40, 0) }, env, ctx);
  await waitPromise;
  assert.equal(kvCalls, 0);
});

test('VAPID Authorization header is cached per push-service origin', async () => {
  clearVapidCache();
  const vapidPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const vapid = {
    subject: 'mailto:test@example.com',
    publicKey: toBase64Url(await crypto.subtle.exportKey('raw', vapidPair.publicKey)),
    privateKey: (await crypto.subtle.exportKey('jwk', vapidPair.privateKey)).d
  };

  const h1 = await buildVapidAuthorization('https://fcm.googleapis.com/fcm/send/a', vapid);
  const h2 = await buildVapidAuthorization('https://fcm.googleapis.com/fcm/send/b', vapid);
  const h3 = await buildVapidAuthorization('https://web.push.apple.com/c', vapid);

  assert.equal(h1, h2, 'Same origin should reuse cached VAPID Authorization header');
  assert.notEqual(h1, h3, 'Different push-service origin must sign distinct aud header');
});

test('oversized request body returns HTTP 413 and test push rate limit resets cleanly', async () => {
  resetTestRateLimitForTests();
  const origFetch = globalThis.fetch;
  // Generate valid RS256 keypair to pass auth and hit body-size & rate-limit checks
  const rsa = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify']
  );
  const pubJwk = await crypto.subtle.exportKey('jwk', rsa.publicKey);
  pubJwk.kid = 'test-rsa-kid';

  const nowSec = Math.floor(Date.now() / 1000);
  const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const headerB64 = b64u({ alg: 'RS256', kid: 'test-rsa-kid' });
  const payloadB64 = b64u({
    aud: 'timetable-ece69',
    iss: 'https://securetoken.google.com/timetable-ece69',
    sub: 'test-user-1',
    email: 'test@example.com',
    exp: nowSec + 3600,
    iat: nowSec - 10,
    auth_time: nowSec - 10
  });
  const sig = new Uint8Array(
    await crypto.subtle.sign('RSASSA-PKCS1-v1_5', rsa.privateKey, new TextEncoder().encode(`${headerB64}.${payloadB64}`))
  );
  const validJwt = `${headerB64}.${payloadB64}.${toBase64Url(sig)}`;

  resetJwksCache();
  globalThis.fetch = async (url) => {
    if (String(url).includes('googleapis.com/service_accounts/v1/jwk')) {
      return new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200 });
    }
    return new Response('', { status: 201 });
  };

  const kv = new Map();
  const env = {
    ALLOWED_ORIGINS: 'https://nidhishv31-cpu.github.io',
    FIREBASE_PROJECT_ID: 'timetable-ece69',
    PUSH_KV: {
      async get(k, t) {
        const v = kv.get(k);
        if (!v) return null;
        return t === 'json' ? JSON.parse(v) : v;
      },
      async put(k, v) { kv.set(k, v); },
      async delete(k) { kv.delete(k); }
    }
  };

  try {
    // Oversized body (> 16 KB) -> 413
    const bigRes = await worker.fetch(
      new Request('https://worker.test/api/push/subscribe', {
        method: 'POST',
        headers: { Authorization: `Bearer ${validJwt}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ junk: 'X'.repeat(20000) })
      }),
      env
    );
    assert.equal(bigRes.status, 413);

    // Rate-limit on /api/push/test: 1st call passes rate limit (404 no devices), 2nd immediate call -> 429
    const firstTest = await worker.fetch(
      new Request('https://worker.test/api/push/test', {
        method: 'POST',
        headers: { Authorization: `Bearer ${validJwt}` }
      }),
      env
    );
    assert.equal(firstTest.status, 404);

    const secondTest = await worker.fetch(
      new Request('https://worker.test/api/push/test', {
        method: 'POST',
        headers: { Authorization: `Bearer ${validJwt}` }
      }),
      env
    );
    assert.equal(secondTest.status, 429);
    assert.ok(Number(secondTest.headers.get('Retry-After')) > 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});
