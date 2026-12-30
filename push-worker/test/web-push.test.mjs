import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildAes128GcmPushRequest,
  fromBase64Url,
  toBase64Url
} from '../src/web-push.js';

async function hmac(keyBytes, data) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, data));
}

async function decryptAes128Gcm(body, uaKeyPair, authSecret) {
  const salt = body.slice(0, 16);
  const rs = new DataView(body.buffer, body.byteOffset + 16, 4).getUint32(0, false);
  assert.equal(rs, 4096);
  const idlen = body[20];
  assert.equal(idlen, 65);
  const asPubBytes = body.slice(21, 21 + idlen);
  const ciphertext = body.slice(21 + idlen);

  const uaPubBytes = new Uint8Array(await crypto.subtle.exportKey('raw', uaKeyPair.publicKey));
  const asPubKey = await crypto.subtle.importKey('raw', asPubBytes, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: asPubKey }, uaKeyPair.privateKey, 256));

  const enc = new TextEncoder();
  const prkKey = await hmac(authSecret, shared);
  const keyInfo = new Uint8Array(14 + 65 + 65 + 1);
  keyInfo.set(enc.encode('WebPush: info\0'), 0);
  keyInfo.set(uaPubBytes, 14);
  keyInfo.set(asPubBytes, 79);
  keyInfo[144] = 1;
  const ikm = await hmac(prkKey, keyInfo);

  const prk = await hmac(salt, ikm);
  const cekInfo = new Uint8Array(29);
  cekInfo.set(enc.encode('Content-Encoding: aes128gcm\0'), 0);
  cekInfo[28] = 1;
  const cek = (await hmac(prk, cekInfo)).slice(0, 16);

  const nonceInfo = new Uint8Array(25);
  nonceInfo.set(enc.encode('Content-Encoding: nonce\0'), 0);
  nonceInfo[24] = 1;
  const nonce = (await hmac(prk, nonceInfo)).slice(0, 12);

  const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['decrypt']);
  const decrypted = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, aesKey, ciphertext));
  assert.equal(decrypted[decrypted.length - 1], 0x02);
  return new TextDecoder().decode(decrypted.slice(0, -1));
}

test('RFC 8291 aes128gcm encrypt + decrypt round-trip and RFC 8292 VAPID ES256 signature', async () => {
  const vapidPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const vapidPublicKey = toBase64Url(await crypto.subtle.exportKey('raw', vapidPair.publicKey));
  const vapidPrivateKey = (await crypto.subtle.exportKey('jwk', vapidPair.privateKey)).d;

  const uaPair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const p256dh = toBase64Url(await crypto.subtle.exportKey('raw', uaPair.publicKey));
  const authSecret = crypto.getRandomValues(new Uint8Array(16));
  const auth = toBase64Url(authSecret);

  const message = {
    title: 'VLSI in 10 min',
    body: 'VV214 · 11:00 AM – 12:00 PM',
    url: './?tab=today',
    tag: 'test'
  };

  const req = await buildAes128GcmPushRequest(
    message,
    { endpoint: 'https://web.push.apple.com/QTestEndpoint', keys: { p256dh, auth } },
    { subject: 'mailto:nidhishv31@gmail.com', publicKey: vapidPublicKey, privateKey: vapidPrivateKey }
  );

  assert.equal(req.method, 'POST');
  assert.equal(req.headers['Content-Encoding'], 'aes128gcm');
  assert.match(req.headers.Authorization, /^vapid t=[^. ]+\.[^. ]+\.[^. ]+, k=/);

  // Verify VAPID ES256 JWT signature
  const jwt = req.headers.Authorization.match(/^vapid t=([^,]+),/)[1];
  const [h, p, s] = jwt.split('.');
  const validSig = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    vapidPair.publicKey,
    fromBase64Url(s),
    new TextEncoder().encode(`${h}.${p}`)
  );
  assert.equal(validSig, true);

  // Verify RFC 8291 decryption recovers exact JSON payload
  const decryptedText = await decryptAes128Gcm(req.body, uaPair, authSecret);
  assert.deepEqual(JSON.parse(decryptedText), message);
});
