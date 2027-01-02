import { READ_OPS } from './owner-reads.port';
import { SERVICE_HANDLE_EXPOSURE } from './owner-port-catalogue';
import { SEND_SECURE_IDEMPOTENCY, receiveInboundHashBody, sendDirectHashBody, sendSecureHashBody } from './direct-send-port';
import type { OpDef, OwnerTokenPortName, PortDef, PortName } from '../../service-ports/service-ports-public';

/** The first batch of ports of design section 5. Timeouts are the HTTP adapter's; reads are not mutating, so they need no idempotency key. */
export const PORT_DEFS = {
  booking: {
    name: 'booking', callee: 'PROVIDER', description: 'BookingPort: the booking core, owned by the provider service (serves CLINIC_LINK and the marketplace)',
    ops: {
      quote: { mutating: false, timeoutMs: 4000 },
      hold: { mutating: true, timeoutMs: 8000 },
      confirm: { mutating: true, timeoutMs: 10000 },
      cancel: { mutating: true, timeoutMs: 8000 },
      reschedule: { mutating: true, timeoutMs: 8000 },
      statusByReference: { mutating: false, timeoutMs: 3000 },
    },
  },
  'provider-directory': {
    name: 'provider-directory', callee: 'PROVIDER', description: 'ProviderDirectoryPort: provider read model for marketplace search and profile pages',
    ops: { getProvider: { mutating: false, timeoutMs: 3000 }, search: { mutating: false, timeoutMs: 4000 }, availabilitySummary: { mutating: false, timeoutMs: 3000 } },
  },
  'patient-identity': {
    name: 'patient-identity', callee: 'SHARED', description: 'PatientIdentityPort: identity, consent and guardian checks (identity core stays SHARED)',
    // AH-C2 P12-11d: the four PatientProfile write commands. Mutating, idempotency key REQUIRED, NON-durable (never queued in the outbox: an owner outage is a typed 503 the caller retries with the same key). Design: AH_C2_P12_11D_OWNER_WRITE_TRANSACTION_DESIGN_2026-12-27.md.
    // AH-C2 P12-12d: addDependant, updateDependant, removeDependant (DW1 to DW3; DW4 stays inside performDeletion's W4 transaction). Same mutating, non-durable family. Design: AH_C2_P12_12D_DEPENDANT_WRITE_COMMANDS_DESIGN_2026-12-27.md.
    // Q-308 (C10 S3a): two CareFamilyGrant write commands (scope update and revoke) on the existing patient-identity port — mutating, 5000 ms, non-durable (idempotency key required).
    // Q-314 (C10 S3b): effectiveConsent read op — non-mutating 3000 ms, narrow { known, granted, version, asOf } answer (contract in patient/consent/consent-port.ts).
    // Q-693 (Option B): consentState read op — non-mutating 3000 ms, narrow { state, version, asOf } tri-state answer (contract in patient/consent/consent-tristate.ts).
    // Q-718 (founder batch 30 Dec, AH-C2-P12-12 F1/F5/F6/F7 dependant side): three additive read ops on the existing patient-identity port — dependantAuthority (derived status + reason codes + VIEW/BOOK/PAY/RESHARE booleans; no raw DOB-derived date), dependantLabels (authorised minor-name presentation: 1..100 ids, resolved name + relationship only), dependantBookingIdentity (owner-computed minimum booking identity: full name + gender only for an active verified guardian). No raw dateOfBirth/expiresAt/evidence in any answer; contract in patient/dependant-authority-ops.ts.
    // Q-718 (founder batch 30 Dec, AH-C2-P12-12 F2/F3/F4 follow-up): additive owner-side relationship ops on the existing patient-identity port — delegationDecision and relationshipReviewerProjection (non-mutating, 3000 ms), offboardingRevokeAccess (mutating, non-durable, 15000 ms; revoke-first ordering, session + token invalidation, reconciliation; existing offboardingRevokeRelationships unchanged) and offboardingReconciliation (non-mutating, 3000 ms). Contracts in relationships/relationship-owner-decision-ops.ts and service-ports/offboarding-access-*.ts.
    // Q-706 (C10 follow-up, Q-693 CONSENT_CHANGED Option 1 condition (b)): consentChanges read op — non-mutating 3000 ms, bounded change-feed page (limit 1..200, default 100) over ConsentRecord rows ordered by (createdAt asc, id asc) after a { createdAt, id } cursor; narrow { items[], nextCursor, hasMore } answer (contract in patient/consent/consent-change-feed.ts). Additive; does NOT enable any trigger.
ops: { resolveSubject: { mutating: false, timeoutMs: 3000 }, resolveSubjects: { mutating: false, timeoutMs: 5000 }, consentCheck: { mutating: false, timeoutMs: 3000 }, effectiveConsent: { mutating: false, timeoutMs: 3000 }, consentState: { mutating: false, timeoutMs: 3000 }, consentChanges: { mutating: false, timeoutMs: 3000 }, guardianCheck: { mutating: false, timeoutMs: 3000 }, guardianFacts: { mutating: false, timeoutMs: 3000 }, guardianSummary: { mutating: false, timeoutMs: 3000 }, dependantsLive: { mutating: false, timeoutMs: 5000 }, guardianDependantIds: { mutating: false, timeoutMs: 4000 }, dependantAuthority: { mutating: false, timeoutMs: 3000 }, dependantLabels: { mutating: false, timeoutMs: 3000 }, dependantBookingIdentity: { mutating: false, timeoutMs: 3000 }, delegationDecision: { mutating: false, timeoutMs: 3000 }, relationshipReviewerProjection: { mutating: false, timeoutMs: 3000 }, profileFacts: { mutating: false, timeoutMs: 3000 }, surgicalIntakeMissing: { mutating: false, timeoutMs: 3000 }, resolveSubByAccountId: { mutating: false, timeoutMs: 3000 }, displayNameProjection: { mutating: false, timeoutMs: 3000 }, resolveSubByPhone: { mutating: false, timeoutMs: 3000 }, confirmAddressPhone: { mutating: false, timeoutMs: 3000 }, maskedAccountCard: { mutating: false, timeoutMs: 3000 }, scanProfiles: { mutating: false, timeoutMs: 5000 }, contactChannelState: { mutating: false, timeoutMs: 3000 }, identityDowngraded: { mutating: false, timeoutMs: 3000 }, ensureProfile: { mutating: true, timeoutMs: 5000 }, updateProfile: { mutating: true, timeoutMs: 10000 }, incrementNoShow: { mutating: true, timeoutMs: 5000 }, performDeletion: { mutating: true, timeoutMs: 15000 }, offboardingRevokeRelationships: { mutating: true, timeoutMs: 10000 }, offboardingRevokeAccess: { mutating: true, timeoutMs: 15000 }, offboardingReconciliation: { mutating: false, timeoutMs: 3000 }, addDependant: { mutating: true, timeoutMs: 8000 }, updateDependant: { mutating: true, timeoutMs: 5000 }, removeDependant: { mutating: true, timeoutMs: 5000 }, updateCareFamilyGrantScopes: { mutating: true, timeoutMs: 5000 }, revokeCareFamilyGrant: { mutating: true, timeoutMs: 5000 }, passportRedeemComplete: { mutating: true, timeoutMs: 8000, retries: 0, idempotency: () => ({ ttlMs: 60_000, redactStored: (r: any) => ({ http: typeof r?.http === 'number' ? r.http : 200, body: { replayedWithheld: true } }), replayBody: (r: any) => ({ http: typeof r?.http === 'number' ? r.http : 200, body: { replayedWithheld: true } }) }) }, bookingIdentityOwner: { mutating: false, timeoutMs: 3000 }, dsarExportGenerateOwner: { mutating: true, timeoutMs: 15000, retries: 0 }, dsarExportStatusOwner: { mutating: false, timeoutMs: 3000 } },
  },
  pay: {
    name: 'pay', callee: 'SHARED', description: 'PayPort: deposit, capture, release and refund commands with business-derived idempotency keys (deposit:<bookingId>, capture:<bookingId>, release:<bookingId>:<kind>, refund-order:<paymentId>:<reason>)',
    ops: {
      intentForBooking: { mutating: false, timeoutMs: 3000 },
      createDeposit: { mutating: true, timeoutMs: 10000 },
      capture: { mutating: true, timeoutMs: 10000, durable: true },
      release: { mutating: true, timeoutMs: 10000, durable: true },
      refund: { mutating: true, timeoutMs: 10000, durable: true },
    },
  },
  // AH-C2 F1 lift (W544, PayOwnerPort): a service whose database does not own the Pay ledger asks the single Pay owner for every money write. Callee SHARED (SEPARATION_PEER_SHARED_URL). Every state-changing op needs the business key (deposit:<bookingId>, refund:<bookingId>:<reason> ...), the owner replays it; tenant (product, tenantRef) is part of every command (getPaymentTenant resolves tenantRef from paymentId for F4 routing).
  'pay-owner': {
    name: 'pay-owner', callee: 'SHARED', description: 'PayOwnerPort: intent, refund, release, capture, payout request and pay link commands of a service that does not own the Pay ledger; tenant scoped, idempotent, never card data',
    ops: {
      getIntent: { mutating: false, timeoutMs: 4000 },
      getPaymentTenant: { mutating: false, timeoutMs: 4000 },
      createIntent: { mutating: true, timeoutMs: 12000 },
      refund: { mutating: true, timeoutMs: 12000 },
      release: { mutating: true, timeoutMs: 10000 },
      capture: { mutating: true, timeoutMs: 10000 },
      hold: { mutating: true, timeoutMs: 10000 },
      requestPayout: { mutating: true, timeoutMs: 15000 },
      createPayLink: { mutating: true, timeoutMs: 8000 },
    },
  },
  // AH-C2 Q-043 (item 6 PR A): narrow owner port for the 4 group 4/5 admin probes (PayWebhookInbox list/drain, PspSetting view, MarketplaceCommissionRule list). Callee SHARED, flags SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE / _SERVE default OFF, drain non-durable. Literal ops keep pay-admin-owner-port -> port-config -> port-definitions acyclic.
  'pay-admin-owner': {
    name: 'pay-admin-owner', callee: 'SHARED', description: 'PayAdminOwnerPort: webhook inbox list/drain, PSP settings view and marketplace commission rules list of the PLATFORM owner; fail closed, narrow fields only',
    ops: {
      payWebhookInboxList: { mutating: false, timeoutMs: 4000 },
      payWebhookInboxDrain: { mutating: true, timeoutMs: 15000 },
      pspSettingsView: { mutating: false, timeoutMs: 4000 },
      marketplaceCommissionRules: { mutating: false, timeoutMs: 4000 },
    },
  },
  // Q-770 (owner-side PSP ingress; Q-338 D-3 slice 1(d)): the PLATFORM owner's verified PSP webhook ingress. ONE mutating, non-durable op: the owner verifies the signature against its own PspSetting (PayService.handlePspWebhook), dedupes on (psp, provider event id) through the existing PayWebhookInbox unique row and acks { status, durable: true } only after a durable row. Callee SHARED; SERVE flag SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE default OFF, caller routing reuses the pay-admin-owner caller mode (no new caller flag); MOCK PSP only; query values never logged. Literal ops keep pay-ingress-owner-contract -> port-config -> port-definitions acyclic.
  'pay-ingress-owner': {
    name: 'pay-ingress-owner', callee: 'SHARED', description: 'PayIngressOwnerPort: owner-side verified PSP webhook ingress (signature against the owner PspSetting, durable inbox dedupe on (psp, provider event id), fail closed, no query/header logging)',
    ops: {
      acceptPspWebhook: { mutating: true, timeoutMs: 15000 },
    },
  },
  // AH-C2 Phase B W1 G2 (W771, CommsOwnerPort): a service whose database does not hold Message and NotificationPreference reads the inbox, switches, counts and delivery status, and changes a switch, through the comms owner. Callee SHARED. Reads fail closed (typed 503, never a default); commands need one key per logical call.
  'comms-owner': {
    name: 'comms-owner', callee: 'SHARED', description: 'CommsOwnerPort: inbox, channel switches, frequency counts, delivery status, switch changes and the push-device registry of the comms owner; subject scoped, fail closed, one-way consent ratchet, never an address or a message body (push tokens cross only the sender reads activeDevices/devicesByIds, never logged)',
    ops: {
      getPreferences: { mutating: false, timeoutMs: 3000 },
      listInApp: { mutating: false, timeoutMs: 4000 },
      countRecent: { mutating: false, timeoutMs: 3000 },
      marketingSentSince: { mutating: false, timeoutMs: 3000 },
      messageStatus: { mutating: false, timeoutMs: 3000 },
      activeTemplate: { mutating: false, timeoutMs: 3000 },
      activeDevices: { mutating: false, timeoutMs: 3000 },
      listDevices: { mutating: false, timeoutMs: 3000 },
      devicesByIds: { mutating: false, timeoutMs: 3000 },
      deviceById: { mutating: false, timeoutMs: 3000 },
      listSuppressions: { mutating: false, timeoutMs: 4000 },
      suppressionStatus: { mutating: false, timeoutMs: 3000 },
      setPreference: { mutating: true, timeoutMs: 8000 },
      markRead: { mutating: true, timeoutMs: 5000 },
      requeueFailed: { mutating: true, timeoutMs: 10000 },
      addSuppression: { mutating: true, timeoutMs: 5000 },
      liftSuppression: { mutating: true, timeoutMs: 5000 },
      revokeDevice: { mutating: true, timeoutMs: 5000 },
    },
  },
  // A0G-06 P1a (design AH_C2_G1_JIT_GRANT_PORT_DESIGN, ADMIN_A0G06): ONE read-only op, answered by the PLATFORM owner of the JIT grants as signed data. No write op exists or may be added here. INTERNAL until P1b: no handler is registered and the serve flag SEPARATION_PORT_JIT_GRANT_OWNER_SERVE is unset, so the port server answers 404 PORT_NOT_SERVED.
  'jit-grant-owner': {
    name: 'jit-grant-owner', callee: 'SHARED', description: 'Active JIT grants of one workforce subject, use-time validated and scope filtered per grant by the owner; read-only, signed answer, no justification text on the wire',
    ops: { activeGrantsFor: { mutating: false, timeoutMs: 500 } },
  },
  // AH-C2 V22.5 CP-16b (W768 residual): the control-plane owner keeps ProductRegistration. ONE read-only op answers the product-key HMAC secret of an active registration (or null); a service whose database does not hold the platform tables resolves it through this port instead of reading ProductRegistration locally. Callee SHARED (the kernel owner). Default OFF (SEPARATION_PORT_PRODUCT_KEY_OWNER_REMOTE / _SERVE unset).
  'product-key-owner': {
    name: 'product-key-owner', callee: 'SHARED', description: 'ProductKeyOwnerPort: active product-key registration lookup for HMAC verification (control plane owner); read-only, exact keyId only, never a list and never a registration row',
    ops: { productSecret: { mutating: false, timeoutMs: 3000 } },
  },
  // AH-C2 P12-30-B (AuditChainCheckpoint owner chain): the audit-chain owner's drain gate asks EVERY registered audit producer (callee MARKETPLACE, the producer zone)
  // for its UNBOUNDED non-SENT audit-event state { pending, dead, oldest } (same predicate as auditDrainState: xdb.audit.recorded.v1, status <> 'SENT', DEAD included,
  // no end-of-day bound). ONE read-only op; the owner never sends a checkpoint or any count it claims. Default OFF: SEPARATION_PORT_AUDIT_DRAIN_REMOTE=true on the owner
  // caller, SEPARATION_PORT_AUDIT_DRAIN_SERVE=true on the serving producer. A failure is DRAIN_UNAVAILABLE at the gate (no checkpoint, no seal row).
  'audit-drain': {
    name: 'audit-drain', callee: 'MARKETPLACE', description: 'AuditDrainPort: unbounded non-SENT audit-outbox state (pending, dead, oldest) of one producer; read-only, owner pull, never a checkpoint payload',
    ops: { state: { mutating: false, timeoutMs: 2500 } },
  },
  // AH-C2 P12-30-F1 (Q-040): the Marketplace legal dashboard `auditSeal` card reads ONE chain's latest audit-chain checkpoint from the audit-chain owner (callee SHARED,
  // the kernel owner) through the signed service-ports: ONE read-only op `latest({ chain })` answered from the AUDIT_CHAIN_READER the AuditChainOwnerModule provides.
  // Default OFF: SEPARATION_PORT_AUDIT_CHAIN_READER_REMOTE=true on the Marketplace caller, SEPARATION_PORT_AUDIT_CHAIN_READER_SERVE=true on the owner. A failure is
  // AUDIT_CHAIN_UNAVAILABLE on the owner side and AuditOwnerUnavailableError on the caller side -> the dashboard's explicit `unavailable` state, never null/0.
  'audit-chain-reader': {
    name: 'audit-chain-reader', callee: 'SHARED', description: 'AuditChainReader: latest audit-chain checkpoint of one chain label (kiorly or comms) as { orgId, seq, upToAt, rowCount } or null; read-only, chain-scoped, never a write',
    ops: { latest: { mutating: false, timeoutMs: 2500 } },
  },
  notify: {
    name: 'notify', callee: 'SHARED', description: 'NotifyPort: the single communication layer stays the only sender; callers queue a notification request',
    ops: {
      send: { mutating: true, timeoutMs: 5000, durable: true },
      /** P12-02-4a: raw sends of the non-SECURITY purposes (durable, outbox retry; contract `direct-send-port.ts`). No handler is wired yet (501) and the serve flag is OFF. */
      sendDirect: { mutating: true, timeoutMs: 5000, durable: true, hashBody: (i: any) => sendDirectHashBody(i) }, // P12-02 BC-2: issuedAt is not part of the idempotency hash
      /** P12-02-4a: SECURITY purposes only. NOT durable (never an outbox row), no transport retry, own timeout (the failover walk), keyed idempotency hash, three-field stored answer kept 15 minutes. */
      /** P12-02-4a: the Marketplace WhatsApp inbound route records the IN row at the owner. Non-durable (the provider retries); keyed hash so the stored record holds no message text. */
      receiveInbound: { mutating: true, timeoutMs: 5000, hashBody: (i: any, _raw: string, ctx: { secret?: string; idempotencyKey?: string }) => receiveInboundHashBody(i, ctx) },
      sendSecure: { mutating: true, timeoutMs: 8000, retries: 0, hashBody: (i: any, _raw: string, ctx: { secret?: string; idempotencyKey?: string }) => sendSecureHashBody(i, ctx), idempotency: () => SEND_SECURE_IDEMPOTENCY },
    },
  },
} as unknown as Record<PortName, PortDef>; // the owner ports are added below, per zone

