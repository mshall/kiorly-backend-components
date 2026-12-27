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
