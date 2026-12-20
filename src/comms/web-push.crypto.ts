import { createECDH, createHmac, createCipheriv, createPrivateKey, sign, randomBytes, type KeyObject } from 'node:crypto';

/**
 * Web Push message encryption (RFC 8291, `aes128gcm` content coding of RFC 8188) and VAPID (RFC 8292), with node:crypto only.
 * Pure functions: the caller supplies keys; tests pass the RFC 8291 fixed keys and salt to reproduce its example byte for byte.
 */
export const b64u = {
  enc: (b: Buffer | Uint8Array): string => Buffer.from(b).toString('base64url'),
  dec: (s: string): Buffer => Buffer.from(s.replace(/=+$/, ''), 'base64url'),
};
const hmac = (key: Buffer, data: Buffer): Buffer => createHmac('sha256', key).update(data).digest();

export interface EncryptInput {
  plaintext: Buffer;
  /** The browser's p256dh key: uncompressed P-256 point, 65 bytes. */
  uaPublic: Buffer;
  /** The browser's auth secret, 16 bytes. */
  authSecret: Buffer;
  /** Tests only: fixed application-server ECDH private key (32 bytes) and salt (16 bytes). Production draws both at random per message. */
  asPrivate?: Buffer;
  salt?: Buffer;
  /** Record size (RFC 8188); the whole message must fit one record. Default 4096. */
  recordSize?: number;
}

/** Encrypts one Web Push message: header (salt, rs, keyid = application-server public key) followed by the single AES-128-GCM record. */
export function encryptWebPush(i: EncryptInput): Buffer {
  if (i.uaPublic.length !== 65 || i.uaPublic[0] !== 0x04) throw new Error('WEBPUSH_BAD_P256DH');
  if (i.authSecret.length !== 16) throw new Error('WEBPUSH_BAD_AUTH');
  const rs = i.recordSize ?? 4096;
  if (i.plaintext.length + 1 + 16 > rs) throw new Error('WEBPUSH_PAYLOAD_TOO_LARGE');
  const ecdh = createECDH('prime256v1');
  if (i.asPrivate) ecdh.setPrivateKey(i.asPrivate); else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const salt = i.salt ?? randomBytes(16);
  const ecdhSecret = ecdh.computeSecret(i.uaPublic);
  // RFC 8291 section 3.4: key combination with the auth secret
  const prkKey = hmac(i.authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'latin1'), i.uaPublic, asPublic, Buffer.from([1])]);
  const ikm = hmac(prkKey, keyInfo);
  // RFC 8188 section 2.2: content-encryption key and nonce
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: aes128gcm\0', 'latin1'), Buffer.from([1])])).subarray(0, 16);
  const nonce = hmac(prk, Buffer.concat([Buffer.from('Content-Encoding: nonce\0', 'latin1'), Buffer.from([1])])).subarray(0, 12);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const record = Buffer.concat([cipher.update(Buffer.concat([i.plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]); // 0x02: last-record delimiter, no padding
  const header = Buffer.alloc(16 + 4 + 1);
  salt.copy(header, 0); header.writeUInt32BE(rs, 16); header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, record]);
}

/** P-256 private key object from the raw 32-byte VAPID private key and its 65-byte public key (both base64url, as web-push tooling prints them). */
export function vapidKey(publicKeyB64u: string, privateKeyB64u: string): KeyObject {
  const pub = b64u.dec(publicKeyB64u); const d = b64u.dec(privateKeyB64u);
  if (pub.length !== 65 || pub[0] !== 0x04 || d.length !== 32) throw new Error('VAPID_BAD_KEY');
  return createPrivateKey({ key: { kty: 'EC', crv: 'P-256', x: b64u.enc(pub.subarray(1, 33)), y: b64u.enc(pub.subarray(33)), d: b64u.enc(d) }, format: 'jwk' });
}

/**
 * RFC 8292 Authorization header: `vapid t=<ES256 JWT>, k=<public key>`. `aud` is the push service origin, `exp` at most 24 h ahead (default 12 h),
 * `sub` a mailto: or https: contact for the push service operator.
 */
export function vapidAuthorization(i: { endpoint: string; subject: string; publicKey: string; privateKey: KeyObject; nowSeconds?: number; ttlSeconds?: number }): string {
  if (!/^(mailto:|https:\/\/)/.test(i.subject)) throw new Error('VAPID_BAD_SUBJECT');
  const now = i.nowSeconds ?? Math.floor(Date.now() / 1000);
  const exp = now + Math.min(i.ttlSeconds ?? 12 * 3600, 24 * 3600);
  const enc = (o: unknown) => b64u.enc(Buffer.from(JSON.stringify(o)));
  const unsigned = `${enc({ typ: 'JWT', alg: 'ES256' })}.${enc({ aud: new URL(i.endpoint).origin, exp, sub: i.subject })}`;
  const sig = sign('sha256', Buffer.from(unsigned), { key: i.privateKey, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${b64u.enc(sig)}, k=${i.publicKey}`;
}
