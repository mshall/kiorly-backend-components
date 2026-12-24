import { BASE_REVISION_HEADER, CONTRACT_VERSION_HEADER, IDEMPOTENCY_KEY_HEADER, SYNC_CONTRACT_VERSION } from './types';
import type { HeaderBag, InvalidRequestCode } from './types';

const KEY_RE = /^[A-Za-z0-9._~:=+\-/]{16,200}$/;
const REVISION_RE = /^[\x21-\x7e]{1,200}$/;

export interface ParsedSyncHeaders {
  readonly idempotencyKey: string;
  /** null = new record (no precondition). */
  readonly baseRevision: string | null;
  /** True when the request carries the contract marker the client adds to EVERY replayed write. */
  readonly syncChannel: boolean;
}
export type ParseHeadersResult = ({ readonly ok: true } & ParsedSyncHeaders) | { readonly ok: false; readonly code: InvalidRequestCode };

type One = { present: false } | { present: true; value: string } | { present: true; ambiguous: true };
function one(h: HeaderBag, name: string): One {
  const lower = name.toLowerCase();
  const hits = Object.keys(h).filter((k) => k.toLowerCase() === lower);
  if (hits.length === 0) return { present: false };
  const vals: string[] = [];
  for (const k of hits) { const v = h[k]; if (v === undefined) continue; for (const s of typeof v === 'string' ? [v] : v) vals.push(s); }
  if (vals.length === 0) return { present: false };
  // Two values (repeated header or two spellings) are refused, never merged: a proxy and the app must not disagree about which one counts.
  if (vals.length > 1) return { present: true, ambiguous: true };
  return { present: true, value: vals[0].trim() };
}

/** True when the request is a replayed-write from the sync engine (the contract header is present). Used by online-only endpoints. */
export const isSyncChannel = (h: HeaderBag): boolean => one(h, CONTRACT_VERSION_HEADER).present;

/** Reads the three request headers. Never throws, never echoes a header value. `requireKey` is true for the replay channel. */
export function parseSyncRequestHeaders(h: HeaderBag, opts: { requireKey?: boolean } = {}): ParseHeadersResult {
  const ver = one(h, CONTRACT_VERSION_HEADER);
  if (ver.present && (!('value' in ver) || ver.value !== String(SYNC_CONTRACT_VERSION))) return { ok: false, code: 'SYNC_CONTRACT_UNSUPPORTED' };
  const k = one(h, IDEMPOTENCY_KEY_HEADER);
  if (!k.present) { if (opts.requireKey ?? true) return { ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED' }; }
  else if (!('value' in k) || !KEY_RE.test(k.value)) return { ok: false, code: 'IDEMPOTENCY_KEY_INVALID' };
  const b = one(h, BASE_REVISION_HEADER);
  if (b.present && (!('value' in b) || !REVISION_RE.test(b.value))) return { ok: false, code: 'BASE_REVISION_INVALID' };
  return { ok: true, idempotencyKey: k.present && 'value' in k ? k.value : '', baseRevision: b.present && 'value' in b ? b.value : null, syncChannel: ver.present };
}
