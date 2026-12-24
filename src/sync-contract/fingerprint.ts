import { createHash } from 'node:crypto';

/** Stable JSON: object keys sorted, `undefined` object members dropped, no whitespace. Throws on values JSON cannot carry (bigint, function, symbol, cycle, non-finite number). */
export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 64) throw new Error('SYNC_FINGERPRINT_TOO_DEEP');
  if (value === null || value === undefined) return 'null';
  switch (typeof value) {
    case 'string': return JSON.stringify(value);
    case 'boolean': return value ? 'true' : 'false';
    case 'number': if (!Number.isFinite(value)) throw new Error('SYNC_FINGERPRINT_NUMBER'); return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v, depth + 1)).join(',')}]`;
      const o = value as Record<string, unknown>;
      return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k], depth + 1)}`).join(',')}}`;
    }
    default: throw new Error('SYNC_FINGERPRINT_TYPE');
  }
}

function normalizePath(path: string): string {
  const q = path.indexOf('?');
  const p = (q === -1 ? path : path.slice(0, q)).replace(/\/+$/, '') || '/';
  if (q === -1) return p;
  const params = path.slice(q + 1).split('&').filter(Boolean).sort();
  return params.length ? `${p}?${params.join('&')}` : p;
}

/**
 * The identity of one operation: method, path (query sorted) and body. Two deliveries of the same operation have the same fingerprint; a key reused for
 * anything else does not. The base revision is deliberately NOT part of it (a person may retry the same operation after refreshing its base).
 * Only the hash is ever stored or compared: the body itself is not kept by this module.
 */
export function fingerprintRequest(req: { method: string; path: string; body?: unknown }): string {
  const text = `${req.method.toUpperCase()}\u0000${normalizePath(req.path)}\u0000${canonicalJson(req.body)}`;
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Short stable digest of a scope + key for logs and metrics (the key itself is a credential-like value and is never logged). */
export const keyDigest = (tenantId: string, principalId: string, key: string): string =>
  createHash('sha256').update(JSON.stringify([tenantId, principalId, key]), 'utf8').digest('hex').slice(0, 16);
