import { createHash, randomUUID } from 'node:crypto';
import { BOOKING_EVENT_READS, BOOKING_INTENT_READS, BOOKING_INTENT_TX, MARKETPLACE_OWNED_ACCESS_OPS, MARKETPLACE_OWNED_DELEGATES, PROVIDER_DIRECTORY_READS, PROVIDER_INDEX_WRITES, PROVIDER_OWNED_ACCESS_OPS, PROVIDER_OWNED_DELEGATES, READ_OPS } from './owner-reads.port';
import { AVAILABILITY_DECISIONS } from './availability.port';
import { RECORDS_RELAY } from './records-relay.port';
import { BOOKING_GROWTH, CORPORATE_BENEFIT_PORT, GROWTH_FACTS, PAYMENT_SIGNALS_PORT, PRODUCT_GROWTH, REWARDS_PORT, SPONSORED_DISCOUNT_PORT, SPONSORED_PAY_PORT } from './growth.port';
import { CROSS_PRODUCT_EVENTS } from './cross-product-events.port';
import { GROWTH_REVENUE } from './growth-revenue.port';
import type { ZoneReadModel } from '../../prisma/zone-reads';
import type { OwnerTokenPortName } from '../../service-ports/service-ports-public';
import type { IdempotencyOptions } from '../../service-ports/service-ports-public';

/** PLATFORM (AH-C2 P12-09, additive): the identity tables the shared platform owns (PatientProfile and, later, Dependant and IdentityRelationship). It is a READ-ONLY owner zone here: it has `owner-read-platform` (callee SHARED) and no owned delegates, no access ops, no write or handle port. */
export type OwnerZone = 'PROVIDER' | 'MARKETPLACE' | 'PLATFORM';
export const zoneSlug = (z: OwnerZone) => z.toLowerCase() as 'provider' | 'marketplace' | 'platform';

/** Every operation a ZoneReads reader exposes (ZoneReader<D> is Pick<delegate, ReadOp>). */
export const ZONE_READ_OPS = ['findMany', 'findFirst', 'findFirstOrThrow', 'findUnique', 'findUniqueOrThrow', 'count', 'aggregate', 'groupBy'] as const;
const READ_SET = new Set<string>([...ZONE_READ_OPS, ...READ_OPS]);
export const isReadOp = (op: string) => READ_SET.has(op);
export const isOrThrowOp = (op: string) => op === 'findFirstOrThrow' || op === 'findUniqueOrThrow';

/**
 * The zone that OWNS each ZoneReads model = the zone of the module that registers its reader (`ZoneReads.provide`). A remote reader calls that zone's
 * service. The unit suite re-derives this table from the adapters and boundaries/classification.json, so it cannot drift silently.
 */
export const ZONE_READ_OWNER: Record<ZoneReadModel, OwnerZone> = {
  BookingIntent: 'PROVIDER', ReconciliationRun: 'PROVIDER', PharmacyOrder: 'PROVIDER', Provider: 'PROVIDER', MasterOrganization: 'PROVIDER', RegistryFacility: 'PROVIDER',
  RegistryBranch: 'PROVIDER', RegistryPractitioner: 'PROVIDER', RegistryAffiliation: 'PROVIDER', IdentityRegistration: 'PROVIDER', PartnerConnection: 'PROVIDER',
  ProviderApplication: 'PROVIDER', ProviderOpsCase: 'PROVIDER', ProviderSuccessSignal: 'PROVIDER', KiorlyPlanPriceProposal: 'PROVIDER', ImagingFacilityRecord: 'PROVIDER',
  LabFacilityRecord: 'PROVIDER', LabBooking: 'PROVIDER', VerticalBooking: 'PROVIDER',
  GrowthCampaign: 'MARKETPLACE', GrowthCampaignApproval: 'MARKETPLACE', GrowthProviderProspect: 'MARKETPLACE', GrowthRevenueFact: 'MARKETPLACE', GrowthVisitorConsent: 'MARKETPLACE',
  CorporateLead: 'MARKETPLACE', SponsoredPromotionProjection: 'MARKETPLACE', SeoQualityReport: 'MARKETPLACE', GrowthConfigVersion: 'MARKETPLACE', GrowthActivityPolicyVersion: 'MARKETPLACE', MarketOnboardingPlan: 'MARKETPLACE',
  CustomerSuccessAccount: 'MARKETPLACE', RewardLedgerEntry: 'MARKETPLACE', RefundDestinationChoice: 'MARKETPLACE', SeoSettingVersion: 'MARKETPLACE', RaAgreement: 'MARKETPLACE', TravelSupplierContract: 'MARKETPLACE',
  TravelAgency: 'MARKETPLACE', TravelAgencyMember: 'MARKETPLACE', Lead: 'MARKETPLACE', OpsStaffContact: 'MARKETPLACE', PartnerLead: 'MARKETPLACE', PartnerFunnelMark: 'MARKETPLACE',
  SurgicalCase: 'MARKETPLACE', SurgicalActorScope: 'MARKETPLACE', FollowUpReminder: 'MARKETPLACE', SharedRecord: 'MARKETPLACE', PatientInsuranceMembership: 'MARKETPLACE',
  PartnerRegistration: 'PROVIDER', // F-01 / D10 (W260): the provider owns the partner registry
  PatientProfile: 'PLATFORM', // AH-C2 P12-09: the shared platform owns the identity profile; a remote read is allow-listed below
  IdentityRelationship: 'PLATFORM', // AH-C2 P12-13b: scoped findMany only (ENTITY_SET scope, 14-column policy)
};

/**
 * Per-model allow-list of read operations for a model owned by the PLATFORM zone (never a wildcard). A PLATFORM model with no entry here allows NO operation (fail closed).
 * The PROVIDER and MARKETPLACE models are not listed: they keep the full ZONE_READ_OPS set exactly as before. Narrowing the returned FIELDS is the owner handler's job (P12-10).
 */
