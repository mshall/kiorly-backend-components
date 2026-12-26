/**
 * AH-C2 Phase B, wave W0 (T1): the READ path of the flag control plane for a process that does not own the flag tables (the Marketplace business process).
 *
 * `SnapshotFlagsService` answers the read surface of `FlagsService` (`evaluate`, `isEnabled`, `assertEnabled`, `currentVersion`) from the signed flag snapshot
 * consumer (`flag-snapshot/`, one shared copy; nothing is re-implemented here). It has no database handle: it cannot read or write a flag table, and every
 * owner method of `FlagsService` (definitions, values, gate evidence, approvals, sweeps, snapshots) throws `FLAGS_OWNER_ONLY`.
 *
 * Fail-closed rules (founder policy: every flag ON except launch-locked, MFA-gated, safety and real-money flags, which need human gate evidence):
 *  - a verified snapshot (FRESH / STALE): the shared contracts evaluator over it, exactly as `FlagsService.evaluate` on a full database;
 *  - EXPIRED: ordinary flags keep their last values, launch-locked flags are held closed (restriction only);
 *  - COLD (no verified snapshot yet) and UNMANAGED (no control plane configured): the code defaults of the catalogue: ordinary ON, launch-locked closed,
 *    and a key the catalogue does not know is CLOSED (never "unknown means ON" without evidence);
 *  - there is no `catch` in this file and no mapping of an error to a permissive value: a failure inside the consumer is the consumer's (it keeps the last
 *    verified snapshot or stays COLD), never an ON here.
 *
 * Known boundary (documented in docs/SNAPSHOT_FLAGS_SERVICE.md): the snapshot is per product. A key outside the product's snapshot answers its code default
 * (ordinary ON, launch-locked closed). A cohort-only context (no `orgId`) cannot be resolved here: the owner expands cohorts to organisations inside the snapshot.
 */
import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { CATALOGUE_CODE_DEFAULTS, evaluateFlag as contractsEvaluate, type CodeDefaults, type FlagDecision } from '@kiorly/contracts';
import { ApiError, forbidden } from '../common/errors';
import { FlagSnapshotConsumer, type SnapshotMeta } from '../flag-snapshot/flag-snapshot-public';
import { FLAG_CATALOGUE } from './flag-catalogue';
import type { EvalContext, EvalResult } from './flag-evaluator';

/** DI token of the shared consumer instance a composition root binds (see `SnapshotFlagsModule`). */
export const SNAPSHOT_FLAGS_CONSUMER = 'kiorly:snapshot-flags-consumer';

/** Every `FlagsService` method that reads or writes a flag table, mutates a definition or value, records gate evidence or serves a snapshot: owner only. */
export const OWNER_ONLY_METHODS = [
  'registerDefinition', 'seed', 'productOf', 'productOfRequest', 'ownerMap', 'setValue', 'approveRequest', 'rejectRequest', 'reviewEmergency', 'listRequests',
  'overdueEmergencyReviews', 'recordGate', 'recordGateForAll', 'revokeGate', 'gateBoard', 'bumpForDefinitions', 'sweep', 'productSecret', 'snapshot', 'propagation',
  'listAdmin', 'auditQuery', 'listReleaseCohorts',
] as const;
export type OwnerOnlyMethod = (typeof OWNER_ONLY_METHODS)[number];

export const flagsOwnerOnly = (method: string): ApiError =>
  new ApiError(405, 'FLAGS_OWNER_ONLY', `Flag operation "${method}" runs only on the process that owns the control plane`, { method });

/**
 * Code defaults for COLD and UNMANAGED: the contracts catalogue (ON, launch-locked OFF) plus the rows of this package's own catalogue, merged so that a launch lock on
 * either side closes the key (a key defined only here is known too). Dependencies and launch locks come from the definition; nothing here ever opens a gate.
 */
export function snapshotFlagsCodeDefaults(): CodeDefaults {
  const out: Record<string, CodeDefaults[string]> = { ...CATALOGUE_CODE_DEFAULTS };
  for (const d of FLAG_CATALOGUE) {
    if (d.key.includes('<')) continue;
    const local = !!d.launchLocked || d.class === 'LAUNCH_LOCKED';
    const c = out[d.key];
    // a lock on EITHER side closes the key (two catalogues may disagree for a while; the closed answer wins, never the open one)
    out[d.key] = c ? { ...c, launchLocked: c.launchLocked === true || local, dependsOn: [...new Set([...(c.dependsOn ?? []), ...d.dependsOn])] } : { launchLocked: local, dependsOn: d.dependsOn };
  }
  return out;
}

