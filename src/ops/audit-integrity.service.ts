import { Inject, Injectable, Optional } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import {
  AUDIT_CHAIN_KIORLY, AUDIT_CHAIN_OWNER, AUDIT_SEAL_MARGIN_MS, AuditChainOwner,
  type AuditChainDb, type AuditChainId, type AuditChainLatest, type AuditChainOwnerLike, type AuditChainSealResult, type AuditChainVerifyResult,
} from '../outbox/audit-chain/audit-chain-public';

/** Whole-log chain label (`kiorly`): every AuditLog row. The label lives in the owner chain contract (P12-30); the exported name is unchanged. */
export const AUDIT_ORG = AUDIT_CHAIN_KIORLY;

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

  /** Owner read op `auditChain.latest({ chain })`, defaulting to the whole-log chain `kiorly` (never mixes the two chains). */
  latest(input: { chain?: AuditChainId } = {}): Promise<AuditChainLatest | null> {
    return this.chainOwner.latest({ chain: input.chain ?? AUDIT_ORG });
  }
}
