import { auditChain } from '@kiorly/engines';
import {
  AUDIT_CHAIN_ADVISORY_PREFIX, AUDIT_CHAIN_COMMS, AUDIT_CHAIN_KIORLY, AUDIT_SEAL_MARGIN_MS,
  AuditOwnerUnavailableError, assertAuditChainId,
  type AuditChainId, type AuditChainLatest, type AuditChainLatestInput, type AuditChainOwnerLike, type AuditChainSealInput,
  type AuditChainSealResult, type AuditChainVerifyInput, type AuditChainVerifyResult,
} from './audit-chain-contract';
import { AuditDrainGate, auditSealCutoff, type AuditDrainGateSnapshot, type AuditDrainProducer } from './audit-chain-drain';
import { AuditChainStore, type AuditChainDb } from './audit-chain-store';

export interface AuditChainOwnerOptions {
  /** Per-producer timeout for the drain state query, milliseconds (default DEFAULT_DRAIN_TIMEOUT_MS = 3000). */
  drainTimeoutMs?: number;
  /** Default seal margin for seal/verify when the call passes none. Default AUDIT_SEAL_MARGIN_MS. */
  marginMs?: number;
  /** Default clock. Default () => new Date(). */
  now?: () => Date;
}

/** The seal action written (in the same owner transaction as the checkpoint) for each chain. Same rows as the two writers wrote before P12-30. */
export const AUDIT_CHAIN_SEAL_ACTION: Record<AuditChainId, string> = {
  [AUDIT_CHAIN_KIORLY]: 'audit.seal',
  [AUDIT_CHAIN_COMMS]: 'comms.audit_seal',
};
/** The seal audit row's resourceId for each chain: String(seq) for kiorly, `comms:<seq>` for comms (unchanged from today). */
export function auditChainSealResourceId(chain: AuditChainId, seq: number): string {
  return chain === AUDIT_CHAIN_COMMS ? `${AUDIT_CHAIN_COMMS}:${seq}` : String(seq);
}

/**
 * P12-30-A owner-resident chain engine for BOTH chains (`kiorly`, `comms`) over the OWNER database.
 *
 * seal({chain, actor, marginMs, now}):
 *  1. Drain gate: ask every registered audit producer for its unbounded non-SENT audit-event state. No producer registered, error, timeout
 *     or unusable answer -> DRAIN_UNAVAILABLE (no checkpoint). Well-formed pending state without a usable oldest -> PENDING_DRAIN (no checkpoint).
 *  2. Cutoff: min(now - marginMs, oldest pending/dead createdAt - 1 ms).
 *  3. ONE interactive owner transaction: `pg_advisory_xact_lock(hashtextextended('kiorly.audit_chain:' || chain, 0))` (a transaction-scoped lock per
 *     chain; `kiorly` and `comms` seal concurrently and their transactions are independent), then @kiorly/engines sealAudit over the transaction
 *     client with the engine clock pinned so its `now() - marginMs` equals the cutoff. The engine's hash and checkpoint logic are unchanged.
 *  4. The checkpoint insert is `INSERT ... ON CONFLICT DO NOTHING` (rowcount -> CREATED | CONFLICT) and does not poison the transaction.
 *  5. If sealed, the seal audit row (`audit.seal` / `comms.audit_seal`, metadata `{ rows, upTo }`, createdAt from the database now()) is inserted in
 *     the SAME transaction. Any failure rolls both back; there is no seal row without its checkpoint and no checkpoint without its seal row.
 *  6. Commit and return the engine result plus `chain`.
 * No checkpoint value is accepted from a producer; no row is ever deleted; a seal failure is thrown, never caught here.
 *
 * verify({chain, now, marginMs}): verifyAudit over the owner root client plus the additive drain state / PENDING_DRAIN marker. `failures` stays the
 * tampering answer; an unsealed tail with drain pending is `unsealedRows > 0` + `pendingDrain`, never a failure.
 *
 * latest({chain}): the owner read op auditChain.latest: the chain's latest checkpoint `{ orgId, seq, upToAt, rowCount }` or null when the chain
 * has none yet. Scoped to the chain label (finding F-1: never mixes `kiorly` and `comms`). A read error is the typed AuditOwnerUnavailableError.
 */
