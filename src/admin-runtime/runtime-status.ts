/**
 * `admin/runtime/status` (design 3.1): which release is this. Sensitive fields (artifact identity, schema versions, key ages) live ONLY here, behind
 * `runtime.read`, never in the public `/health/service` body (finding F10).
 *
 * Every section is `unknown` until a source supplies it. A source that throws degrades only its own section. Nothing is read from a peer.
 */
export const AUTH_KEY_STATES = ['cold', 'warm', 'stale', 'expired'] as const;
export type AuthKeyState = (typeof AUTH_KEY_STATES)[number];

export interface RuntimeIdentity { role: string; artifactId: string | null; startedAtMs: number }
export interface RuntimeStatusSources {
  flagSnapshot?: () => { id: string | null; loadedAtMs: number } | null | undefined;
  authKeys?: () => { loadedAtMs: number | null; state: AuthKeyState } | null | undefined;
  schema?: () => { expected: string | null; seen: string | null } | null | undefined;
}

export interface RuntimeStatus {
  role: string;
  artifact: { id: string | null };
  uptimeSeconds: number;
  flagSnapshot: { state: 'unknown' | 'loaded'; id: string | null; ageSeconds: number | null };
  authKeys: { state: 'unknown' | AuthKeyState; ageSeconds: number | null };
  schema: { state: 'unknown' | 'match' | 'mismatch'; expected: string | null; seen: string | null };
}

const SAFE_ID = /^[A-Za-z0-9._:@/-]{1,128}$/;
const safe = (v: unknown): string | null => (typeof v === 'string' && SAFE_ID.test(v) ? v : null);
const age = (now: number, at: unknown): number | null => (typeof at === 'number' && Number.isFinite(at) && at <= now ? Math.floor((now - at) / 1000) : null);
const read = <T>(f: (() => T) | undefined): T | undefined => { try { return f?.(); } catch { return undefined; } };

export function buildRuntimeStatus(identity: RuntimeIdentity, sources: RuntimeStatusSources | undefined, nowMs: number): RuntimeStatus {
  const fs = read(sources?.flagSnapshot);
  const ak = read(sources?.authKeys);
  const sc = read(sources?.schema);
  const expected = safe(sc?.expected);
  const seen = safe(sc?.seen);
  return {
    role: String(identity.role).slice(0, 32),
    artifact: { id: safe(identity.artifactId) },
    uptimeSeconds: Math.max(0, Math.floor((nowMs - identity.startedAtMs) / 1000)),
    flagSnapshot: fs && age(nowMs, fs.loadedAtMs) !== null
      ? { state: 'loaded', id: safe(fs.id), ageSeconds: age(nowMs, fs.loadedAtMs) }
      : { state: 'unknown', id: null, ageSeconds: null },
    authKeys: ak && (AUTH_KEY_STATES as readonly string[]).includes(ak.state)
      ? { state: ak.state, ageSeconds: age(nowMs, ak.loadedAtMs) }
      : { state: 'unknown', ageSeconds: null },
    schema: { state: expected && seen ? (expected === seen ? 'match' : 'mismatch') : 'unknown', expected, seen },
  };
}
