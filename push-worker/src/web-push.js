/* ==========================================================================
   RFC 8291 (aes128gcm) + RFC 8292 (VAPID ES256) Web Push for Cloudflare Workers
   Zero dependencies — 100% Web Crypto API, fully compatible with:
   - Apple Push Service (web.push.apple.com / iOS Safari Home Screen PWAs)
   - Firebase Cloud Messaging (fcm.googleapis.com)
   - Mozilla Autopush
   ========================================================================== */

const encoder = new TextEncoder();
const VAPID_JWT_LIFETIME_SEC = 12 * 3600;
const VAPID_CACHE_TTL_MS = 10 * 3600 * 1000;

// Isolate-scoped caches to avoid re-importing JWK and re-signing ECDSA per device
const vapidKeyCache = new Map();
const vapidAuthCache = new Map();

export function clearVapidCache() {
  vapidKeyCache.clear();
  vapidAuthCache.clear();
}

export function toBase64Url(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < arr.length; i += 1) {
    binary += String.fromCharCode(arr[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function fromBase64Url(str) {
  const normalized = str.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  const binary = atob(normalized + '='.repeat(padLen));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function concatBytes(...arrays) {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

async function hmacSha256(keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey(
    'raw',
    keyBytes,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, dataBytes));
}

async function hkdfExtract(salt, ikm) {
  return hmacSha256(salt, ikm);
}

async function hkdfExpand(prk, info, length) {
  // For length <= 32, a single HMAC block T(1) = HMAC(PRK, info || 0x01) suffices
  const input = concatBytes(info, new Uint8Array([1]));
  const block = await hmacSha256(prk, input);
  return block.slice(0, length);
}

async function getVapidSigningKey(publicKey, privateKey) {
  const cacheKey = `${publicKey}:${privateKey}`;
  const cached = vapidKeyCache.get(cacheKey);
  if (cached) return cached;

  const pubBytes = fromBase64Url(publicKey);
  if (pubBytes.length !== 65 || pubBytes[0] !== 0x04) {
    throw new Error('VAPID_PUBLIC_KEY must be an uncompressed 65-byte P-256 key');
  }

  const x = toBase64Url(pubBytes.slice(1, 33));
  const y = toBase64Url(pubBytes.slice(33, 65));

  const signingKey = await crypto.subtle.importKey(
    'jwk',
    {
      kty: 'EC',
      crv: 'P-256',
      x,
      y,
      d: privateKey,
      ext: true
    },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign']
  );

  if (vapidKeyCache.size >= 8) vapidKeyCache.clear();
  vapidKeyCache.set(cacheKey, signingKey);
  return signingKey;
}

/**
 * Builds an RFC 8292 VAPID Authorization header (`vapid t=<jwt>, k=<pub>`).
 * Caches imported signing keys and signed headers per push-service origin (`aud`).
 */
export async function buildVapidAuthorization(endpoint, { subject, publicKey, privateKey }) {
  const aud = new URL(endpoint).origin;
  const authKey = `${aud}|${subject}|${publicKey}|${privateKey}`;
  const now = Date.now();
  const cachedAuth = vapidAuthCache.get(authKey);
  if (cachedAuth && now < cachedAuth.expiresAt) {
    return cachedAuth.header;
  }

  const signingKey = await getVapidSigningKey(publicKey, privateKey);
  const exp = Math.floor(now / 1000) + VAPID_JWT_LIFETIME_SEC;
  const headerB64 = toBase64Url(encoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payloadB64 = toBase64Url(encoder.encode(JSON.stringify({ aud, exp, sub: subject })));
  const signingInput = encoder.encode(`${headerB64}.${payloadB64}`);

  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signingKey, signingInput)
  );
  const jwt = `${headerB64}.${payloadB64}.${toBase64Url(signature)}`;
  const header = `vapid t=${jwt}, k=${publicKey}`;

  if (vapidAuthCache.size >= 32) vapidAuthCache.clear();
  vapidAuthCache.set(authKey, { header, expiresAt: now + VAPID_CACHE_TTL_MS });
  return header;
}

/**
 * Encrypts a JSON/text payload using RFC 8291 `aes128gcm` content encoding.
 */
export async function encryptAes128Gcm(plaintext, subscription) {
  const uaPublicBytes = fromBase64Url(subscription.keys.p256dh);
  const authSecret = fromBase64Url(subscription.keys.auth);

  if (uaPublicBytes.length !== 65 || uaPublicBytes[0] !== 0x04) {
    throw new Error('Invalid subscription p256dh key');
  }
  if (authSecret.length !== 16) {
    throw new Error('Invalid subscription auth secret');
  }

  const uaPublicKey = await crypto.subtle.importKey(
    'raw',
    uaPublicBytes,
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );

  const asKeyPair = await crypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits']
  );
  const asPublicBytes = new Uint8Array(await crypto.subtle.exportKey('raw', asKeyPair.publicKey));

  const ecdhSecret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: 'ECDH', public: uaPublicKey }, asKeyPair.privateKey, 256)
  );

  const salt = crypto.getRandomValues(new Uint8Array(16));

  // RFC 8291 Section 3.3: IKM = HKDF(salt=auth_secret, IKM=ecdh_secret, info="WebPush: info\0" || ua_pub || as_pub, 32)
  const prkKey = await hkdfExtract(authSecret, ecdhSecret);
  const keyInfo = concatBytes(encoder.encode('WebPush: info\0'), uaPublicBytes, asPublicBytes);
  const ikm = await hkdfExpand(prkKey, keyInfo, 32);

  // RFC 8291 Section 3.4: CEK (16 bytes) & NONCE (12 bytes)
  const prk = await hkdfExtract(salt, ikm);
  const cek = await hkdfExpand(prk, encoder.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdfExpand(prk, encoder.encode('Content-Encoding: nonce\0'), 12);

  const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  const payloadBytes =
    typeof plaintext === 'string' ? encoder.encode(plaintext) : new Uint8Array(plaintext);
  const padded = concatBytes(payloadBytes, new Uint8Array([0x02]));

  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, padded)
  );

  // RFC 8188 coding header: salt (16) || rs (4, BE) || idlen (1 = 65) || keyid (as_pub, 65)
  const header = new Uint8Array(16 + 4 + 1 + asPublicBytes.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, 4096, false);
  header[20] = asPublicBytes.length;
  header.set(asPublicBytes, 21);

  return concatBytes(header, ciphertext);
}

/**
 * Builds a complete `fetch()` request init object for RFC 8291 + RFC 8292 Web Push.
 */
export async function buildAes128GcmPushRequest(data, subscription, vapid, options = {}) {
  const jsonText = typeof data === 'string' ? data : JSON.stringify(data);
  const [body, authorization] = await Promise.all([
    encryptAes128Gcm(jsonText, subscription),
    buildVapidAuthorization(subscription.endpoint, vapid)
  ]);

  return {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(body.byteLength),
      TTL: String(options.ttl ?? 900),
      Urgency: options.urgency || 'high'
    },
    body
  };
}