export const PLATFORM_ZONE_READ_ALLOW: Partial<Record<ZoneReadModel, readonly (typeof ZONE_READ_OPS)[number][]>> = {
  PatientProfile: ['findUnique', 'findFirst', 'findMany', 'count'],
  IdentityRelationship: ['findMany'],
};
/** True when `op` may be called remotely on `model`: the whole read set for a PROVIDER/MARKETPLACE model (unchanged), only the listed operations for a PLATFORM model. Unknown model or operation: false. */
export function isZoneReadOpAllowed(model: string, op: string): boolean {
  if (!Object.prototype.hasOwnProperty.call(ZONE_READ_OWNER, model)) return false; // own keys only: 'toString' or '__proto__' is not a model
  const owner = (ZONE_READ_OWNER as Record<string, OwnerZone>)[model];
  if (owner === 'PLATFORM') return Object.prototype.hasOwnProperty.call(PLATFORM_ZONE_READ_ALLOW, model) && ((PLATFORM_ZONE_READ_ALLOW as Record<string, readonly string[]>)[model]).includes(op);
  return (ZONE_READ_OPS as readonly string[]).includes(op);
}

export const OWNED_DELEGATES: Record<OwnerZone, readonly string[]> = { PROVIDER: PROVIDER_OWNED_DELEGATES, MARKETPLACE: MARKETPLACE_OWNED_DELEGATES, PLATFORM: [] };
export const ACCESS_OPS: Record<OwnerZone, Record<string, readonly string[]>> = { PROVIDER: PROVIDER_OWNED_ACCESS_OPS, MARKETPLACE: MARKETPLACE_OWNED_ACCESS_OPS, PLATFORM: {} };

/**
 * Service handles (SVC tokens) another zone may call over HTTP, and which methods. Nothing else is reachable: a handle method is exposed on purpose, by
 * adding it here with the owner. `read` methods are safe to repeat; `command` methods change state and need an idempotency key (generated per logical call).
 * The first batch exposes read methods only (the catalogue and booking lookups the marketplace uses); commands stay on the booking/pay/notify ports.
 */
