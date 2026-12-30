/* ==========================================================================
   Firebase ID Token Verifier for Cloudflare Workers (Web Crypto RS256)
   Verifies tokens issued by Firebase Auth for FIREBASE_PROJECT_ID without
   requiring any Google Cloud service account secrets.
   ========================================================================== */

const FIREBASE_JWK_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

let cachedJwks = null;
let cachedJwksExpiresAt = 0;

function base64UrlToBytes(input) {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (normalized.length % 4)) % 4;
  const padded = normalized + '='.repeat(padLen);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function decodeJwtPart(segment) {
  const bytes = base64UrlToBytes(segment);
  return JSON.parse(new TextDecoder().decode(bytes));
}

async function fetchJwks(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedJwks && now < cachedJwksExpiresAt) {
    return cachedJwks;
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
 * Throws on any invalid signature, expired token, or mismatched project.
 */
export async function verifyFirebaseIdToken(token, projectId) {
  if (typeof token !== 'string' || !token) {
    throw new Error('Missing Firebase ID token');
  }
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed JWT');
  }

  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeJwtPart(headerB64);
  const payload = decodeJwtPart(payloadB64);

  if (header.alg !== 'RS256' || typeof header.kid !== 'string' || !header.kid) {
    throw new Error('Unsupported JWT algorithm or missing kid');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const expectedIssuer = `https://securetoken.google.com/${projectId}`;

  if (payload.aud !== projectId) {
    throw new Error('Invalid token audience');
  }
  if (payload.iss !== expectedIssuer) {
    throw new Error('Invalid token issuer');
  }
  if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 128) {
    throw new Error('Invalid token subject');
  }
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec - 30) {
    throw new Error('Token expired');
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) {
    throw new Error('Token issued in the future');
  }

  let jwks = await fetchJwks(false);
  let jwk = jwks.get(header.kid);
  if (!jwk) {
    jwks = await fetchJwks(true);
    jwk = jwks.get(header.kid);
  }
  if (!jwk) {
    throw new Error('Unknown signing key id');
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
    throw new Error('Invalid token signature');
  }

  return {
    uid: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : ''
  };
}
