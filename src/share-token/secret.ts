import { createHmac, randomBytes as nodeRandomBytes, timingSafeEqual } from 'node:crypto';

/** Crockford base32 (no I, L, O, U): easy to read aloud and type. */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export type RandomBytes = (n: number) => Buffer;
export const defaultRandomBytes: RandomBytes = (n) => nodeRandomBytes(n);

/** Encodes bytes as Crockford base32 without padding (5 bits per character, unbiased). */
export function base32(bytes: Uint8Array): string {
  let out = ''; let acc = 0; let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b; bits += 8;
    while (bits >= 5) { out += ALPHABET[(acc >>> (bits - 5)) & 31]; bits -= 5; }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 31];
  return out;
}

export const SECRET_LENGTH = 26; // 16 bytes = 128 bits
const SECRET_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const SHARE_ID_RE = /^shr_[0-9a-hjkmnp-tv-z]{26}$/;
export const GRANT_ID_RE = /^grt_[0-9a-hjkmnp-tv-z]{26}$/;
export const GRANT_SECRET_RE = /^[0-9A-HJKMNP-TV-Z]{52}$/;
export const OPAQUE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export const newShareId = (rb: RandomBytes): string => `shr_${base32(rb(16)).toLowerCase()}`;
export const newGrantId = (rb: RandomBytes): string => `grt_${base32(rb(16)).toLowerCase()}`;
export const newSecret = (rb: RandomBytes): string => base32(rb(16));
export const newGrantSecret = (rb: RandomBytes): string => base32(rb(32));

/** Display form of the access code: groups of four. */
export const formatSecret = (s: string): string => s.replace(/(.{4})(?=.)/g, '$1-');

/** What a person typed back: case, dashes and spaces ignored; Crockford look-alikes mapped (I, L -> 1; O -> 0). Returns null when it cannot be a code. */
export function normalizeSecret(input: unknown): string | null {
  if (typeof input !== 'string' || input.length === 0 || input.length > 64) return null;
  const s = input.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
  return SECRET_RE.test(s) ? s : null;
}

/** Keyed hash (HMAC-SHA256, hex). The secrets are high-entropy random values, so a fast keyed hash is the right tool; the pepper never sits next to the data. */
export const keyedHash = (pepper: Buffer, domain: 'share' | 'grant', value: string): string => createHmac('sha256', pepper).update(`${domain}\u0000${value}`).digest('hex');

/** Constant-time comparison of two hex digests of equal length (a length difference returns false after a dummy compare). */
export function constantTimeEqualHex(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8'); const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) { timingSafeEqual(ba, ba); return false; }
  return timingSafeEqual(ba, bb);
}
