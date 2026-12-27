/**
 * Dependency report (design 3.3): one row per dependency, built from the LAST probe results only. Nothing here contacts a peer.
 * Rules: no default ok, unknown before the first probe, a result older than three probe intervals is `stale` (a stale ok is never shown as ok), a corrupt result is
 * never ok, and the report never feeds `/health/ready`. The row type is the seed of the A1 contract (written once in kiorly-contracts at A2; this local type is
 * replaced by it then, not copied).
 */
export const RUNTIME_DEPENDENCIES = ['marketplace', 'provider', 'pay', 'passport', 'messaging', 'control-plane', 'event-bus'] as const;
export type RuntimeDependency = (typeof RUNTIME_DEPENDENCIES)[number];

export const DEPENDENCY_STATES = ['ok', 'degraded', 'unavailable', 'unknown', 'stale', 'unauthorized'] as const;
export type DependencyState = (typeof DEPENDENCY_STATES)[number];
/** States a probe itself may report; `unknown` and `stale` are derived here, never reported by a probe. */
export type ProbedState = Extract<DependencyState, 'ok' | 'degraded' | 'unavailable' | 'unauthorized'>;

export const PROBE_INTERVAL_MS = 15_000;
export const PROBE_TIMEOUT_MS = 2_000;
export const STALE_AFTER_INTERVALS = 3;

export type Completeness = 'full' | 'partial';
export interface PeerArtifact { role?: string; artifactId?: string }
export interface ProbeOutcome { state: ProbedState; completeness: Completeness; peerArtifact?: PeerArtifact }
export interface DependencyProbeResult extends ProbeOutcome {
  dependency: RuntimeDependency;
  /** Which probe produced it, for example `peer /health/ready` or `signed port ping`. */
  source: string;
  observedAt: number;
  lastOkAt?: number;
}

export interface DependencyRow {
  dependency: RuntimeDependency;
  state: DependencyState;
  source: string | null;
  observedAt: string | null;
  ageSeconds: number | null;
  lastOkAt: string | null;
  peerArtifact: { role: string | null; artifactId: string | null } | null;
  completeness: Completeness | null;
}
export interface DependencyReport { dependencies: DependencyRow[] }

const PROBED: readonly string[] = ['ok', 'degraded', 'unavailable', 'unauthorized'];
const SAFE_ID = /^[A-Za-z0-9._:@/-]{1,128}$/;
const MAX_DATE_MS = 8.64e15;
/** A usable timestamp: a finite number inside the Date range. `iso` never throws; anything else is null. */
const validMs = (ms: unknown): ms is number => typeof ms === 'number' && Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS;
const iso = (ms: unknown): string | null => {
  if (!validMs(ms)) return null;
  try { return new Date(ms).toISOString(); } catch { return null; }
};

/** Peer fields come from a remote answer: bounded and character-filtered, never free text. */
export function sanitizePeerArtifact(p: PeerArtifact | undefined): { role: string | null; artifactId: string | null } | null {
  if (!p) return null;
  const role = typeof p.role === 'string' ? p.role.slice(0, 64).replace(/[^A-Za-z0-9._-]/g, '') || null : null;
  const artifactId = typeof p.artifactId === 'string' && SAFE_ID.test(p.artifactId) ? p.artifactId : null;
  return { role, artifactId };
}

const unknownRow = (dependency: RuntimeDependency): DependencyRow => ({
  dependency, state: 'unknown', source: null, observedAt: null, ageSeconds: null, lastOkAt: null, peerArtifact: null, completeness: null,
});

export function buildDependencyReport(
  results: ReadonlyMap<string, DependencyProbeResult>,
  nowMs: number,
  intervalMs: number = PROBE_INTERVAL_MS,
): DependencyReport {
  const dependencies = RUNTIME_DEPENDENCIES.map((dependency): DependencyRow => {
    const r = results.get(dependency);
    if (!r || r.dependency !== dependency) return unknownRow(dependency);
    // A timestamp that is not a finite number, or lies in the future, proves nothing about freshness: unknown, never ok.
    if (!validMs(r.observedAt) || r.observedAt > nowMs) return unknownRow(dependency);
    // A present but unusable lastOkAt makes the whole result corrupt: unknown, never ok.
    if (r.lastOkAt !== undefined && (!validMs(r.lastOkAt) || r.lastOkAt > nowMs)) return unknownRow(dependency);
    const ageMs = nowMs - r.observedAt;
    const base = {
      dependency,
      source: typeof r.source === 'string' ? r.source.slice(0, 64) : null,
      observedAt: iso(r.observedAt),
      ageSeconds: Math.floor(ageMs / 1000),
      lastOkAt: iso(r.lastOkAt),
      peerArtifact: sanitizePeerArtifact(r.peerArtifact),
      completeness: r.completeness === 'full' || r.completeness === 'partial' ? r.completeness : null,
    };
    if (ageMs > STALE_AFTER_INTERVALS * intervalMs) return { ...base, state: 'stale' };
    return { ...base, state: PROBED.includes(r.state) ? r.state : 'unavailable' };
  });
  return { dependencies };
}