const ownerReadOps = { zoneRead: { mutating: false, timeoutMs: 5000 }, ownedRead: { mutating: false, timeoutMs: 5000 }, accessRead: { mutating: false, timeoutMs: 5000 } };
const ownerWriteOps = { accessWrite: { mutating: true, timeoutMs: 8000 } };
const handleOps = { read: { mutating: false, timeoutMs: 5000 }, command: { mutating: true, timeoutMs: 10000, idempotency: (i: { key?: string; method?: string }) => (i?.key && i?.method ? SERVICE_HANDLE_EXPOSURE[i.key]?.idempotency?.[i.method] : undefined) } satisfies OpDef };
const ownerPorts = (zone: 'PROVIDER' | 'MARKETPLACE'): Record<string, PortDef> => {
  const z = zone.toLowerCase();
  return {
    [`owner-read-${z}`]: { name: `owner-read-${z}` as PortName, callee: zone, description: `Reads of ${zone}-owned tables: ZoneReads models, owner read views and the read operations of the owner access port (allow-listed per table, read operations only)`, ops: ownerReadOps },
    [`owner-write-${z}`]: { name: `owner-write-${z}` as PortName, callee: zone, description: `Writes to ${zone}-owned tables through the owner access port (allow-listed per table and operation; an idempotency key is required; never inside a caller transaction)`, ops: ownerWriteOps },
    [`service-handle-${z}`]: { name: `service-handle-${z}` as PortName, callee: zone, description: `Service handles owned by ${zone} (SVC tokens), only the methods the owner exposes (read or command)`, ops: handleOps },
  };
};
Object.assign(PORT_DEFS, ownerPorts('PROVIDER'), ownerPorts('MARKETPLACE'));
// AH-C2 P12-09: the PLATFORM owner zone has ONE port, read only (callee SHARED: SEPARATION_PEER_SHARED_URL, flags SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE / _SERVE, default OFF). No write and no handle port exists for it.
Object.assign(PORT_DEFS, {
  // Q-139 group 9 (ruling 20260101T0926Z; Q-1139 R1): ONE dedicated owner op `opsQueueBoard` for the Operations Center queue board — closed caller+filters input, owner role re-check, owner parseFilters/clock and the single internal.queue_board_viewed audit row written by OpsQueueBoardService.board(). dashboardRead is NOT widened. Registered only while the port is served (SERVE flag, default OFF). `retries: 0`: the op is non-mutating but NOT side-effect free — each invocation writes one audit row, so the transport must never replay it even when the owner answer fails after the board ran; exactly one HTTP request per call.
  'owner-read-platform': { name: 'owner-read-platform' as PortName, callee: 'SHARED', description: 'Reads of PLATFORM-owned identity tables through ZoneReads (allow-listed per model AND per read operation, never a wildcard; a model or operation outside the allow-list is refused), typed owner dashboard reads through dashboardRead (closed query kinds, non-mutating, owner-bound Prisma only) and the dedicated owner queue-board read through opsQueueBoard (closed caller+filters input, owner role re-check; non-mutating declaration, the owner records its single read-audit row)', ops: { zoneRead: ownerReadOps.zoneRead, dashboardRead: { mutating: false, timeoutMs: 5000 }, opsQueueBoard: { mutating: false, timeoutMs: 10000, retries: 0 } } },
});

