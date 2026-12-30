export { ServicePortsModule } from './service-ports.module';
export { PortClients, type PortClient, type CallOptions } from './port-clients';
export { PortRegistry } from './port-registry';
export { PORT_DEFS, PORT_NAMES } from './port-definitions';
export { PortError, PortUnavailableError, PortNotWiredError, PORT_PATH_PREFIX, portPath, wire, type PortName, type PortDef, type OpDef, type PortHandler, type OwnerTokenPortName } from './port-contract';
export { isPortRemote, isPortServed, portTransportMode, assertPortTransportConfig, type PortTransportMode } from './port-config';
export { OwnerClientsModule } from './owner-clients.module';
export { remoteProviderRegistry } from './provider-registry-remote';
export { OwnerPortRemote, remoteZoneReader, remoteOwnedReads, remoteAccess, remoteServiceHandle, remoteBookingEventReads, remoteBookingIntentReads, remoteBookingIntentTx, remoteProviderDirectoryReads, remoteProviderIndexWrites, ownerPortHttpError, ownerAccessCompensationRunner } from './owner-port-clients';
export { OwnerPortHandlers } from './owner-port-handlers';
export { OWNER_ACCESS_FLOW, OwnerAccessFlow, runOwnerAccessFlow, runOwnerAccessTx, ownerAccessScope, type OwnerAccessScope } from './owner-access-flow';
export { OwnerAccessOutbox, OWNER_ACCESS_INTENT_MAX_ATTEMPTS, OWNER_ACCESS_INTENT_GRACE_MS, type OwnerAccessCompensationRunner, type OwnerAccessCompensationStep, type OwnerAccessIntentPrisma, type OwnerAccessIntentRecord, type OwnerAccessIntentRow } from './owner-access-outbox';
export { encodeWire, decodeWire } from './port-wire-codec';
export { HttpPortTransport } from './http-port-transport';
export { MemoryPortStateStore, KvPortStateStore, PortStateStore } from './port-state-store';
export { CircuitBreaker } from './circuit-breaker';
export { signPortRequest, verifyPortRequest, bodyHash, IDEMPOTENCY_HEADER, PORT_MAX_SKEW_MS } from './port-signing';
export { peerUrl, portSecrets, allowedCallers, callerName, OP_ALLOWED_CALLERS_FLAG, CALLER_SCOPED_OPS, opAllowedCallers, callerAllowedForOp, assertPortCallerPolicy, type Env } from './port-config';
export type { PortCallContext } from './port-contract';
export type { TransportOptions } from './http-port-transport';
export { execIdempotent, type IdempotencyOptions } from './idempotent-exec';
export { validateOffboardingRevokeInput, type OffboardingRevokeInput, type OffboardingRevokeAnswer } from './offboarding-revoke-contract';
export { revokeOffboardingRelationships } from './offboarding-relationship-store';
export { createLocalScopedZoneReader, registerLocalPlatformScopedReaders, PlatformScopedLocalReadsAdapter } from './platform-model-reader';
export { PortServerController } from './port-server';
// P12-02-1: the notify route step, its installer and its error codes (REMOTE notify only; default LOCAL installs nothing)
export { installNotifyRoute, NotifyRouteInstaller, NOTIFY_ROUTE_ROUTED, NOTIFY_ROUTE_DENIED, NOTIFY_ROUTE_ERROR, type NotifyRouteOptions, type NotifyRouteInstallation, type NotifyRouteDenied } from './notify-route';
export { PATIENT_IDENTITY_MARKET_RESOLVER, PATIENT_MARKET_SIGNAL_VAR, asMarketCode, defaultPatientIdentityMarket, isPatientMarketSignalOff, type PatientIdentityMarketResolver } from './patient-identity-market';
// P12-02 BC-1 (F-7): the direct-send contract and the per-op mode readers, so a consumer never imports a sub-path
export { isOpRemote, isOpServed } from '../common/ports/port-config';
export { assertWaConversationRemote, WA_CONVERSATION_REMOTE_FLAG } from '../common/ports/port-config';
export { KvInboundMarkerStore, INBOUND_MARKER_CLAIM_TTL_MS, INBOUND_MARKER_DONE_TTL_MS, inboundMarkerKey, type InboundMarkerOutcome, type InboundMarkerState } from './inbound-marker';
export {
  DIRECT_SEND_CONVERSATIONAL, DIRECT_SEND_ERROR, DIRECT_SEND_LIMITS, DIRECT_SEND_PURPOSE_CLASS, DIRECT_SEND_PURPOSE_ORDER, DirectSendInputError, assertSendDirectInput, assertSendSecureInput, sendDirectHashBody,
  type SendDirectInput, type SendSecureInput, type DirectSendOp,
} from '../common/ports/direct-send-port';