export class AuditChainOwner implements AuditChainOwnerLike {
  private readonly gate: AuditDrainGate;
  private readonly marginMs: number;
  private readonly now: () => Date;

  constructor(private readonly db: AuditChainDb, producers: readonly AuditDrainProducer[], opts: AuditChainOwnerOptions = {}) {
    this.gate = new AuditDrainGate(Array.isArray(producers) ? producers : [], { timeoutMs: opts.drainTimeoutMs });
    const m = opts.marginMs ?? AUDIT_SEAL_MARGIN_MS;
    if (typeof m !== 'number' || !Number.isFinite(m) || m < 0) throw new RangeError('AuditChainOwner: marginMs must be >= 0');
    this.marginMs = m;
    if (opts.now !== undefined && typeof opts.now !== 'function') throw new TypeError('AuditChainOwner: now must be a function');
    this.now = opts.now ?? (() => new Date());
  }

  private clock(now: (() => Date) | undefined): () => Date {
    const c = now ?? this.now;
    if (typeof c !== 'function') throw new TypeError('AuditChainOwner: now must be a function');
    return c;
  }

  private lastSeq(chain: AuditChainId): Promise<number> {
    return this.db.auditChainCheckpoint.findFirst({ where: { orgId: chain }, orderBy: { seq: 'desc' } }).then((r) => r?.seq ?? 0);
  }

  async seal(input: AuditChainSealInput): Promise<AuditChainSealResult> {
    if (!input || typeof input !== 'object') throw new TypeError('AuditChainOwner.seal: input is required');
    const chain = assertAuditChainId(input.chain);
    if (typeof input.actor !== 'string' || input.actor.trim() === '') throw new TypeError('AuditChainOwner.seal: actor must be a non-empty string');
    const marginMs = input.marginMs ?? this.marginMs;
    if (typeof marginMs !== 'number' || !Number.isFinite(marginMs) || marginMs < 0) throw new RangeError('AuditChainOwner.seal: marginMs must be >= 0');
    const at = this.clock(input.now)();
    if (!(at instanceof Date) || Number.isNaN(at.getTime())) throw new RangeError('AuditChainOwner.seal: now must return a valid Date');

    // 1. Drain gate (every registered producer, fail closed). Nothing is written when it fails or cannot bound a cutoff.
    const drain = await this.gate.snapshot();
    if (!drain.ok) return { sealed: false, reason: 'DRAIN_UNAVAILABLE', seq: await this.lastSeq(chain), chain, unavailableProducers: drain.unavailable };
    // 2. Cutoff: min(now - marginMs, oldest pending/dead - 1 ms); PENDING_DRAIN when pending has no usable oldest.
    const decision = auditSealCutoff(at, marginMs, drain.state);
    if (!decision.ok) return { sealed: false, reason: 'PENDING_DRAIN', seq: await this.lastSeq(chain), chain, pendingDrain: { ...decision.pendingDrain } };
    const cutoff = decision.cutoff;
    // The engine computes its own cutoff as now() - marginMs; pin its clock so that equals our (possibly clamped) cutoff.
    const engineNow = () => new Date(cutoff.getTime() + marginMs);

    // 3-6. One owner transaction: advisory lock, checkpoint, seal audit row; all or nothing.
    return this.db.$transaction(async (tx) => {
      // The lock function returns void, which Prisma cannot deserialize as a selected column: select a count over the call instead (still the same transaction-scoped lock).
      await tx.$queryRawUnsafe('SELECT COUNT(*)::int AS n FROM (SELECT pg_advisory_xact_lock(hashtextextended($1, 0))) AS chain_lock', AUDIT_CHAIN_ADVISORY_PREFIX + chain);
      const store = new AuditChainStore(tx, chain);
      const r = await auditChain.sealAudit(store, chain, { marginMs, now: engineNow });
      if (r.sealed) {
        await tx.auditLog.create({
          data: {
            actor: input.actor,
            action: AUDIT_CHAIN_SEAL_ACTION[chain],
            resource: 'AuditChainCheckpoint',
            resourceId: auditChainSealResourceId(chain, r.seq),
            metadata: { rows: r.rows, upTo: r.upTo.toISOString() },
          },
        });
      }
      return { ...r, chain } as AuditChainSealResult;
    });
  }

