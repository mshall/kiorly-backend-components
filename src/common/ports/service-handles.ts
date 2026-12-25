/**
 * Service handles (boundary rules R1/R3, Docs/SERVICE_SEPARATION_DESIGN.md): a consumer in another zone injects a service by TOKEN and sees it through the type
 * `ServiceHandles[key]`, instead of importing the owner's class. The owning module augments the interface with its own class type and binds the token, so the
 * consumer never imports the owner. When zones become separate services the owner's binding is replaced by a client of the same shape.
 * Type-only leaf: declaration merging happens in the owner's module file.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface ServiceHandles {
  /** Extension point: handles owned by a consumer module are added by declaration merging in that module. Shared code that still reads a handle declared elsewhere (ops, pay, relationships: 9 keys) sees it untyped until the owner moves its interface here. */
  [handle: string]: any;
}

export const SVC = {
  booking: Symbol('SVC_BOOKING'),
  catalog: Symbol('SVC_CATALOG'),
  waitlist: Symbol('SVC_WAITLIST'),
  availability: Symbol('SVC_AVAILABILITY'),
  passportLaunch: Symbol('SVC_PASSPORT_LAUNCH'),
  opsStaff: Symbol('SVC_OPS_STAFF'),
  lab: Symbol('SVC_LAB'),
  labClient: Symbol('SVC_LAB_CLIENT'),
  trust: Symbol('SVC_TRUST'),
  partnerEnrolment: Symbol('SVC_PARTNER_ENROLMENT'),
  providerRegistry: Symbol('SVC_PROVIDER_REGISTRY'),
  partnerOnboarding: Symbol('SVC_PARTNER_ONBOARDING'),
  sitePlans: Symbol('SVC_SITE_PLANS'),
  feedback: Symbol('SVC_FEEDBACK'),
  surveys: Symbol('SVC_SURVEYS'),
  surgicalCare: Symbol('SVC_SURGICAL_CARE'),
  pharmacy: Symbol('SVC_PHARMACY'),
  professionalCalendar: Symbol('SVC_PROFESSIONAL_CALENDAR'),
  /** Practitioner time for surgical holds: owned by the provider (the surgeon's calendar), called by the marketplace surgical service (DEFECT: surgical-care-v42). */
  surgicalSchedule: Symbol('SVC_SURGICAL_SCHEDULE'),
  configReaders: Symbol('SVC_CONFIG_READERS'),
  policyNow: Symbol('SVC_POLICY_NOW'),
  commercial: Symbol('SVC_COMMERCIAL'),
  planPriceProposals: Symbol('SVC_PLAN_PRICE_PROPOSALS'),
  productPlans: Symbol('SVC_PRODUCT_PLANS'),
  offers: Symbol('SVC_OFFERS'),
  planInputs: Symbol('SVC_PLAN_INPUTS'),
  fraudScorer: Symbol('FRAUD_SCORER'),
  records: Symbol('SVC_RECORDS'),
  patientData: Symbol('SVC_PATIENT_DATA'),
  versionedConfig: Symbol('VERSIONED_CONFIG'),
  /** Identity credentials are provider-owned data: the marketplace surgical service asks the owner whether a practitioner or facility may act (DEFECT-17), it never reads the table through its own transaction. */
  providerCredentials: Symbol('SVC_PROVIDER_CREDENTIALS'),
  /** The canonical organisation registry (MasterOrganization, IdentityMapping lineage) is provider-owned: callers elsewhere (revenue-assurance trace) resolve a product-local id through it instead of reading its tables (DEFECT-18). */
  organizationRegistry: Symbol('SVC_ORGANIZATION_REGISTRY'),
  /** Pay is provider-owned: the marketplace outbox row pay.refund_credit_expired is delivered to the provider by this keyed command instead of running Pay logic on the marketplace database. */
  payRefundCredit: Symbol('SVC_PAY_REFUND_CREDIT'),
  /** Pay is provider-owned (DEFECT-24): the marketplace opens a revenue-assurance fee checkout, reads the payment and asks for the fee ledger legs through this handle, so the payment lives where Pay routes every follow-up call. */
  payOrder: Symbol('SVC_PAY_ORDER'),
  /** Pay is provider-owned (AH-C1 P1): marketplace payment readers (care-hub, continuity, referral, payment-signals, passport-finance) read payment facts and claim a subject through this handle instead of the PaymentIntent and Refund tables. */
  payReads: Symbol('SVC_PAY_READS'),
  /** The marketplace owns the revenue-assurance fee state: the provider (Pay owner) reports a captured SURGICAL_FEE payment here and posts the fee ledger legs once the marketplace applied it. */
  raFeeCapture: Symbol('SVC_RA_FEE_CAPTURE'),
  /** Live-market state (market.<cc>.live flag definitions, values and gate evidence) is written by the marketplace (wizard publish, super admin); the provider reads it over the signed port, fail closed. */
  marketState: Symbol('SVC_MARKET_STATE'),
  /** Review-integrity check (nobody reviews themselves, their facility or their agency): the provider reads the practitioner links, affiliations and relationships, so it serves the check; the marketplace feedback service asks it. */
  reviewGuard: Symbol('SVC_REVIEW_GUARD'),
  /** The marketplace owns the growth slugs and the versioned growth config: the provider widget module reads the public slug snapshot and the ACTIVE widget policy through this handle (contracts growth.slug-projection.v1, growth.widget-policy.v1), never the tables. */
  growthOwner: Symbol('SVC_GROWTH_OWNER'),
  /** The marketplace owns the patient feedback (Review) rows: the provider reads the PUBLIC summary (per-provider rating counts and newest public comments) and one organisation's public feedback through this handle (contract reviews.public-summary.v1), never the table. */
  reviewsPublic: Symbol('SVC_REVIEWS_PUBLIC'),
  /** The marketplace owns the analytics event rows: the provider liquidity dashboard reads event COUNTS (per name, care type and visit location) through this handle (contract analytics.event.v1), never the table. Events themselves travel as `analytics.event.recorded.v1`. */
  analyticsAggregate: Symbol('SVC_ANALYTICS_AGGREGATE'),
  /** The marketplace owns the analytics event rows: the provider outbox relay delivers each `analytics.event.recorded.v1` row to this keyed command (contract analytics.event.v1, write half, W418). Idempotent by `eventKey`. */
  analyticsRecorder: Symbol('SVC_ANALYTICS_RECORDER'),
  /** The marketplace owns the record-sharing consent: the provider asks ONE boolean (has any linked account withdrawn this sharing scope) before it relays a lab result, through this handle (contract consent.revoked-scope.v1, @kiorly/contracts 2.20.0), never the table. Fail closed: no answer means blocked. */
  consentScope: Symbol('SVC_CONSENT_SCOPE'),
  /** The marketplace owns the patient vault (SharedRecord): the provider reads vault METADATA (file description, lab reports matched to orders, released documents, the record id of a lab report) through this handle (contract records.metadata.v1, @kiorly/contracts 2.20.0), never the table and never the payload. */
  recordsMetadata: Symbol('SVC_RECORDS_METADATA'),
} as const;
export type ServiceKey = keyof typeof SVC;

/**
 * The provider service's contribution to a patient's export and deletion (KXM-AC-06). Over a signed port the marketplace-hosted PatientService asks the provider for
 * what its own exporters hold (bookings and the other provider data) and tells it to anonymise (a keyed command: the key is the data request id).
 */
export interface PatientDataHandle {
  exportFor(sub: string): Promise<Record<string, unknown>>;
  anonymizeFor(sub: string, requestId: string): Promise<void>;
}
