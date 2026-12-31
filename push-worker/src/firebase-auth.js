/* ==========================================================================
   Firebase ID Token Verifier for Cloudflare Workers (Web Crypto RS256)
   Verifies tokens issued by Firebase Auth for FIREBASE_PROJECT_ID without
   requiring any Google Cloud service account secrets.
   ========================================================================== */

const FIREBASE_JWK_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const JWKS_REFRESH_COOLDOWN_MS = 60 * 1000;
const MAX_TOKEN_LENGTH = 8192;

let cachedJwks = null;
let cachedJwksExpiresAt = 0;
let lastForceRefreshAt = 0;

export class AuthError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AuthError';
    this.status = 401;
  }
}

export function resetJwksCache() {
  cachedJwks = null;
  cachedJwksExpiresAt = 0;
  lastForceRefreshAt = 0;
}

function base64UrlToBytes(input) {
  if (typeof input !== 'string' || !/^[A-Za-z0-9_-]+$/.test(input)) {
    throw new AuthError('Malformed JWT encoding');
  }
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLen);
  let binary;
  try {
    binary = atob(padded);
  } catch {
    throw new AuthError('Malformed JWT base64');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeJwtPart(segment) {
  const bytes = base64UrlToBytes(segment);
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new AuthError('Malformed JWT JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AuthError('Malformed JWT payload');
  }
  return parsed;
}

async function fetchJwks(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedJwks && now < cachedJwksExpiresAt) {
    return cachedJwks;
  }
  if (forceRefresh && cachedJwks && now - lastForceRefreshAt < JWKS_REFRESH_COOLDOWN_MS) {
    return cachedJwks;
  }
  if (forceRefresh) {
    lastForceRefreshAt = now;
  }

  const res = await fetch(FIREBASE_JWK_URL, {
    cf: { cacheTtl: 3600, cacheEverything: true }
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch Firebase JWKs (${res.status})`);
  }

  const body = await res.json();
  if (!body || !Array.isArray(body.keys)) {
    throw new Error('Malformed Firebase JWK response');
  }

  const cc = res.headers.get('cache-control') || '';
  const match = cc.match(/max-age=(\d+)/i);
  const maxAgeSec = match ? Math.min(Math.max(Number(match[1]), 300), 21600) : 3600;

  cachedJwks = new Map(body.keys.map((k) => [k.kid, k]));
  cachedJwksExpiresAt = now + maxAgeSec * 1000;
  return cachedJwks;
}

/**
 * Verifies a Firebase Auth ID token and returns { uid, email }.
 * Throws AuthError (401) on any invalid signature, expired token, malformed JWT,
 * or mismatched project.
 */
export async function verifyFirebaseIdToken(token, projectId) {
  if (typeof token !== 'string' || !token || token.length > MAX_TOKEN_LENGTH) {
    throw new AuthError('Missing or oversized Firebase ID token');
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new AuthError('Malformed JWT');
  }

  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeJwtPart(headerB64);
  const payload = decodeJwtPart(payloadB64);

  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid || header.kid.length > 128) {
    throw new AuthError('Unsupported JWT algorithm or missing kid');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const expectedIssuer = `https://securetoken.google.com/${projectId}`;

  if (payload.aud !== projectId) {
    throw new AuthError('Invalid token audience');
  }
  if (payload.iss !== expectedIssuer) {
    throw new AuthError('Invalid token issuer');
  }
  if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 128) {
    throw new AuthError('Invalid token subject');
  }
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec - 30) {
    throw new AuthError('Token expired');
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) {
    throw new AuthError('Token issued in the future');
  }
  if (
    payload.auth_time !== undefined &&
    (typeof payload.auth_time !== 'number' || payload.auth_time > nowSec + 300)
  ) {
    throw new AuthError('Invalid token auth_time');
  }

  let jwks = await fetchJwks(false);
  let jwk = jwks.get(header.kid);
  if (!jwk) {
    jwks = await fetchJwks(true);
    jwk = jwks.get(header.kid);
  }
  if (!jwk) {
    throw new AuthError('Unknown signing key id');
  }

  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  );

  const signingInput = new TextEncoder().encode(`${headerB64}.${payloadB64}`);
  const signature = base64UrlToBytes(sigB64);
  const valid = await crypto.subtle.verify(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    signature,
    signingInput
  );

  if (!valid) {
    throw new AuthError('Invalid token signature');
  }

  return {
    uid: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : ''
  };
}