  async verify(input: AuditChainVerifyInput): Promise<AuditChainVerifyResult> {
    if (!input || typeof input !== 'object') throw new TypeError('AuditChainOwner.verify: input is required');
    const chain = assertAuditChainId(input.chain);
    const marginMs = input.marginMs ?? this.marginMs;
    if (typeof marginMs !== 'number' || !Number.isFinite(marginMs) || marginMs < 0) throw new RangeError('AuditChainOwner.verify: marginMs must be >= 0');
    const at = this.clock(input.now)();
    if (!(at instanceof Date) || Number.isNaN(at.getTime())) throw new RangeError('AuditChainOwner.verify: now must return a valid Date');
    const store = new AuditChainStore(this.db, chain);
    const base = await auditChain.verifyAudit(store, chain, () => at);
    // "everything up to now - margin is sealed": no row after the last checkpoint cursor is at or before now - margin.
    const beyondMargin = await store.unsealedBefore(chain, new Date(at.getTime() - marginMs));
    const drain = await this.gate.snapshot();
    if (!drain.ok) {
      return { ...base, chain, pendingDrain: null, pendingDrainState: 'DRAIN_UNAVAILABLE', drainUnavailableProducers: drain.unavailable };
    }
    const held = drain.state.pending > 0 || beyondMargin > 0;
    return {
      ...base, chain,
      pendingDrain: held ? { pending: drain.state.pending, dead: drain.state.dead, oldest: drain.state.oldest } : null,
      pendingDrainState: held ? 'PENDING_DRAIN' : null,
    };
  }

  /**
   * Q-715 slice 3 (owner read op, read-only): the whole-chain drain snapshot — this owner's outbox plus every registered producer — exactly as the seal gate
   * sees it. `{ ok: true, state }` with the aggregate `{ pending, dead, oldest }`, or `{ ok: false, unavailable }` with the producer names. Never throws for a
   * producer failure (the gate refuses the seal); `AuditIntegrityService.ageAlert` renders an unavailable snapshot as CRITICAL DRAIN_UNAVAILABLE.
   */
  async drainSnapshot(): Promise<AuditDrainGateSnapshot> {
    return this.gate.snapshot();
  }

  /** Owner read op `auditChain.latest({ chain })`: one chain's latest checkpoint, never mixed with the other chain. Null only when the read succeeded and the chain has none. */
  async latest(input: AuditChainLatestInput): Promise<AuditChainLatest | null> {
    if (!input || typeof input !== 'object') throw new TypeError('AuditChainOwner.latest: input is required');
    const chain = assertAuditChainId(input.chain);
    try {
      const r = await this.db.auditChainCheckpoint.findFirst({ where: { orgId: chain }, orderBy: { seq: 'desc' }, select: { orgId: true, seq: true, upToAt: true, rowCount: true } });
      if (!r) return null;
      const upToAt = r.upToAt instanceof Date ? r.upToAt : new Date(r.upToAt);
      if (Number.isNaN(upToAt.getTime())) throw new Error('AuditChainOwner.latest: the checkpoint upToAt is not a usable date');
      return { orgId: chain, seq: r.seq, upToAt, rowCount: r.rowCount };
    } catch (e) {
      if (e instanceof AuditOwnerUnavailableError) throw e;
      throw new AuditOwnerUnavailableError(e);
    }
  }
}
