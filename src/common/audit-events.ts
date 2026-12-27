/**
 * Cross-database audit event type (P12-19 audit outbox). One literal shared by the outbox contract (`audit-outbox/audit-event.contract`)
 * and the owner chain drain gate (`outbox/audit-chain`), which sits in the `outbox` module so the comms-core entry closure does not grow.
 * The audit outbox contract re-exports this constant; a change to the wire type is a major version (same rule as before).
 */
export const AUDIT_RECORDED_EVENT = 'xdb.audit.recorded.v1';