/** `bestEffort` lists COMMAND methods whose remote failure must never break the caller (pure telemetry or a derived value that heals on the next write): the client logs a warning and answers `undefined`. */
export interface HandleExposure {
  zone: OwnerZone; read: readonly string[]; command: readonly string[]; bestEffort?: readonly string[];
  /** per command method: how its idempotent answer is stored (a one-time secret stays out of the stored copy, see IdempotencyOptions) */
  idempotency?: Record<string, IdempotencyOptions>;
  /**
   * per command method: how the caller's argument list becomes the wire arguments plus the BUSINESS idempotency key (docs/PROVIDER_INTENTS_CONTRACT.md). It drops the caller's `db`/transaction
   * argument (a transaction never crosses services) and takes the key from the call itself, so a retry from another process replays instead of repeating. Without it the key is random per call.
   */
  wire?: Record<string, (args: unknown[]) => { args: unknown[]; businessKey: string }>;
  /** methods that register a callback in the CALLER's own process (a function never crosses a wire): the remote client answers them with a local no-op instead of a typed 501 */
  localNoop?: readonly string[];
  /** the owner-side container token when it is not SVC[key] (a port token such as RECORDS_RELAY): the owner serves that binding, the caller binds its remote client to the same token */
  token?: symbol | string;
  /**
   * explicitly optional enrichment (never a gate): when the owner is unreachable or refuses, the remote client answers this default instead of throwing (and logs). Everything NOT listed
   * here fails closed with the typed 503.
   */
  soft?: Record<string, 'ignore' | 'empty'>;
  /**
   * command methods whose owner implementation takes the caller's transaction as its FIRST argument (a Prisma tx client): the wire drops that argument (see `wire`), and the OWNER runs the method inside
   * its own transaction on its own database (all-or-nothing there). The caller's transaction does not span services; the keyed idempotent replay makes the caller's retry converge.
   */
  tx?: readonly string[];
}
const digest = (v: unknown): string => createHash('sha256').update(JSON.stringify(v ?? null)).digest('hex').slice(0, 40);
/** Marketplace handle keys that are intentionally NOT exposed over a wire: they take a callback or are a plain function, so the provider keeps a local no-op or default. */
export const MARKETPLACE_LOCAL_ONLY_HANDLES: readonly string[] = ['surgicalCare', 'policyNow', 'fraudScorer', 'opsTrust'];
export const SERVICE_HANDLE_EXPOSURE: Record<string, HandleExposure> = {
  // Stage 1 of the provider removal (docs/PROVIDER_PORTS_WIRE_CONTRACT.md): read methods the marketplace and shared zones call. Commands (track, updateRating, recordFromReview) follow in stage 2.
  // OPS_CATALOG (opsList, syncOnce, homeGateMetric) is the same owner service seen through the ops token: reads here, syncOnce a strict command with a key per call.
  catalog: { zone: 'PROVIDER', read: ['getRow', 'search', 'slots', 'careTypeEnabled', 'opsList', 'homeGateMetric'], command: ['track', 'updateRating', 'syncOnce'], bestEffort: ['track', 'updateRating'] },
  surveys: { zone: 'PROVIDER', read: ['verify', 'displayName'], command: ['recordFromReview'] },
  waitlist: { zone: 'PROVIDER', read: [], command: ['join'] },
  // LAB_CLINIC_RELAY (the diagnostics webhook routes call it): forwardToClinic is keyed by the event id; without one the key is per call (never a hash that could replay two distinct events).
  // notePerformingLab is keyed by the order and the lab, so the same note replays. Both are strict commands.
  // ── MARKETPLACE-owned handles the provider calls (DEFECT-07). The marketplace serves them on service-handle-marketplace; the provider binds a remote client (OwnerClientsModule) when
  // SEPARATION_PORT_SERVICE_HANDLE_MARKETPLACE_REMOTE=true. Every method fails closed: an unreachable marketplace is a typed 503 for the caller, never a permissive default.
  // Checks and reads are `read`; state changes are keyed commands (business key from the call itself, so a retry from any process replays). Callback registrations that take a function
  // (feedback.registerGuard, surgicalCare.registerSchedule, policyNow); fraudScorer is optional widget telemetry that must not become a gate; opsTrust (OPS_TRUST) is injected only by the ops control centre controller, which the provider service does not load never cross a wire: see MARKETPLACE_LOCAL_ONLY_HANDLES.
  availability: { zone: 'MARKETPLACE', read: ['publicDecision', 'assertBookingOpen'], command: [] },
  passportLaunch: { zone: 'MARKETPLACE', read: ['assertAllowed'], command: [] },
  // onInvitationEligible: the ONE writer of the review invitation (DEFECT-13). Keyed per booking, like the dedupe key REVIEW_INVITATION:<bookingId> it ends up in, so a retry or a second path converges on one invitation.
  trust: { zone: 'MARKETPLACE', read: [], command: ['complain', 'onInvitationEligible'], wire: { complain: ([sub, input]) => ({ args: [sub, input], businessKey: `trust-complain:${digest([sub, input])}` }), onInvitationEligible: ([data]) => ({ args: [data], businessKey: `review-invite:${String((data as { externalReference?: unknown })?.externalReference ?? digest(data))}` }) } },
  feedback: { zone: 'MARKETPLACE', read: ['receivedFor'], command: ['replyFor'], localNoop: ['registerGuard'], wire: { replyFor: ([type, ref, id, ...rest]) => ({ args: [type, ref, id, ...rest], businessKey: `feedback-reply:${String(type)}:${String(ref)}:${String(id)}:${digest(rest)}` }) } },
  records: { zone: 'MARKETPLACE', read: [], command: ['upload'], wire: { upload: ([sub, doc]) => ({ args: [sub, doc], businessKey: `records-upload:${digest([sub, doc])}` }) } },
  configReaders: { zone: 'MARKETPLACE', read: [], command: ['record'], bestEffort: ['record'], wire: { record: ([source, update]) => ({ args: [source, update], businessKey: `config-record:${digest([source, update])}` }) } },
  // DEFECT-08: the port tokens the provider's bridge used to stand in for. Same owner-side binding the monolith injects (token), so the marketplace needs no new binding.
  availabilityDecisions: { zone: 'MARKETPLACE', token: AVAILABILITY_DECISIONS, read: ['publicDecision'], command: [] },
  recordsRelay: { zone: 'MARKETPLACE', token: RECORDS_RELAY, read: ['prescriptionForOrder'], command: ['storeLabResult'],
    wire: { storeLabResult: ([i]) => { const d = (i ?? {}) as { orderId?: string; reportId?: string; reportVersion?: number }; if (!d.orderId || !d.reportId) throw new Error('storeLabResult needs orderId and reportId'); return { args: [i], businessKey: `lab-result:${d.orderId}:${d.reportId}:${d.reportVersion ?? 1}` }; } } },
  // Growth attribution hooks: optional enrichment, never a gate (soft). A booking proceeds without an attribution decision when the marketplace is down; with it reachable the real decision is used.
  bookingGrowth: { zone: 'MARKETPLACE', token: BOOKING_GROWTH, read: ['forConfirm'], command: ['onIntent', 'decide', 'fact', 'onCompleted'],
    soft: { onIntent: 'ignore', decide: 'empty', forConfirm: 'empty', fact: 'ignore', onCompleted: 'ignore' },
    wire: {
      onIntent: ([b, market, ctx]) => ({ args: [b, market, ctx], businessKey: `growth-intent:${String((b as { id?: string })?.id)}` }),
      decide: ([id, ctx]) => ({ args: [id, ctx], businessKey: `growth-decide:${String(id)}` }),
      fact: ([name, b, market, props, at]) => ({ args: [name, b, market, props, at], businessKey: `growth-fact:${String(name)}:${String((b as { id?: string })?.id)}:${digest(props)}` }),
      onCompleted: ([id]) => ({ args: [id], businessKey: `growth-completed:${String(id)}` }),
    } },
  // GRW-P2-S: the provider's booking confirm reserves the sponsored discount budget (SPONSORED_DISCOUNT_PORT) and its deposit checkout reads the confirmed line (SPONSORED_PAY_PORT). The marketplace owns the
  // promotion state (BookingSponsoredDiscount), so the provider reaches it over the wire. Fails closed (typed 503, no soft default): the provider's callers already catch a failed reservation and book at the full
  // price, and a deposit read that cannot see the sponsored line must not charge a wrong amount; payoutHoldMinor unreachable holds the payout. Keys come from the booking, so a retry from any process replays.
  sponsoredDiscount: { zone: 'MARKETPLACE', token: SPONSORED_DISCOUNT_PORT, read: [], command: ['reserveForConfirm', 'onClinicAnswer', 'releaseForBooking'],
    wire: {
      reserveForConfirm: ([b]) => ({ args: [b], businessKey: `sponsored-reserve:${String((b as { id?: string })?.id)}` }),
      onClinicAnswer: ([id, answer]) => ({ args: [id, answer], businessKey: `sponsored-answer:${String(id)}:${digest(answer)}` }),
      releaseForBooking: ([id, reason]) => ({ args: [id, reason], businessKey: `sponsored-release:${String(id)}` }),
    } },
  sponsoredPay: { zone: 'MARKETPLACE', token: SPONSORED_PAY_PORT, read: ['lineForDeposit', 'payoutHoldMinor'], command: [] },
  // GRW-P2-B2 rewards (patient credit): the reservation, redemption and restore ledger is marketplace growth state. redeemOnCapture and onRefundCreated take the caller's tx: the owner runs them in its own
  // transaction (`tx`), keyed per payment / refund so the provider's retry replays. Reads that decide a charged amount (refundCreditAvailable, postToPayLedger) fail closed like everything below.
  rewards: { zone: 'MARKETPLACE', token: REWARDS_PORT, read: ['refundCreditAvailable', 'postToPayLedger'], command: ['reserveForDeposit', 'releaseForBooking', 'redeemOnCapture', 'onRefundCreated', 'issueRefundCredit'],
    tx: ['redeemOnCapture', 'onRefundCreated'],
    wire: {
      // DEFECT-19: one key per LOGICAL CALL (a transport retry of this call reuses it), never per booking and input. The owner method is itself idempotent per booking (it returns the open reservation), so a
      // concurrent double submit is safe; a key from booking and input would replay the FIRST answer for a second checkout after the first reservation was released (a new payment cycle with the same amounts),
      // returning credit that is no longer reserved.
      reserveForDeposit: ([i]) => ({ args: [i], businessKey: `rewards-reserve:${String((i as { bookingId?: string })?.bookingId)}:${randomUUID()}` }),
      releaseForBooking: ([id, reason]) => ({ args: [id, reason], businessKey: `rewards-release:${String(id)}:${randomUUID()}` }), // the owner method is idempotent; a later release of the same booking is a new request
      redeemOnCapture: ([, i]) => ({ args: [i], businessKey: `rewards-redeem:${String((i as { paymentId?: string })?.paymentId)}` }),
      onRefundCreated: ([, i]) => ({ args: [i], businessKey: `rewards-refund:${String((i as { refundId?: string })?.refundId)}` }),
      issueRefundCredit: ([i]) => ({ args: [i], businessKey: `rewards-refund-credit:${String((i as { refundId?: string })?.refundId)}` }),
    } },
  // GRW-P4-C corporate benefit (its own ledger). quote and bookingUse are reads; the commands are keyed by the booking (and the caller's own idempotencyKey where the port has one, else per call).
  corporateBenefit: { zone: 'MARKETPLACE', token: CORPORATE_BENEFIT_PORT, read: ['quote', 'bookingUse'], command: ['reserve', 'redeem', 'release', 'reverse'],
    wire: {
      reserve: ([sub, bookingId, opts]) => ({ args: [sub, bookingId, opts], businessKey: `corp-reserve:${String(bookingId)}:${String((opts as { payableMinor?: number } | undefined)?.payableMinor ?? '')}` }),
      redeem: ([bookingId, reason, key]) => ({ args: [bookingId, reason, key], businessKey: `corp-redeem:${String(bookingId)}:${key ? String(key) : randomUUID()}` }),
      release: ([bookingId, reason, amountMinor, key]) => ({ args: [bookingId, reason, amountMinor, key], businessKey: `corp-release:${String(bookingId)}:${key ? String(key) : randomUUID()}` }),
      reverse: ([bookingId, amountMinor, reason, key]) => ({ args: [bookingId, amountMinor, reason, key], businessKey: `corp-reverse:${String(bookingId)}:${key ? String(key) : randomUUID()}` }),
    } },
  // PAY-READY: what Pay tells the growth engine (card fingerprint, dispute). Idempotent by the port contract; keyed by the card / the dispute reference and state.
  paymentSignals: { zone: 'MARKETPLACE', token: PAYMENT_SIGNALS_PORT, read: [], command: ['recordCardFingerprint', 'onPaymentDispute'],
    wire: {
      recordCardFingerprint: ([sub, fp]) => ({ args: [sub, fp], businessKey: `pay-fingerprint:${digest([sub, fp])}` }),
      onPaymentDispute: ([i]) => ({ args: [i], businessKey: `pay-dispute:${String((i as { disputeRef?: string })?.disputeRef)}:${String((i as { state?: string })?.state)}` }),
    } },
  // GRW-P4-B2 pharmacy / lab / nurse product decision: attribution enrichment on a partner order or booking, never a gate (the port says it never throws and the order is never blocked): soft, like bookingGrowth.
  productGrowth: { zone: 'MARKETPLACE', token: PRODUCT_GROWTH, read: [], command: ['decide', 'acquisitionBlock'], soft: { decide: 'ignore', acquisitionBlock: 'ignore' },
    wire: {
      decide: ([f]) => ({ args: [f], businessKey: `product-decide:${String((f as { product?: string })?.product)}:${String((f as { factKind?: string })?.factKind)}:${String((f as { factId?: string })?.factId)}` }),
      acquisitionBlock: ([f]) => ({ args: [f], businessKey: `product-block:${String((f as { product?: string })?.product)}:${String((f as { factKind?: string })?.factKind)}:${String((f as { factId?: string })?.factId)}` }),
    } },
  // Canonical growth fact writer (recordFact, caller catches) and the cross-product Clinic event hook (caller catches): keyed by the fact's natural key / the event content.
  growthFacts: { zone: 'MARKETPLACE', token: GROWTH_FACTS, read: [], command: ['recordFact'], wire: { recordFact: ([f]) => ({ args: [f], businessKey: `growth-fact-rec:${String((f as { name?: string })?.name)}:${String((f as { naturalKey?: string })?.naturalKey)}` }) } },
  crossProductEvents: { zone: 'MARKETPLACE', token: CROSS_PRODUCT_EVENTS, read: [], command: ['onKiorlyEvent'], wire: { onKiorlyEvent: ([e]) => ({ args: [e], businessKey: `cross-product:${digest(e)}` }) } },
  // A console user enters the lead round-robin on their first authenticated request (founder decision 28 Nov 2026). The staff registry (OpsStaffContact) is marketplace state, so a console request served by
  // ANOTHER service reports the user here. Optional enrichment, never a gate (soft: an unreachable marketplace answers undefined and the caller retries on the user's next request). Contract: the owner's
  // binding resolves `true` once the user is registered or already known (a void answer is `null`, so the binding must return true); the argument is the staff identity only, never the token.
  // Key per staff user and five-minute window: a replay inside the window answers the first result, the next window refreshes the user's "last seen".
  opsStaff: { zone: 'MARKETPLACE', read: [], command: ['register'], soft: { register: 'ignore' },
    wire: { register: ([u]) => ({ args: [u], businessKey: `ops-staff:${String((u as { sub?: string })?.sub)}:${Math.floor(Date.now() / 300_000)}` }) } },
  growthRevenue: { zone: 'MARKETPLACE', token: GROWTH_REVENUE, read: [], command: ['recordFromEvent'], wire: { recordFromEvent: ([e]) => ({ args: [e], businessKey: `growth-revenue:${digest(e)}` }) } },
  // Read handle of the versioned config engine (VERSIONED_CONFIG is the same symbol): the pay control plane resolves its config from the marketplace. Drafts, approvals and activation stay marketplace-only.
  // Maker-checker commands: the provider's pay control-plane routes propose and approve through the engine the marketplace owns. The actor is the already authenticated admin of the calling service
  // (signed port); the engine still enforces maker != checker. activateDue stays marketplace-only (its own job).
  versionedConfig: { zone: 'MARKETPLACE', read: ['resolve', 'get'], command: ['createDraft', 'submit', 'approve', 'reject'],
    wire: {
      createDraft: ([actor, i]) => ({ args: [actor, i], businessKey: `cfg-draft:${digest([(actor as { sub?: string })?.sub, i])}` }),
      submit: ([actor, id, now]) => ({ args: [actor, id, now], businessKey: `cfg-submit:${String(id)}` }),
      approve: ([actor, id, now]) => ({ args: [actor, id, now], businessKey: `cfg-approve:${String(id)}:${String((actor as { sub?: string })?.sub)}` }),
      reject: ([actor, id, reason]) => ({ args: [actor, id, reason], businessKey: `cfg-reject:${String(id)}:${String((actor as { sub?: string })?.sub)}` }),
    } },
  // The provider's part of a patient export (read) and deletion (a command keyed by the data request id, so a retry of the same request replays and a new request runs).
  patientData: { zone: 'PROVIDER', read: ['exportFor'], command: ['anonymizeFor'],
    wire: { anonymizeFor: ([sub, requestId]) => { if (typeof sub !== 'string' || !sub || typeof requestId !== 'string' || !requestId) throw new Error('patientData.anonymizeFor needs sub and requestId'); return { args: [sub, requestId], businessKey: `dsar-anon:${requestId}` }; } } },
  lab: {
    zone: 'PROVIDER', read: ['quoteFor', 'searchTests'], command: ['forwardToClinic', 'notePerformingLab'],
    wire: {
      forwardToClinic: ([type, data, eventId]) => ({ args: [type, data, eventId], businessKey: `lab-relay:${String(type)}:${typeof eventId === 'string' && eventId ? eventId : randomUUID()}` }),
      notePerformingLab: ([orderId, performingLabId]) => {
        if (typeof orderId !== 'string' || !orderId || typeof performingLabId !== 'string' || !performingLabId) throw new Error('lab.notePerformingLab needs orderId and performingLabId (the business key)');
        return { args: [orderId, performingLabId], businessKey: `lab-note:${orderId}:${performingLabId}` };
      },
    },
  },
  pharmacy: { zone: 'PROVIDER', read: ['pharmacies', 'erxHandoffState'], command: [] },
  // OPS_BOOKINGS (opsList, opsTimeline, liquidity, reconcileNightly): reads, plus the nightly reconcile as a strict command with a key per call (a manual re-run the same day must run again).
  // applyAttributionCorrection: the marketplace's manual attribution correction used to lock the BookingIntent row and update it inside its own transaction (cross-database: impossible).
  // Now the marketplace serialises on ITS side, writes its decision, audit and outbox rows, and sends this ONE keyed command; the provider locks the row and updates it inside its own
  // transaction. Business key `attr-correct:<decisionId>` (one decision, one application; a retry replays). Args: (bookingId, origin, decisionId). Answer: { updated: boolean }.
  booking: {
    zone: 'PROVIDER', read: ['list', 'get', 'byId', 'opsList', 'opsTimeline', 'liquidity', 'completedForReview'],
    // createIntent, release, confirm, cancel, reschedule and depositCheckout are the marketplace's booking-path commands (assistant, WhatsApp, feedback, trust): no `wire`, so each logical call gets its own
    // idempotency key and a transport retry reuses it (a second confirm with a new key reaches the provider, which answers its own 409/200 for the booking state; the same key replays the first answer).
    command: ['reconcileNightly', 'applyAttributionCorrection', 'createIntent', 'release', 'confirm', 'cancel', 'reschedule', 'depositCheckout'],
    wire: { applyAttributionCorrection: ([bookingId, origin, decisionId]) => { if ([bookingId, origin, decisionId].some((v) => typeof v !== 'string' || !v)) throw new Error('applyAttributionCorrection needs bookingId, origin and decisionId'); return { args: [bookingId, origin, decisionId], businessKey: `attr-correct:${decisionId}` }; } },
  },
  // Stage 3 intent 2 (docs/PROVIDER_INTENTS_CONTRACT.md): the registry methods that took the caller's transaction run in the PROVIDER's own transaction. Commands are strict (never best effort).
  // The caller side is `remoteProviderRegistry` (drops `db`, sends { sub, roles }, business idempotency key); the provider binds SVC.providerRegistry to a db-free adapter.
  // Stage 4 (site plans, docs/PROVIDER_PORTS_WIRE_CONTRACT.md): the control-centre commercial screens call the plan owner. The sync helpers (SVC.commercial, SVC.planInputs) are library code, see site-plans-lib.
  // `call` (a generic clinic proxy) is NOT exposed: the clinic plan list is the named read `clinicPlans`. Commands are strict; each logical call has its own idempotency key (a retry of the same call replays).
  sitePlans: {
    zone: 'PROVIDER', read: ['overview', 'content', 'publicPlans', 'clinicPlans'],
    command: ['createClinicPlan', 'cloneClinicPlan', 'replaceClinicEntitlements', 'patchClinicPlan', 'saveContent'],
  },
  offers: {
    zone: 'PROVIDER', read: ['list', 'preview', 'live'],
    command: ['create', 'edit', 'submit', 'withdraw', 'approve', 'reject', 'rollback'],
  },
  planPriceProposals: {
    zone: 'PROVIDER', read: ['list', 'preview', 'extras', 'proposalScope'],
    command: ['propose', 'withdraw', 'reject', 'approve'],
  },
  providerRegistry: {
    zone: 'PROVIDER', read: ['check', 'affiliationsFor', 'assertEligible'],
    command: ['registerPractitioner', 'registerFacility', 'setStatus', 'requestAffiliation', 'decideAffiliation', 'grantPrivilege', 'endAffiliation', 'linkAccount'],
  },
  // Stage 3 intent (docs/PROVIDER_INTENTS_CONTRACT.md): the provider writes the enrolment in its OWN transaction; the caller never sends `db`. The one-time `code` stays out of the stored copy,
  // a replay answers without it (the caller treats that as "already issued"). Business key: `enrol:<leadId>`.
  partnerEnrolment: {
    zone: 'PROVIDER', read: [], command: ['create'],
    wire: { create: ([actor, input]) => { const { idempotencyKey, ...rest } = (input ?? {}) as { idempotencyKey?: string }; if (typeof idempotencyKey !== 'string' || !idempotencyKey) throw new Error('partnerEnrolment.create over HTTP needs input.idempotencyKey (business key, for example enrol:<requestId>)'); return { args: [actor, rest], businessKey: idempotencyKey }; } },
    idempotency: { create: { redactStored: (b: any) => (b && typeof b === 'object' ? { ...b, code: null, shownOnce: false } : b), replayBody: (s: any) => (s && typeof s === 'object' ? { ...s, code: null, shownOnce: false, replayed: true } : s) } },
  },
  // Stage 4 remaining roots. professionalCalendar: one read (the credential engine reads a practitioner's calendar entries). partnerOnboarding: pause and resume a partner connection (strict commands).
  // labClient: the lab result-delivery relay, keyed by the event id so a retry from any process replays. productPlans is shared library code (ProductPlansModule), not an exposure.
  professionalCalendar: { zone: 'PROVIDER', read: ['entries'], command: [] },
  // surgicalSchedule contract. tx: none declared; no transaction spans services. The provider runs each command in its OWN transaction on its own database (all-or-nothing there); the marketplace hold
  // transaction is separate. Fail closed: no `soft` entry, so an unreachable provider is a typed 503 (PORT_*) and the marketplace must not confirm a facility hold without the surgeon calendar.
  // Compensation: the marketplace calls reserve INSIDE its hold transaction, so a failed reserve rolls the hold back (hold without calendar cannot exist); if reserve succeeds and the marketplace commit
  // then fails, the calendar entry is a HELD entry with holdExpiresAt (it expires by itself) and a retry converges on the same key; a cancel runs release, a no-op for an unknown or already released hold.
  // Caller allow-list: the provider serves this port to the `marketplace` caller only (SEPARATION_PORT_ALLOWED_CALLERS=marketplace, enforced by the port server for every port it serves).
  // Credential decisions are served by the MARKETPLACE process (IdentityCredential is a PLATFORM/SHARED table written only there today; DEFECT-22 under DEFECT-10 decides the final owner): reads, db-free (the caller never sends its transaction). assertCredentialsAllow answers the owner's own 409 IDENTITY_CREDENTIAL_NOT_VALID
  // with the reasons (an ApiError on the caller). Fail closed: no `soft`, an unreachable marketplace is a typed 503 and the caller (the provider) denies and must not let a surgery proceed. Callers allow-list: provider.
  providerCredentials: { zone: 'MARKETPLACE', read: ['blockingReasonsFor', 'assertCredentialsAllow'], command: [] },
  // DEFECT-18: the canonical registry id behind a partner ref (follows merges). One db-free read served by the PROVIDER (registry records and merges, MasterOrganization/Registry*, are provider-owned and written through the provider-served identity/governance routes; evidence: the marketplace-local read answered 404 IDENTITY_NOT_FOUND for a merge survivor); fails closed, typed 503; null means nobody mapped it yet.
  organizationRegistry: { zone: 'PROVIDER', read: ['resolveMapping'], command: [] },
  // Live-market state: the market.<cc>.live flag definition, its value and gate evidence are written in the marketplace database (the onboarding wizard publish and the super admin); the provider's search,
  // booking, waitlist and onboarding gates read them through this db-free marketplace-served read. Strict, fail closed: no `soft`, an unreachable marketplace is a typed 503 and the gate does not open. Callers allow-list: provider.
  marketState: { zone: 'MARKETPLACE', read: ['known', 'isLive', 'liveMarkets', 'list', 'assertLive'], command: [] },
  // Review integrity (nobody reviews themselves, their own facility or their own agency): the checked rows are provider-owned, so the provider serves the check (a read that throws the owner's 403 SELF_REVIEW). The marketplace
  // feedback service asks it before accepting a review. Strict, no `soft`: an unreachable provider is a typed 503 and the review is refused. Callers allow-list: marketplace.
  reviewGuard: { zone: 'PROVIDER', read: ['check'], command: [] },
  // V21 P2 wave 1 (contracts growth.slug-projection.v1 and growth.widget-policy.v1, @kiorly/contracts 2.1.0): the marketplace owns the growth slugs and the versioned growth config; the provider widget module reads a cursor snapshot of the public
  // slugs and the ACTIVE widget policy instead of the tables. Two reads, no commands. Strict, no `soft`: an unreachable marketplace is a typed 503 and the caller keeps its degraded answer (last projection, in-process policy default). Callers allow-list: provider.
  growthOwner: { zone: 'MARKETPLACE', read: ['slugSnapshot', 'widgetPolicy'], command: [] },
  // Provider handle-reads wave 2 (contract reviews.public-summary.v1, @kiorly/contracts 2.2.0): the marketplace owns the patient feedback rows; the provider practitioner profile and the dental site read the public rating summary and the newest public
  // comments through two reads instead of the table. Two reads, no commands. Strict, no `soft`: an unreachable marketplace is a typed 503 and the caller shows no reviews. Callers allow-list: provider.
  reviewsPublic: { zone: 'MARKETPLACE', read: ['publicSummary', 'orgFeedback'], command: [] },
  // Provider handle-reads wave 3 (contract analytics.event.v1, @kiorly/contracts 2.3.0): the marketplace owns the analytics event rows; the provider liquidity dashboard reads COUNTS (per event name, care type and visit location, market and provider scoped) through one
  // read instead of the table. The write half is the event `analytics.event.recorded.v1` (outbox, idempotent by eventKey), not a handle command. One read, no commands. Strict, no `soft`: an unreachable marketplace is a typed 503 and the caller shows zeros flagged as degraded. Callers allow-list: provider.
  analyticsAggregate: { zone: 'MARKETPLACE', read: ['aggregate'], command: [] },
  // Provider handle-reads wave 3, WRITE half (W418): the provider's outbox relay delivers each `analytics.event.recorded.v1` row to this one keyed command; the marketplace stores one row per `eventKey` (a repeat answers DUPLICATE). Business key = the
  // eventKey itself, so a retry from any process replays the stored answer. Strict, fail closed: an unreachable marketplace is a typed 503 and the provider outbox retries with backoff (dead after 8 attempts, replayable). Callers allow-list: provider.
  analyticsRecorder: { zone: 'MARKETPLACE', read: [], command: ['record'],
    wire: { record: ([ev]) => { const k = (ev as { eventKey?: unknown } | null | undefined)?.eventKey; if (typeof k !== 'string' || !k) throw new Error('analyticsRecorder.record needs an eventKey'); return { args: [ev], businessKey: `analytics-record:${k}` }; } } },
  // Provider handle-reads wave 5 (contract consent.revoked-scope.v1, @kiorly/contracts 2.20.0): the marketplace owns the record-sharing consent; the provider asks ONE boolean (has any of these linked accounts withdrawn this sharing scope) before it relays a lab result. One read, no
  // commands. Strict, no `soft`: an unreachable marketplace is a typed 503 and the caller BLOCKS the sharing (the consumer helper `readConsentRevokedFailClosed` in @kiorly/contracts does that step). Callers allow-list: provider.
  consentScope: { zone: 'MARKETPLACE', read: ['isRevoked'], command: [] },
  // Provider handle-reads wave 5 (contract records.metadata.v1, @kiorly/contracts 2.20.0): the marketplace owns the patient vault; four reads of VAULT METADATA only (no payload, no storage key, no patient or clinic reference), every read scoped by the account in the input, another
  // account's record answers the same 404 as a missing one. No commands. Strict, no `soft`: an unreachable marketplace is a typed 503 and the caller degrades or denies. Callers allow-list: provider.
  recordsMetadata: { zone: 'MARKETPLACE', read: ['describe', 'labReports', 'releasedDocuments', 'resolveLabResult'], command: [] },
  // Pay money command: the unspent rest of an expired REFUND_CREDIT lot goes back to the ORIGINAL payment method exactly once. Business key = lot + source refund + amount (a replay returns the first
  // answer; the owner method is itself idempotent per lot and amount). Strict, fail closed: an unreachable provider is a typed 503 and the marketplace outbox retries with backoff, never dropping the row.
  // The marketplace keeps the durable outbox row; its handler is a thin caller of this command and runs no Pay logic. Callers allow-list: marketplace.
  payRefundCredit: {
    zone: 'PROVIDER', read: [], command: ['refundCreditExpired'],
    wire: { refundCreditExpired: ([p]) => { const x = (p ?? {}) as { lotId?: unknown; refundId?: unknown; amountMinor?: unknown }; if (typeof x.lotId !== 'string' || !x.lotId || typeof x.amountMinor !== 'number') throw new Error('payRefundCredit.refundCreditExpired needs lotId and amountMinor'); return { args: [p], businessKey: `refund-credit-expired:${x.lotId}:${typeof x.refundId === 'string' ? x.refundId : 'none'}:${x.amountMinor}` }; } },
  },
  // DEFECT-24: Pay is provider-owned, so a revenue-assurance fee payment is created, read, posted and reversed there (one owner for fake-checkout, intents, webhooks, receipts and refunds). The marketplace keeps the fee state.
  // Only SURGICAL_FEE order intents can be opened here (the handle is not a general payment API). Keys come from the business object, so a retry from any process replays: checkout per (fee, amount, already collected),
  // ledger post per (fee, payment), reversal per original ledger key. getIntent is a db-free read. Strict, fail closed: an unreachable provider is a typed 503, no payment is created on the marketplace database.
  payOrder: {
    zone: 'PROVIDER', read: ['getIntent', 'getPaymentLink'], command: ['createOrderIntent', 'postFeeReceived', 'reverseFeeLedger', 'createPaymentLink', 'cancelPaymentLink'],
    wire: {
      createOrderIntent: ([i]) => { const x = (i ?? {}) as { orderRef?: unknown; amountMinor?: unknown; collectedMinor?: unknown }; if (typeof x.orderRef !== 'string' || !x.orderRef || typeof x.amountMinor !== 'number') throw new Error('payOrder.createOrderIntent needs orderRef and amountMinor'); return { args: [i], businessKey: `ra-fee-checkout:${x.orderRef}:${x.amountMinor}:${typeof x.collectedMinor === 'number' ? x.collectedMinor : 0}` }; },
      postFeeReceived: ([i]) => { const x = (i ?? {}) as { feeId?: unknown; paymentId?: unknown }; if (typeof x.feeId !== 'string' || typeof x.paymentId !== 'string' || !x.feeId || !x.paymentId) throw new Error('payOrder.postFeeReceived needs feeId and paymentId'); return { args: [i], businessKey: `ra-fee:${x.feeId}:${x.paymentId}` }; },
      // AH-C1 PR-3: a payment link of an instalment is created by the Pay owner. Business key = product, tenant and the caller's idempotency key (which carries a hash of the payer), so a retry from any process replays the first link.
      createPaymentLink: ([i]) => { const x = (i ?? {}) as { product?: unknown; tenantRef?: unknown; idempotencyKey?: unknown }; if (typeof x.product !== 'string' || typeof x.tenantRef !== 'string' || typeof x.idempotencyKey !== 'string' || !x.product || !x.tenantRef || !x.idempotencyKey) throw new Error('payOrder.createPaymentLink needs product, tenantRef and idempotencyKey'); return { args: [i], businessKey: `pay-link:${x.product}:${x.tenantRef}:${x.idempotencyKey}` }; },
      cancelPaymentLink: ([i]) => { const x = (i ?? {}) as { id?: unknown; product?: unknown; tenantRef?: unknown }; if (typeof x.id !== 'string' || typeof x.product !== 'string' || typeof x.tenantRef !== 'string' || !x.id) throw new Error('payOrder.cancelPaymentLink needs id, product and tenantRef'); return { args: [i], businessKey: `pay-link-cancel:${x.product}:${x.tenantRef}:${x.id}` }; },
      reverseFeeLedger: ([i]) => { const x = (i ?? {}) as { ledgerKey?: unknown }; if (typeof x.ledgerKey !== 'string' || !x.ledgerKey) throw new Error('payOrder.reverseFeeLedger needs ledgerKey'); return { args: [i], businessKey: `ra-fee-reverse:${x.ledgerKey}` }; },
    },
  },
  // AH-C1 P1: Pay is provider-owned, so the marketplace readers (care-hub expenses, continuity, referral qualification, payment-signals, passport-finance) read payment facts through this handle (bounded, subject-scoped,
  // ids/amounts/status only). claimSub is the only command: it attaches a subject to a payment that has none, keyed by subject, booking and payment, so a retry or a concurrent duplicate converges and never overwrites.
  payReads: {
    zone: 'PROVIDER', read: ['listBySubject', 'getByIds', 'countRefundedByBooking', 'listBySubjectRef', 'getPostedByIds', 'sumDepositOutcomes', 'listByBookingIds', 'getReceiptFacts', 'getPatientPaymentView', 'listRewardBearing'], command: ['claimSub'],
    wire: { claimSub: ([i]) => { const x = (i ?? {}) as { intentId?: unknown; sub?: unknown; bookingId?: unknown }; if (typeof x.intentId !== 'string' || !x.intentId || typeof x.sub !== 'string' || !x.sub) throw new Error('payReads.claimSub needs intentId and sub'); return { args: [i], businessKey: `pay-claim-sub:${x.sub}:${typeof x.bookingId === 'string' && x.bookingId ? x.bookingId : '-'}:${x.intentId}` }; } },
  },
  // DEFECT-24: the provider (Pay owner) tells the marketplace that a SURGICAL_FEE payment was captured. The marketplace applies it to the fee (idempotent per payment) and answers whether the money was applied;
  // only then does the provider post the fee legs. Strict, fail closed: an unreachable marketplace is a typed 503 and the provider's durable pay.order_captured row is retried, never dropped.
  raFeeCapture: {
    zone: 'MARKETPLACE', read: [], command: ['onCaptured'],
    wire: { onCaptured: ([i]) => { const x = (i ?? {}) as { paymentId?: unknown }; if (typeof x.paymentId !== 'string' || !x.paymentId) throw new Error('raFeeCapture.onCaptured needs paymentId'); return { args: [i], businessKey: `ra-fee-captured:${x.paymentId}` }; } },
  },
  // The surgeon's time is provider-owned: a facility hold on the marketplace reserves, extends or releases it through this handle. reserve answers PRACTITIONER_NOT_AVAILABLE (409) on a clash and is
  // keyed per hold and confirmation state, so a retry converges; extend is keyed per target time; release is naturally idempotent (it cancels what is active), keyed per call so a later hold/release cycle runs again.
  surgicalSchedule: {
    zone: 'PROVIDER', read: [], command: ['reserve', 'extend', 'release'],
    wire: {
      reserve: ([h]) => ({ args: [h], businessKey: `surgical-reserve:${String((h as { caseId?: unknown })?.caseId)}:${String((h as { holdId?: unknown })?.holdId)}:${(h as { confirmed?: unknown })?.confirmed ? 'C' : 'H'}` }),
      extend: ([caseId, holdId, until]) => ({ args: [caseId, holdId, until], businessKey: `surgical-extend:${String(caseId)}:${String(holdId)}:${until instanceof Date ? until.getTime() : String(until)}` }),
      release: ([caseId]) => ({ args: [caseId], businessKey: `surgical-release:${String(caseId)}:${randomUUID()}` }),
    },
  },
  partnerOnboarding: { zone: 'PROVIDER', read: [], command: ['pause', 'resume'] },
  labClient: {
    zone: 'PROVIDER', read: [], command: ['relayResultDeliveryEvent'],
    wire: { relayResultDeliveryEvent: (args) => { const eventId = (args[0] as { eventId?: unknown } | undefined)?.eventId; if (typeof eventId !== 'string' || !eventId) throw new Error('labClient.relayResultDeliveryEvent needs envelope.eventId (the business key)'); return { args, businessKey: `lab-result:${eventId}` }; } },
  },
};