/** DS-5c single-token owner ports: the same READ_OPS the in-process `readOnlyView` exposes; the write port only answers `updateMany`. */
const tokenReadOps = Object.fromEntries(READ_OPS.map((op) => [op, { mutating: false, timeoutMs: 5000 } satisfies OpDef])) as Record<string, OpDef>;
const tokenPorts: Record<OwnerTokenPortName, PortDef> = {
  'owner-booking-event-reads': {
    name: 'owner-booking-event-reads', callee: 'PROVIDER',
    description: 'BOOKING_EVENT_READS token: read operations of the PROVIDER-owned BookingEvent table through the owner read view (same methods as readOnlyView(p.bookingEvent, READ_OPS))',
    ops: tokenReadOps,
  },
  'owner-booking-intent-reads': {
    name: 'owner-booking-intent-reads', callee: 'PROVIDER',
    description: 'BOOKING_INTENT_READS token: read operations of the PROVIDER-owned BookingIntent table through the owner read view (same methods as readOnlyView(p.bookingIntent, READ_OPS))',
    ops: tokenReadOps,
  },
  'owner-booking-intent-tx': {
    name: 'owner-booking-intent-tx', callee: 'PROVIDER',
    description: 'BOOKING_INTENT_TX token: count (a read of committed state) and updateMany (a state change that needs an idempotency key) of BookingIntent, executed by the owner in ITS OWN transaction; the caller transaction never crosses',
    ops: { count: { mutating: false, timeoutMs: 5000 }, updateMany: { mutating: true, timeoutMs: 8000 } },
  },
  'owner-provider-directory-reads': {
    name: 'owner-provider-directory-reads', callee: 'PROVIDER',
    description: 'PROVIDER_DIRECTORY_READS token: read operations of the PROVIDER-owned Provider directory through the owner read view (same methods as readOnlyView(p.provider, READ_OPS))',
    ops: tokenReadOps,
  },
  'owner-provider-index-writes': {
    name: 'owner-provider-index-writes', callee: 'PROVIDER',
    description: 'PROVIDER_INDEX_WRITES token: the provider slot-index write (updateMany) through the owner binding; a state change, so an idempotency key is required',
    ops: { updateMany: { mutating: true, timeoutMs: 8000 } },
  },
};
Object.assign(PORT_DEFS, tokenPorts);
export const PORT_NAMES = Object.keys(PORT_DEFS) as PortName[];
