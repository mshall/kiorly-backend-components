export { OutboxService, OUTBOX_MAX_ATTEMPTS, backoffMs, backoffJitteredMs, OUTBOX_LEASE_COLUMNS, outboxRelayConfig } from './outbox.service';
export { NonRetryableOutboxError, OutboxCancelledError, registerOutboxRetryPolicy, retryPolicyFor, retryDelayMs, outboxAttemptCaps } from './outbox-retry-policy';
export { AUDIT_DELIVERY_DEFAULTS, AUDIT_OUTBOX_TYPE, OUTBOX_DEAD_STATUSES, classifyAuditFailure, decideOutboxFailure, isAuditOutboxType, nextAuditDelivery } from './outbox-audit-delivery';
export type { AuditDeliveryAction, AuditDeliveryInput, AuditFailureClass, AuditFailureClassification, OutboxFailureDecision, OutboxFailureInput, OutboxFailureStatus } from './outbox-audit-delivery';
export {
  AUDIT_DURABILITY_DEFAULTS, ageAlertForAudit, auditRecoveryPlan, replayAuditRow,
  AUDIT_RECOVERY_DEFAULT_TAKE, AUDIT_RECOVERY_MAX_TAKE, auditAgeAlertRead, auditRecoveryRead, parseAuditRecoveryTake,
} from './outbox-audit-recovery';
export type {
  AuditDurabilityPolicy, AuditAgeState, AuditAgeAlert, AuditRecoveryRow, AuditRecoveryAction, AuditRecoveryPlan, AuditReplayResult,
  AuditDrainSnapshotLike, AuditAgeAlertThresholds, AuditAgeAlertRead, AuditRecoveryItem, AuditRecoverySummary, AuditRecoveryRead,
} from './outbox-audit-recovery';
export type { OutboxRetryPolicy } from './outbox-retry-policy';
export type { OutboxHandler, EnqueueInput, OutboxClaimMode, OutboxRelayConfig, OutboxRelayStats, OutboxTargetFilter } from './outbox.service';
export { claimBatch, completeClaimSent, completeClaimFailed, extendOutboxLease, expireExhaustedOutboxLeases, probeOutboxLeaseColumns, newOutboxOwnerId, outboxLeaseSchemaError, isSplitDataMode } from './outbox-claim';
export type { ClaimedOutboxRow, ClaimBatchOptions, OutboxAttemptCaps } from './outbox-claim';
export { OutboxModule } from './outbox.module';
export { emitInternalEvent, emitInternalEventSafe, INTERNAL_CONTRACT_EVENTS } from './internal-events';
export type { InternalContractEvent } from './internal-events';
export { ReplicaService, REPLICA_EVENT } from './data-split/replica';
export type { ReplicaChange } from './data-split/replica';
// W842: cross-DB event surface consumed by audit-outbox through this façade (additive).
export { CrossDbEvents, encodeTargets, consumeOnce } from './data-split/cross-db-events';
export type { XdbEvent } from './data-split/cross-db-events';
export { DataSplitModule } from './data-split/data-split.module';

// P12-30 owner audit chain (see audit-outbox/audit-outbox-public.ts; one implementation).
export * from './audit-chain/audit-chain-public';
