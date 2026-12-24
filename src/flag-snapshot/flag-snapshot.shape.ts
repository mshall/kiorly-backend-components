import type { FlagSnapshot, SnapshotFlag } from './flag-snapshot.types';

/**
 * Structural validation of an untrusted snapshot body. Returns a STATIC error code or null: error strings never echo body content, so no untrusted
 * text reaches logs or `meta().lastError`.
 */
export function validateSnapshotShape(body: unknown, expectedProduct: string, strict = true): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'not an object';
  const s = body as Record<string, unknown>;
  if (s.product !== expectedProduct) return 'unexpected product';
  if (!Number.isInteger(s.version) || (s.version as number) < 0) return 'bad version';
  if (typeof s.generatedAt !== 'string' || Number.isNaN(Date.parse(s.generatedAt))) return 'bad generatedAt';
  if (!Array.isArray(s.flags)) return 'flags must be an array';
  for (const entry of s.flags) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 'bad flag entry';
    const f = entry as Record<string, unknown>;
    if (typeof f.key !== 'string' || !f.key) return 'bad flag entry';
    if (!f.values || typeof f.values !== 'object' || Array.isArray(f.values)) return 'bad flag entry';
    if (strict && (typeof f.launchLocked !== 'boolean' || typeof f.gateSatisfied !== 'boolean' || !Array.isArray(f.dependsOn))) return 'bad flag entry';
  }
  if (typeof s.signature !== 'string' || !s.signature) return 'missing signature';
  return null;
}

export interface SnapshotChange {
  key: string;
  scope: 'global' | 'market' | 'org' | 'gate';
  scopeId: string | null;
  from: string;
  to: string;
}

/** Diff of explicit OFF values, gate evidence and OFF expiry between two snapshots (previous may be null). Pure; keys only, no PHI. */
export function diffSnapshots(prev: FlagSnapshot | null, next: FlagSnapshot): SnapshotChange[] {
  const out: SnapshotChange[] = [];
  const prevByKey = new Map<string, SnapshotFlag>((prev?.flags ?? []).map((f) => [f.key, f]));
  const nextByKey = new Map<string, SnapshotFlag>(next.flags.map((f) => [f.key, f]));
  const val = (v: 'OFF' | undefined) => v ?? 'INHERIT';
  for (const key of [...new Set([...prevByKey.keys(), ...nextByKey.keys()])].sort()) {
    const a = prevByKey.get(key);
    const b = nextByKey.get(key);
    if (val(a?.values.global) !== val(b?.values.global)) out.push({ key, scope: 'global', scopeId: null, from: val(a?.values.global), to: val(b?.values.global) });
    for (const [scope, pick] of [
      ['market', (f?: SnapshotFlag) => f?.values.markets ?? {}],
      ['org', (f?: SnapshotFlag) => f?.values.orgs ?? {}],
    ] as const) {
      const pa = pick(a);
      const pb = pick(b);
      for (const id of new Set([...Object.keys(pa), ...Object.keys(pb)])) {
        if (val(pa[id]) !== val(pb[id])) out.push({ key, scope, scopeId: id, from: val(pa[id]), to: val(pb[id]) });
      }
    }
    if ((a?.gateSatisfied ?? false) !== (b?.gateSatisfied ?? false)) out.push({ key, scope: 'gate', scopeId: null, from: String(a?.gateSatisfied ?? false), to: String(b?.gateSatisfied ?? false) });
    if ((a?.expiresAt ?? null) !== (b?.expiresAt ?? null) && a && b) out.push({ key, scope: 'global', scopeId: null, from: `expires:${a.expiresAt ?? '-'}`, to: `expires:${b.expiresAt ?? '-'}` });
  }
  return out;
}
