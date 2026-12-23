/**
 * AH-B8 phase 3 (W9 design section 6): optional decision overlay for FlagGuard, shadow mode only.
 *
 * A product that has a signed-snapshot consumer (the provider) can provide `FLAG_DECISION_OVERLAY`. With
 * `KIORLY_FLAGS_SNAPSHOT_MODE=shadow` the guard evaluates the overlay next to the local FlagsService, counts and logs
 * disagreements, and ALWAYS enforces the local decision. No overlay provided, or mode `off` (the default), is today's
 * behaviour exactly. The modes `and` and `authoritative` are reserved: they are not implemented and run as shadow.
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
