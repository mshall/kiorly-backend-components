export { OutboxService, OUTBOX_MAX_ATTEMPTS, backoffMs, backoffJitteredMs, OUTBOX_LEASE_COLUMNS, outboxRelayConfig } from './outbox.service';
export type { OutboxHandler, EnqueueInput, OutboxClaimMode, OutboxRelayConfig, OutboxRelayStats, OutboxTargetFilter } from './outbox.service';
export { claimBatch, completeClaimSent, completeClaimFailed, extendOutboxLease, expireExhaustedOutboxLeases, probeOutboxLeaseColumns, newOutboxOwnerId, outboxLeaseSchemaError, isSplitDataMode } from './outbox-claim';
export type { ClaimedOutboxRow, ClaimBatchOptions } from './outbox-claim';
export { OutboxModule } from './outbox.module';
export { emitInternalEvent, emitInternalEventSafe, INTERNAL_CONTRACT_EVENTS } from './internal-events';
export type { InternalContractEvent } from './internal-events';
// W842: cross-DB event surface consumed by audit-outbox through this façade (additive).
export { CrossDbEvents, encodeTargets, consumeOnce } from './data-split/cross-db-events';
export type { XdbEvent } from './data-split/cross-db-events';
export { DataSplitModule } from './data-split/data-split.module';
