/**
 * AH-B8 phase 3 (W9 design section 6): optional decision overlay for FlagGuard, shadow mode only.
 *
 * A product that has a signed-snapshot consumer (the provider) can provide `FLAG_DECISION_OVERLAY`. With
 * `KIORLY_FLAGS_SNAPSHOT_MODE=shadow` the guard evaluates the overlay next to the local FlagsService, counts and logs
 * disagreements, and ALWAYS enforces the local decision. No overlay provided, or mode `off` (the default), is today's
 * behaviour exactly. `and` (W540, AH-C2 F3) is implemented in FlagsService: the signed snapshot can only RESTRICT (see `snapshotRestriction`); `authoritative` is still reserved and runs as shadow.
 *
 * Cold, unmanaged and not-enforced overlay answers are counted as `skipped` and never as a disagreement, so this
 * file takes no position on cold-start policy for ordinary flags. Stats carry counts and at most 20 flag keys: no
 * payloads, no org ids, no PHI.
 */
export const FLAG_DECISION_OVERLAY = 'KIORLY_FLAG_DECISION_OVERLAY';

export type SnapshotMode = 'off' | 'shadow' | 'and' | 'authoritative';

export function snapshotMode(env: Record<string, string | undefined> = process.env): SnapshotMode {
  const v = env.KIORLY_FLAGS_SNAPSHOT_MODE?.trim().toLowerCase();
  return v === 'shadow' || v === 'and' || v === 'authoritative' ? v : 'off';
}

export interface OverlayDecision {
  enabled: boolean;
  /** False when the overlay has no authority (unmanaged): never a disagreement. */
  enforced: boolean;
  reason: string;
}

export interface FlagDecisionOverlay {
  evaluate(key: string, ctx: { market?: string; orgId?: string }): OverlayDecision;
}

export interface ShadowStatsView {
  compared: number;
  agreed: number;
  disagreed: number;
  skipped: number;
  errors: number;
  disagreementKeys: string[];
}

const MAX_KEYS = 20;

export class ShadowStats {
  private compared = 0;
  private agreed = 0;
  private disagreed = 0;
  private skipped = 0;
  private errors = 0;
  private keys = new Set<string>();
  record(kind: 'agree' | 'disagree' | 'skip' | 'error', key?: string): void {
    if (kind === 'skip') { this.skipped++; return; }
    if (kind === 'error') { this.errors++; return; }
    this.compared++;
    if (kind === 'agree') { this.agreed++; return; }
    this.disagreed++;
    if (key && this.keys.size < MAX_KEYS) this.keys.add(key);
  }
  view(): ShadowStatsView {
    return { compared: this.compared, agreed: this.agreed, disagreed: this.disagreed, skipped: this.skipped, errors: this.errors, disagreementKeys: [...this.keys] };
  }
  reset(): void { this.compared = this.agreed = this.disagreed = this.skipped = this.errors = 0; this.keys.clear(); }
}

/** Process-wide shadow counters (surface them in the product's health output). */
export const flagShadowStats = new ShadowStats();

/** Never throws and never changes the caller's decision. */
export function shadowCompare(
  overlay: FlagDecisionOverlay,
  key: string,
  ctx: { market?: string; orgId?: string },
  localEnabled: boolean,
  stats: ShadowStats = flagShadowStats,
  log: (message: string) => void = () => undefined,
): void {
  try {
    const d = overlay.evaluate(key, ctx);
    if (!d.enforced || d.reason.startsWith('cold') || d.reason === 'unmanaged') { stats.record('skip'); return; }
    if (d.enabled === localEnabled) { stats.record('agree'); return; }
    stats.record('disagree', key);
    log(`flag shadow disagreement key=${key} local=${localEnabled ? 'ON' : 'OFF'} snapshot=${d.enabled ? 'ON' : 'OFF'} reason=${d.reason}`);
  } catch {
    stats.record('error');
  }
}