const toEvalResult = (d: Pick<FlagDecision, 'enabled' | 'blockedBy'> & { reason: string }, known: boolean): EvalResult => {
  if (d.enabled) return { effective: true, reason: known ? 'ON' : 'UNKNOWN_FLAG' };
  switch (d.reason) {
    case 'global_off':
    case 'local_off': return { effective: false, reason: 'OFF_GLOBAL', scope: 'GLOBAL' };
    case 'market_off': return { effective: false, reason: 'OFF_MARKET', scope: 'MARKET' };
    case 'org_off': return { effective: false, reason: 'OFF_ORG', scope: 'ORG' };
    case 'not_entitled': return { effective: false, reason: 'NOT_ENTITLED', scope: 'ENTITLEMENT' };
    case 'dependency_off': return d.blockedBy ? { effective: false, reason: 'DEPENDENCY_OFF', scope: 'DEPENDENCY', blockedBy: d.blockedBy } : { effective: false, reason: 'DEPENDENCY_OFF', scope: 'DEPENDENCY' };
    // awaiting_gate, no_snapshot_launch_locked, cold_no_snapshot, launch_locked_held_off, out_of_org_scope, anything new: closed behind the gate
    default: return { effective: false, reason: 'AWAITING_GATE', scope: 'GATE' };
  }
};

@Injectable()
export class SnapshotFlagsService implements OnModuleInit, OnModuleDestroy {
  private readonly defaults: CodeDefaults = snapshotFlagsCodeDefaults();

  constructor(@Inject(SNAPSHOT_FLAGS_CONSUMER) private readonly consumer: FlagSnapshotConsumer) {}

  /** Loads the persisted last-known-good copy and starts polling the control plane (when one is configured). Never blocks the boot on the network. */
  async onModuleInit(): Promise<void> {
    await this.consumer.init();
  }
  onModuleDestroy(): void {
    this.consumer.stopPolling();
  }

  /** Same shape as `FlagsService.evaluate`. COLD and UNMANAGED answer the code defaults; an unknown key is closed there. */
  async evaluate(key: string, ctx: EvalContext = {}): Promise<EvalResult> {
    return this.evaluateNow(key, ctx);
  }

  /** Synchronous twin for hot paths that cannot await (pure memory read). */
  evaluateNow(key: string, ctx: EvalContext = {}): EvalResult {
    const state = this.consumer.cacheState();
    const known = this.consumer.getFlag(key) !== undefined || this.defaults[key] !== undefined;
    const shared = { market: ctx.market, orgId: ctx.orgId, entitled: ctx.entitled };
    if (state === 'COLD' || state === 'UNMANAGED') {
      if (!known) return { effective: false, reason: 'AWAITING_GATE', scope: 'GATE' };
      // COLD and UNMANAGED both answer the service's own merged defaults (closed wins), never the injected consumer's: a consumer built without
      // `codeDefaults` would otherwise answer ON for a key only this package's catalogue locks (W675 finding 1).
      return toEvalResult(contractsEvaluate(null, key, shared, this.defaults), true);
    }
    return toEvalResult(this.consumer.evaluate(key, shared), known);
  }

  async isEnabled(key: string, ctx: EvalContext = {}): Promise<boolean> {
    return this.evaluateNow(key, ctx).effective;
  }

  /** OFF contract: 403 FEATURE_DISABLED {key, scope} (same body as `FlagsService.assertEnabled`). */
  async assertEnabled(key: string, ctx: EvalContext = {}): Promise<void> {
    const r = this.evaluateNow(key, ctx);
    if (!r.effective) throw forbidden('FEATURE_DISABLED', 'Feature temporarily unavailable', { key, scope: r.scope ?? 'GLOBAL', reason: r.reason, ...(r.blockedBy ? { blockedBy: r.blockedBy } : {}) });
  }

  /** The monotonic control-plane version of the verified snapshot; 0 when there is none yet (COLD). */
  async currentVersion(): Promise<number> {
    return this.consumer.getSnapshot()?.version ?? 0;
  }

  /** Keys the verified snapshot carries (empty while COLD). */
  snapshotKeys(): string[] {
    return (this.consumer.getSnapshot()?.flags ?? []).map((f) => f.key).sort();
  }

  /** Keys known to this process: the snapshot's, plus the catalogue code defaults. Used for definition-like reads (for example `market.<cc>.live`). */
  knownKeys(prefix = ''): string[] {
    const s = new Set<string>(this.snapshotKeys());
    for (const k of Object.keys(this.defaults)) s.add(k);
    return [...s].filter((k) => k.startsWith(prefix)).sort();
  }

  /** No local cache to drop: callers that invalidate after an owner write keep working. */
  invalidate(): void {
    // intentionally empty: every read goes to the consumer's verified in-memory snapshot
  }

  /** PHI-free state of the consumer (state, version, age, counts) for readiness and ops. */
  meta(): SnapshotMeta {
    return this.consumer.meta();
  }
}

/** Type-level surface of the owner-only methods (each throws `FLAGS_OWNER_ONLY`). */
export interface SnapshotFlagsService extends Record<OwnerOnlyMethod, (...args: any[]) => never> {}
for (const m of OWNER_ONLY_METHODS) {
  Object.defineProperty(SnapshotFlagsService.prototype, m, {
    value: function ownerOnly(): never {
      throw flagsOwnerOnly(m);
    },
    writable: true,
    configurable: true,
  });
}
