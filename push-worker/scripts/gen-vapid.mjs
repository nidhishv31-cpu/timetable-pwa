#!/usr/bin/env node
/**
 * Generates an RFC 8292 P-256 VAPID keypair (base64url raw public key + JWK/PKCS8 private key)
 * for Cloudflare Workers Web Push. Never commit the private key!
 */
import { webcrypto } from 'node:crypto';

function toBase64Url(bytes) {
  return Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

const keyPair = await webcrypto.subtle.generateKey(
  { name: 'ECDSA', namedCurve: 'P-256' },
  true,
  ['sign', 'verify']
);

const rawPub = await webcrypto.subtle.exportKey('raw', keyPair.publicKey);
const jwkPriv = await webcrypto.subtle.exportKey('jwk', keyPair.privateKey);

console.log('VAPID_PUBLIC_KEY=' + toBase64Url(rawPub));
console.log('VAPID_PRIVATE_KEY=' + jwkPriv.d);