// ---- AH-C2 F3 (W540): mode `and`, the signed snapshot may only RESTRICT the local decision ---------------------------------------------------------------------------------------------
// A product on its own database (the Provider after the split) no longer holds the operator's FlagValue OFF rows, so the local evaluator would answer ON for a flag the operator switched OFF.
// With KIORLY_FLAGS_SNAPSHOT_MODE=and the effective decision is `local AND snapshot`:
//  - a FRESH, STALE or EXPIRED verified snapshot (last-known values, never a default) that says OFF for an operator reason blocks the flag; it never turns anything ON;
//  - launch-locked flags stay OFF without a usable snapshot (cold, held-off, awaiting gate);
//  - an ordinary flag with NO snapshot at all (cold, unmanaged, overlay error) follows KIORLY_FLAGS_SNAPSHOT_COLD_POLICY: `closed` (default, fail-safe: OFF) or `local` (the local decision, plus launch-locked held OFF).
// Reasons that are not an operator OFF (`not_entitled`, `out_of_org_scope`, `default`) give the snapshot no opinion: the local evaluator already decides them with the full context.

export type SnapshotColdPolicy = 'closed' | 'local';
export function snapshotColdPolicy(env: Record<string, string | undefined> = process.env): SnapshotColdPolicy {
  return env.KIORLY_FLAGS_SNAPSHOT_COLD_POLICY?.trim().toLowerCase() === 'local' ? 'local' : 'closed';
}

/** Snapshot reasons that are an OFF the operator or the launch lock decided (the only ones `and` enforces). */
export const SNAPSHOT_OPERATOR_OFF_REASONS: ReadonlySet<string> = new Set(['global_off', 'market_off', 'org_off', 'dependency_off', 'awaiting_gate', 'no_snapshot_launch_locked', 'launch_locked_held_off', 'local_off']);

export interface SnapshotRestriction { block: boolean; reason: string }

/** Process-wide counters of what `and` blocked (counts and at most 20 keys; no payloads). */
export const flagAndStats = { restricted: 0, coldClosed: 0, overlayErrors: 0, keys: new Set<string>() };
const note = (key: string) => { if (flagAndStats.keys.size < MAX_KEYS) flagAndStats.keys.add(key); };

/** Pure (given the overlay). Never throws. `null` = the snapshot has no objection (or mode is not `and`). */
export function snapshotRestriction(overlay: FlagDecisionOverlay | undefined, key: string, ctx: { market?: string; orgId?: string }, env: Record<string, string | undefined> = process.env): SnapshotRestriction | null {
  if (!overlay || snapshotMode(env) !== 'and') return null;
  const policy = snapshotColdPolicy(env);
  let d: OverlayDecision;
  try { d = overlay.evaluate(key, ctx); } catch { flagAndStats.overlayErrors++; if (policy === 'closed') { flagAndStats.coldClosed++; note(key); return { block: true, reason: 'snapshot_error_closed' }; } return null; }
  if (d.reason === 'local_off') { flagAndStats.restricted++; note(key); return { block: true, reason: d.reason }; }
  const noSnapshot = !d.enforced || d.reason.startsWith('cold');
  if (noSnapshot) {
    if (policy === 'closed') { flagAndStats.coldClosed++; note(key); return { block: true, reason: d.enforced ? 'snapshot_cold_closed' : 'snapshot_unmanaged_closed' }; }
    // `local` policy: the local decision stands, except a launch-locked flag that the cold snapshot holds OFF
    if (d.enforced && d.reason === 'cold_no_snapshot') { flagAndStats.restricted++; note(key); return { block: true, reason: d.reason }; }
    return null;
  }
  if (!d.enabled && SNAPSHOT_OPERATOR_OFF_REASONS.has(d.reason)) { flagAndStats.restricted++; note(key); return { block: true, reason: d.reason }; }
  return null;
}
