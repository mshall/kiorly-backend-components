import { Inject, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  AUDIT_CHAIN_KIORLY, AUDIT_CHAIN_OWNER, AUDIT_SEAL_MARGIN_MS, AuditChainOwner,
  type AuditChainDb, type AuditChainId, type AuditChainLatest, type AuditChainOwnerLike, type AuditChainSealResult, type AuditChainVerifyResult,
  type AuditDrainGateSnapshot,
} from '../outbox/audit-chain/audit-chain-public';
import { auditAgeAlertRead, type AuditAgeAlertRead } from '../outbox/outbox-public';

/** Whole-log chain label (`kiorly`): every AuditLog row. The label lives in the owner chain contract (P12-30); the exported name is unchanged. */
export const AUDIT_ORG = AUDIT_CHAIN_KIORLY;

/** Q-715 slice 3: whole-chain audit age alert view (the shared read model plus the chain label). */
export interface AuditOwnerAgeAlert extends AuditAgeAlertRead {
  scope: 'owner-chain';
  chain: AuditChainId;
}

/**
 * G-P1-04 / E48 / P12-30: the Kiorly AuditLog becomes tamper-evident through the shared @kiorly/engines auditChain (the same seal and verify the
 * Pharmacy and Lab use). This is the OWNER-SIDE writer of the whole-log chain `kiorly`: seal delegates to the owner chain (AuditChainOwner), which
 * asks every registered audit producer for its non-SENT audit-event state, clamps the cutoff strictly below the oldest pending row, and inserts the
 * checkpoint AND its `audit.seal` row in ONE owner transaction (advisory lock per chain, ON CONFLICT DO NOTHING checkpoint insert).
 *
 * Bound by the owner composition only: `AuditChainOwnerModule.forRoot({ producers })` provides AUDIT_CHAIN_OWNER over the plain owner PrismaService.
 * When no owner chain is bound this service builds a local owner with an EMPTY producer registry: verify/latest still read the local database, but
 * seal returns DRAIN_UNAVAILABLE and writes nothing (fail closed: an ungated two-insert seal is no longer possible). No checkpoint payload is accepted
 * from a producer; no hash/checkpoint logic is duplicated here.
 */
@Injectable()
export class AuditIntegrityService {
  private readonly chainOwner: AuditChainOwnerLike;

  constructor(prisma: PrismaService, @Optional() @Inject(AUDIT_CHAIN_OWNER) owner?: AuditChainOwnerLike) {
    this.chainOwner = owner ?? new AuditChainOwner(prisma as unknown as AuditChainDb, []);
  }

  /** Drain-gated transactional seal of chain `kiorly`. Result = today's AuditSealResultDto shape plus `chain` and the additive PENDING_DRAIN / DRAIN_UNAVAILABLE reasons. */
  seal(actor: string, marginMs = AUDIT_SEAL_MARGIN_MS, now?: () => Date): Promise<AuditChainSealResult> {
    return this.chainOwner.seal({ chain: AUDIT_ORG, actor, marginMs, now });
  }

  /** Recompute every sealed segment over owner rows + checkpoints; additive pendingDrain / pendingDrainState (never a tampering failure). */
  verify(now?: () => Date): Promise<AuditChainVerifyResult> {
    return this.chainOwner.verify({ chain: AUDIT_ORG, now });
  }

  /**
   * Q-715 slice 3 (read-only): the whole-chain audit age alert. Read from the owner's drain snapshot (`owner.drainSnapshot()` — the owner outbox plus
   * every registered producer, exactly the state the seal gate sees) and evaluated with the shared `ageAlertForAudit` policy. Fail closed: a missing,
   * throwing, unavailable or unusable snapshot is CRITICAL `DRAIN_UNAVAILABLE` with `drain: null`; it is never OK and writes nothing.
   */
  async ageAlert(now: Date = new Date()): Promise<AuditOwnerAgeAlert> {
    if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error('auditAgeAlertRead: now must be a valid Date');
    let snapshot: AuditDrainGateSnapshot | null = null;
    let fallbackUnavailable: string[] | null = null;
    if (typeof this.chainOwner.drainSnapshot === 'function') {
      try {
        snapshot = await this.chainOwner.drainSnapshot();
      } catch {
        snapshot = null;
        fallbackUnavailable = ['<drain snapshot read failed>'];
      }
    } else {
      fallbackUnavailable = ['<no drain snapshot bound>'];
    }
    const read = auditAgeAlertRead(snapshot, now);
    const unavailableProducers = read.unavailableProducers.length > 0 ? read.unavailableProducers : (read.drain === null && fallbackUnavailable ? fallbackUnavailable : []);
    return { scope: 'owner-chain', chain: AUDIT_ORG, ...read, unavailableProducers };
  }

  /** Owner read op `auditChain.latest({ chain })`, defaulting to the whole-log chain `kiorly` (never mixes the two chains). */
  latest(input: { chain?: AuditChainId } = {}): Promise<AuditChainLatest | null> {
    return this.chainOwner.latest({ chain: input.chain ?? AUDIT_ORG });
  }
}
