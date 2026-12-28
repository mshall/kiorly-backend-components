/**
 * Public façade of the P12-30-B owner-side admin slice + producer drain port (module `audit-outbox`; reachable from `@kiorly/platform/audit-outbox`).
 *
 * Deliberately NOT re-exported from `outbox-public.ts` / `audit-chain-public.ts`: the comms-core entry closure forbids `service-ports` and `ops`, and these
 * files import them. The audit-outbox entry is the one stable subpath for owner-app wiring.
 */
export { AuditChainAdminModule } from './audit-chain-admin.module';
export { CommsAuditAdminController, LegalSealVerifyAdminController } from './audit-chain-admin.controller';
export {
  AUDIT_DRAIN_PORT_NAME, AUDIT_DRAIN_PORT_OP, AUDIT_DRAIN_ERROR, assertAuditDrainPortInput, AuditDrainPortHandlers, AuditDrainPortModule,
  remoteAuditDrainProducer, type AuditDrainPortClient, type RemoteAuditDrainProducerOptions,
} from './audit-drain-port';

// P12-30-F1 (Q-040) owner read port `audit-chain-reader.latest`: the owner-side handler module + the Marketplace-side RemoteAuditChainReader (same audit-outbox entry,
// audit-outbox-public facade only: the comms-core closure must not grow service-ports).
export {
  AUDIT_CHAIN_READ_PORT_NAME, AUDIT_CHAIN_READ_PORT_OP, AUDIT_CHAIN_READ_ERROR, assertAuditChainReadPortInput, normalizeAuditChainLatestAnswer,
  toAuditChainLatestWire, AuditChainReadPortHandlers, AuditChainReadPortModule, RemoteAuditChainReader, auditChainReaderPortMode,
  assertAuditChainReaderPortConfig, type AuditChainLatestWire, type AuditChainReadPortClient, type RemoteAuditChainReaderOptions,
} from './audit-chain-read-port';
