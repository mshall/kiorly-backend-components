import type { PrismaService } from '../prisma/prisma.service';
import {
  AUDIT_CHAIN_COMMS, AUDIT_SEAL_MARGIN_MS, AuditChainOwner,
  type AuditChainDb, type AuditChainOwnerLike, type AuditChainSealResult, type AuditChainVerifyResult,
} from '../outbox/audit-chain/audit-chain-public';

/** Checkpoint chain id of the communication audit trail (separate from the whole-log chain `kiorly` in ops/audit-integrity). The literal lives in the owner chain contract (P12-30). */
export const COMMS_AUDIT_CHAIN = AUDIT_CHAIN_COMMS;

/**
 * ADR-101 E48 / P12-30: a tamper-evident hash chain over the communication audit records only (AuditLog rows whose action starts with `comms.`:
 * request accepted or refused, routing, attempts, finals, opt-outs, template and sender decisions). Uses the shared @kiorly/engines auditChain
 * (same seal and verify as the Pharmacy, the Lab and the platform's whole-log chain); the storage and transaction logic lives in the owner-side
 * AuditChainOwner (outbox/audit-chain), not in a copy here. An edit, a delete or a back-dated insert of a comms row inside a sealed range is
 * detected and the failing segment named. Rows carry ids and codes only (never contact points or text), so the chain holds no personal data.
 *
 * OWNER-SIDE writer of chain `comms`: seal delegates to the bound owner chain (AUDIT_CHAIN_OWNER from AuditChainOwnerModule.forRoot({ producers })),
 * which asks every registered producer's drain state, clamps the cutoff strictly below the oldest pending/dead audit event and inserts the checkpoint
 * AND its `comms.audit_seal` row in ONE owner transaction. With no owner chain bound a local owner with an EMPTY producer registry is used: verify
 * still reads the local database, seal returns DRAIN_UNAVAILABLE and writes nothing (fail closed).
 */
export class CommsAuditChain {
  private readonly chainOwner: AuditChainOwnerLike;

  constructor(prisma: PrismaService, owner?: AuditChainOwnerLike) {
    this.chainOwner = owner ?? new AuditChainOwner(prisma as unknown as AuditChainDb, []);
  }

  /** Drain-gated transactional seal of chain `comms` (result shape plus `chain`; PENDING_DRAIN / DRAIN_UNAVAILABLE write nothing). */
  seal(actor: string, marginMs = AUDIT_SEAL_MARGIN_MS, now?: () => Date): Promise<AuditChainSealResult> {
    return this.chainOwner.seal({ chain: COMMS_AUDIT_CHAIN, actor, marginMs, now });
  }

  /** Recompute every sealed comms segment; additive pendingDrain / pendingDrainState, failures stay the tampering answer. */
  verify(now?: () => Date): Promise<AuditChainVerifyResult> {
    return this.chainOwner.verify({ chain: COMMS_AUDIT_CHAIN, now });
  }
}