/**
 * DS-5c single-token owner ports: each one is bound to exactly ONE owner-port token and exposes only the operations of that token's local binding.
 * The read ports answer the READ_OPS of the owner's read-only view (`readOnlyView(p.bookingEvent, READ_OPS)` / `readOnlyView(p.provider, READ_OPS)`);
 * the write port answers `updateMany` of the provider slot-index write binding. The handler resolves the same token the in-process caller injects, so
 * the remote path can never reach a table or operation the token does not expose.
 */
export interface OwnerTokenPortSpec { zone: OwnerZone; token: symbol; kind: 'read' | 'write' | 'tx' }
export const OWNER_TOKEN_PORTS: Record<OwnerTokenPortName, OwnerTokenPortSpec> = {
  'owner-booking-event-reads': { zone: 'PROVIDER', token: BOOKING_EVENT_READS, kind: 'read' },
  'owner-booking-intent-reads': { zone: 'PROVIDER', token: BOOKING_INTENT_READS, kind: 'read' },
  // BOOKING_INTENT_TX: count and updateMany of the booking core that took the CALLER's transaction. A transaction cannot span services, so over the wire the owner runs them in its own client (kind 'tx').
  'owner-booking-intent-tx': { zone: 'PROVIDER', token: BOOKING_INTENT_TX, kind: 'tx' },
  'owner-provider-directory-reads': { zone: 'PROVIDER', token: PROVIDER_DIRECTORY_READS, kind: 'read' },
  'owner-provider-index-writes': { zone: 'PROVIDER', token: PROVIDER_INDEX_WRITES, kind: 'write' },
};
