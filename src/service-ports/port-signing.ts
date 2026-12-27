import { createHash } from 'node:crypto';
import { sha256BodyHex, signKiorlyRequest, verifyKiorlyRequest, KIORLY_HEADERS } from '@kiorly/contracts';

/**
 * Service-to-service signature: the platform's existing request-signing scheme (kiorlyCanonicalString: timestamp, nonce, method, path without query,
 * sha256 of the body; HMAC-SHA256; the secret is never sent). The key id header carries the CALLER NAME ("svc:<name>"), not a secret.
 * Replay protection: timestamp skew (default 60 s here, tighter than the partner scheme) plus a nonce that the callee claims once (port-server).
 */
export const PORT_MAX_SKEW_MS = 60_000;
export const IDEMPOTENCY_HEADER = 'idempotency-key';

export function signPortRequest(i: { caller: string; secret: string; method: string; path: string; body?: string; idempotencyKey?: string; now?: number; nonce?: string }) {
  const s = signKiorlyRequest({ clientKey: `svc:${i.caller}`, clientSecret: i.secret, method: i.method, path: i.path, body: i.body, timestamp: i.now, nonce: i.nonce });
  const headers = { ...s.headers };
  delete headers[KIORLY_HEADERS.clientSecret]; // belt and braces: the secret must never be on the wire
  if (i.idempotencyKey) headers[IDEMPOTENCY_HEADER] = i.idempotencyKey;
  return { headers, nonce: s.nonce };
}

export type PortVerify = { ok: true; caller: string; nonce: string; /** index in `secrets` of the secret that verified the request (callee-side key derivation during rotation) */ secretIndex: number } | { ok: false; reason: 'missing_headers' | 'stale_timestamp' | 'bad_signature' | 'no_secret' };
export function verifyPortRequest(i: { headers: Record<string, string | string[] | undefined>; method: string; path: string; body?: string; secrets: string[]; now?: number }): PortVerify {
  const h = (n: string) => { const v = i.headers[n.toLowerCase()] ?? i.headers[n]; return (Array.isArray(v) ? v[0] : v)?.trim(); };
  const key = h(KIORLY_HEADERS.clientKey), nonce = h(KIORLY_HEADERS.nonce);
  if (!key?.startsWith('svc:') || !nonce) return { ok: false, reason: 'missing_headers' };
  if (!i.secrets.length) return { ok: false, reason: 'no_secret' };
  let last: PortVerify = { ok: false, reason: 'bad_signature' };
  for (const [idx, secret] of i.secrets.entries()) {
    const r = verifyKiorlyRequest({ headers: i.headers, method: i.method, path: i.path, body: i.body, secret, now: i.now, maxSkewMs: PORT_MAX_SKEW_MS });
    if (r.ok) return { ok: true, caller: key.slice(4), nonce, secretIndex: idx };
    last = { ok: false, reason: r.reason };
    if (r.reason !== 'bad_signature') break;
  }
  return last;
}
export const bodyHash = (body: string | undefined) => (body ? sha256BodyHex(body) : createHash('sha256').update('').digest('hex'));
