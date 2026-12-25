import { createHash, createHmac, randomBytes as nodeRandomBytes, timingSafeEqual } from 'node:crypto';

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz'; // Crockford base32, lower case
export type RandomBytes = (n: number) => Buffer;
export const defaultRandomBytes: RandomBytes = (n) => nodeRandomBytes(n);

function base32(bytes: Uint8Array): string {
  let out = ''; let acc = 0; let bits = 0;
  for (const b of bytes) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { out += ALPHABET[(acc >>> (bits - 5)) & 31]; bits -= 5; } acc &= (1 << bits) - 1; }
  if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 31];
  return out;
}

/** Opaque revocable pass reference: 128 random bits. It carries no name, initials, tenant, template or time. */
export const REF_RE = /^kq2_[0-9a-hjkmnp-tv-z]{26}$/;
/** Passport registry handles admitted into the barcode of a `passport_ref` pass (WN-09 maps them). Lower-case alphanumerics only, 16 to 48 characters after the prefix. */
export const ADMITTED_KQ2_RE = /^kq2_[0-9a-z]{16,48}$/;
export const PASS_ID_RE = /^wpa_[0-9a-hjkmnp-tv-z]{26}$/;
export const TOKEN_RE = /^wdt_[0-9a-hjkmnp-tv-z]{52}$/;
export const OPAQUE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const REGION_RE = /^[A-Z]{2}$/;

export const newRef = (rb: RandomBytes): string => `kq2_${base32(rb(16))}`;
export const newPassId = (rb: RandomBytes): string => `wpa_${base32(rb(16))}`;
export const newToken = (rb: RandomBytes): string => `wdt_${base32(rb(32))}`;

/** Keyed hash (HMAC-SHA256, hex) of a high-entropy value; the pepper lives in the secret manager, never next to the data. */
export const keyedHash = (pepper: Buffer, domain: 'dist' | 'req', value: string): string => createHmac('sha256', pepper).update(`${domain}\u0000${value}`).digest('hex');
export const sha256 = (v: string): string => createHash('sha256').update(v).digest('hex');
export function constantTimeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8'); const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) { timingSafeEqual(ba, ba); return false; }
  return timingSafeEqual(ba, bb);
}
