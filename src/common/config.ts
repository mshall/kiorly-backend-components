import { appLinkBaseUrl, rxVerifyBaseUrl } from './hosts';
import { PARTNER_DEV_DEFAULTS } from '@kiorly/contracts';
import { providerEnv } from './providers/env';
import { isLocalDevEnv, scopedSecretRandom } from './security';

/** Lazy env config (read at call time so tests can override process.env). */
const env = (k: string, d = ''): string => process.env[k] ?? d;
/** Profile-scoped secret (V20.2 F-04): in production Business-only an unset OR blank value (compose `${VAR:-}` sets an empty string) resolves to the random per-process value, never to an empty HMAC key. Everywhere else it is `env(k, d)` unchanged. */
const scopedEnv = (k: string, d: string): string => scopedSecretRandom(k) ?? env(k, d);
const num = (k: string, d: number): number => {
  const v = Number(process.env[k]);
  return Number.isFinite(v) && process.env[k] !== undefined && process.env[k] !== '' ? v : d;
};
/** A development default that exists in local development only; anywhere else an unset variable stays empty. */
const devOnly = (k: string, d: string): string => env(k, isLocalDevEnv() ? d : '');
const bool = (k: string, d: boolean): boolean => (process.env[k] === undefined ? d : process.env[k] === 'true');

export const cfg = () => ({
  port: num('PORT', 4000),
  nodeEnv: env('NODE_ENV', 'development'),
  isProd: env('NODE_ENV') === 'production',
  oidcIssuer: env('OIDC_ISSUER', 'http://localhost:4400'),
  oidcAudience: env('OIDC_AUDIENCE', 'kiorly-api'),
  /** Staff sign-in pool where MFA is required for every sign-in (founder decision 10 Dec 2026); empty = none. Only its tokens may carry the namespaced MFA claims. */
  oidcPrivilegedIssuer: env('OIDC_PRIVILEGED_ISSUER', ''),
  kiorlyBaseUrl: env('KIORLY_BASE_URL', 'http://localhost:3010/marketplace/v1'),
  kiorlyClientKey: env('KIORLY_CLIENT_KEY', 'kx_dev_client'),
  kiorlyClientSecret: scopedEnv('KIORLY_CLIENT_SECRET', 'kx_dev_secret_change_me'),
  kiorlyWebhookSecret: scopedEnv('KIORLY_WEBHOOK_SECRET', 'kx_dev_webhook_secret'),
  kiorlyTimeoutMs: num('KIORLY_TIMEOUT_MS', 8000),
  /** W172: a provider's OWN site calling the Clinic `/direct/v1` API (not the Marketplace one): own base URL and its own DIRECT_SITE credential. Unset outside local development: the direct calls then fail closed. */
  kiorlyDirectBaseUrl: devOnly('KIORLY_DIRECT_BASE_URL', 'http://localhost:4000/direct/v1'),
  kiorlyDirectClientKey: env('KIORLY_DIRECT_CLIENT_KEY'),
  kiorlyDirectClientSecret: env('KIORLY_DIRECT_CLIENT_SECRET'),
  fieldKey: env('FIELD_ENCRYPTION_KEY', 'a2lvcmx5LWRldi1vbmx5LWZpZWxkLWtleS0zMmJ5dGU='),
  /** PAYMENT_MODE=mock|real (legacy PSP_MODE=sandbox-fake|real still honoured). `sandbox-fake` == mock. */
  pspMode: (providerEnv('PAYMENT').mode === 'real' ? 'real' : 'sandbox-fake') as 'sandbox-fake' | 'real',
  pspFakeSecret: scopedEnv('PSP_FAKE_WEBHOOK_SECRET', 'psp_fake_secret_change_me'),
  payLinkBase: env('KIORLY_PAY_LINK_BASE_URL', 'http://localhost:4000/api/v1/pay/links'),
  publicBaseUrl: env('PUBLIC_BASE_URL', 'http://localhost:4000'),
  /** Patient web origin: PSP return URLs (vendor payments). */
  webBaseUrl: env('WEB_BASE_URL', 'http://localhost:5180').replace(/\/+$/, ''),
  /** NEEDS_HUMAN (KX-12): PSP fee rate and deposit amount are never invented; 0 = unset. */
  pspFeeBps: num('PSP_FEE_BPS', 0),
  depositDefaultMinor: num('DEPOSIT_DEFAULT_MINOR', 0),
  /** BR54: deposit required by default for home visits; amount NEEDS_HUMAN (KX-12), falls back to DEPOSIT_DEFAULT_MINOR, 0 = unset. */
  homeDepositDefaultMinor: num('HOME_DEPOSIT_DEFAULT_MINOR', 0),
  /** Rev 2.3 maps (Amazon Location, KX-08 C4) behind a mock-default adapter; real provider is the pre-launch pass (Docs/NEEDS_HUMAN.md). */
  mapsMode: (env('MAPS_MODE', 'mock') === 'real' ? 'real' : 'mock') as 'mock' | 'real',
  /** Safety-alert delivery (KX-09 §08, <= 60 s) to Kiorly ops on-call: mock adapter by default; real paging is a go-live task. */
  safetyDeliveryMode: (env('SAFETY_DELIVERY_MODE', 'mock') === 'real' ? 'real' : 'mock') as 'mock' | 'real',
  safetySloSeconds: num('SAFETY_SLO_SECONDS', 60),
  /** KX-09 §08: no acknowledgement within 10 minutes escalates to the Kiorly ops on-call. */
  safetyAckEscalateMinutes: num('SAFETY_ACK_ESCALATE_MINUTES', 10),
  /** KXMHV10 / Kiorly HV-PRV-01: the visit address is hidden 24 h after the visit. */
  addressMaskHours: num('ADDRESS_MASK_HOURS', 24),
  /** KXMOP05: home-visit complaints carry a 1 h SLA. */
  homeComplaintSlaMinutes: num('HOME_COMPLAINT_SLA_MINUTES', 60),
  familyShareMax: num('FAMILY_SHARE_MAX', 3),
  homeGateMinProviders: num('HOME_GATE_MIN_PROVIDERS', 50),
  /** Overall mock|real: `real` as soon as ANY of SMS_MODE / EMAIL_MODE / WHATSAPP_MODE (or legacy MESSAGING_MODE) is real. Per-channel modes: providerEnv(kind). See Docs/PROVIDERS.md. */
  messagingMode: (['SMS', 'EMAIL', 'WHATSAPP'].some((k) => providerEnv(k as 'SMS').mode === 'real') || env('MESSAGING_MODE') === 'real' ? 'real' : 'mock') as 'mock' | 'real',
  /** mock (dev) | clinic-p2p (the Clinic owns the call: P2P WebRTC; Kiorly stores the join link only). No paid video vendor. */
  videoMode: (env('VIDEO_MODE', 'mock') === 'clinic-p2p' ? 'clinic-p2p' : 'mock') as 'mock' | 'clinic-p2p',
  storageMode: (env('STORAGE_MODE', 'local') === 's3' ? 's3' : 'local') as 'local' | 's3',
  storageLocalDir: env('STORAGE_LOCAL_DIR', '.data/vault'),
  vaultMaxBytes: num('VAULT_MAX_BYTES', 5 * 1024 * 1024),
  /** Dev inbox + dev routes (/dev/messaging/*) exist only outside production AND in mock messaging mode. */
  devRoutesEnabled: env('NODE_ENV') !== 'production' && !['SMS', 'EMAIL', 'WHATSAPP'].some((k) => providerEnv(k as 'SMS').mode === 'real') && env('MESSAGING_MODE') !== 'real',
  /** Dev payment simulation (/dev/payments/*): never in production, never when PAYMENT_MODE=real. */
  /** Sandbox hosted checkout (unauthenticated by design: `fake-checkout/:id/complete` captures a payment). Never in production unless SANDBOX_PAYMENTS_ALLOWED=true (staging). */
  sandboxPaymentsAllowed: (env('NODE_ENV') !== 'production' || env('SANDBOX_PAYMENTS_ALLOWED') === 'true') && providerEnv('PAYMENT').mode !== 'real',
  payDevRoutesEnabled: env('NODE_ENV') !== 'production' && providerEnv('PAYMENT').mode !== 'real',
  /** SAFETY_DELIVERY_MODE=real pages the on-call phones below through the real SMS provider (ids + district only, never PHI). */
  safetyOncallPhones: env('SAFETY_ONCALL_PHONES').split(',').map((x) => x.trim()).filter(Boolean),
  appLinkBase: appLinkBaseUrl(),
  /** Same variable as WHATSAPP_WEBHOOK_SECRET in the provider contract: signs the normalised inbound-booking webhook AND verifies delivery-status webhooks. */
  whatsappWebhookSecret: scopedEnv('WHATSAPP_WEBHOOK_SECRET', 'wa_dev_webhook_secret_change_me'),
  /** Kiorly marketplace API only accepts channel MARKETPLACE|CLINIC_LINK today; flip when Kiorly adds KIORLY_WHATSAPP. */
  kiorlyAcceptsWhatsappChannel: bool('KIORLY_ACCEPTS_WHATSAPP_CHANNEL', false),
  /** Wave 9: mirror waitlist join and leave to the Clinic (`POST/DELETE /marketplace/v1/waitlist`, GC-2). Default false until the deploy order with the Clinic is agreed. */
  kiorlyWaitlistMirror: bool('KIORLY_WAITLIST_MIRROR', false),
  /** G-P0-03: act on Clinic-originated WAITLIST_OFFER (record the offer, notify the patient, accept/decline through the Clinic). Default false: acknowledged and ignored as before. */
  kiorlyWaitlistOffersInbound: bool('KIORLY_WAITLIST_OFFERS_INBOUND', false),
  /** G-P1-05: inbound webhooks run through the shared inbox runner: attempts counted, a poison event dead-lettered (answered 200 DEAD_LETTERED so the sender stops) and replayed by an operator. Default false: the receipt-only behaviour. */
  inboundDlqEnabled: bool('KX_INBOUND_DLQ_ENABLED', false),
  /** G-XP-01: the imaging port talks to the real Kiorly Radiology API of each linked facility (Passport service token). Default false: the mock centre (unchanged). */
  imagingHttpEnabled: bool('KX_IMAGING_HTTP_ENABLED', false),
  /** G-XP-01 2b-A: the Passport client-credentials identity of this platform; its secret by REFERENCE only (env:NAME or an injected aws-sm/huawei-csms path). */
  passportServiceClientId: env('PASSPORT_SERVICE_CLIENT_ID', 'kiorly-platform-service'),
  /** Passport issuer for the service identity; empty = OIDC_ISSUER (the same Passport that signs patient tokens). */
  passportServiceIssuer: env('PASSPORT_SERVICE_ISSUER', ''),
  passportServiceSecretRef: env('PASSPORT_SERVICE_CLIENT_SECRET_REF', 'env:KX_SECRET_PASSPORT_KIORLY_PLATFORM_SERVICE'),
  /** CLOSE-009: Passport IdP control-plane (`/api/v1/idp/*`). Empty = OIDC_ISSUER with `/api/v1/idp` appended. */
  passportIdpApiBase: (() => {
    const explicit = env('PASSPORT_IDP_API_BASE', '').replace(/\/+$/, '');
    if (explicit) return explicit;
    return `${env('OIDC_ISSUER', 'http://localhost:4400').replace(/\/+$/, '')}/api/v1/idp`;
  })(),
  passportIdpServiceName: env('PASSPORT_IDP_SERVICE_NAME', 'kiorly-marketplace'),
  passportIdpServiceKeyRef: env('PASSPORT_IDP_SERVICE_KEY_REF', 'env:KX_SECRET_PASSPORT_IDP_MARKETPLACE_SERVICE'),
  /**
   * R11-04: Passport Activity API base (issuer origin). Empty = OIDC_ISSUER.
   * Paths are `/api/v1/internal/activity/*`. HMAC via passportActivityServiceKeyRef.
   */
  passportActivityApiBase: (() => {
    const explicit = env('PASSPORT_ACTIVITY_API_BASE', '').replace(/\/+$/, '');
    if (explicit) return explicit;
    return env('OIDC_ISSUER', 'http://localhost:4400').replace(/\/+$/, '');
  })(),
  passportActivityServiceName: env('PASSPORT_ACTIVITY_SERVICE_NAME', 'kiorly-marketplace'),
  passportActivityServiceKeyRef: env(
    'PASSPORT_ACTIVITY_SERVICE_KEY_REF',
    'env:KX_SECRET_PASSPORT_ACTIVITY_MARKETPLACE_SERVICE',
  ),
  inboundMaxAttempts: num('KX_INBOUND_MAX_ATTEMPTS', 5),
  whatsappSessionMinutes: num('WHATSAPP_SESSION_MINUTES', 30),
  waitlistOfferMinutes: num('WAITLIST_OFFER_MINUTES', 15),
  waitlistHorizonDays: num('WAITLIST_HORIZON_DAYS', 30),
  /** KX-11 record shares: HMAC secret shared with Kiorly (KIORLY_RECORD_SHARE_HMAC_SECRET there). */
  recordShareSecret: env('KIORLY_RECORD_SHARE_HMAC_SECRET', 'dev-record-share-secret'),
  rxVerifySecret: env('RX_VERIFY_HMAC_SECRET', 'rx_dev_verify_secret_change_me'),
  /** eRx P0-4: Rx token lifetimes and limits. Patient QR tokens are re-issued every time the vault card is opened, so they can be short. */
  rxTokenTtlHours: num('RX_TOKEN_TTL_HOURS', 72),
  rxOrderTokenTtlHours: num('RX_ORDER_TOKEN_TTL_HOURS', 168),
  /** Legacy `kxrx1` tokens never expired: they now verify only until signedAt + this many days (0 = stop accepting them). */
  rxLegacyTokenDays: num('RX_LEGACY_TOKEN_DAYS', 30),
  /** Bind the token sent with a pharmacy order to that pharmacy (the verifier must then pass p=<pharmacyId>). Off until the Pharmacy sends p. */
  rxOrderTokenBindPharmacy: bool('RX_ORDER_TOKEN_BIND_PHARMACY', false),
  rxVerifyIpPerMin: num('RX_VERIFY_RATE_IP_PER_MIN', 30),
  rxVerifyTokenPerMin: num('RX_VERIFY_RATE_TOKEN_PER_MIN', 20),
  rxVerifyFailPerIp10Min: num('RX_VERIFY_RATE_FAIL_PER_IP_10MIN', 15),
  rxVerifyBase: rxVerifyBaseUrl(),
  /**
   * Vertical partners (Kiorly Pharmacy / Lab): HMAC REST, same scheme as the marketplace client. The REAL source of truth is the
   * PartnerRegistration table (ops-configurable per partner); these env values are the fallback and the dev seed source. `*BaseUrl` is the
   * partner HOST only (kiorly-contracts PARTNER_API_PATH is appended). Defaults = PARTNER_DEV_DEFAULTS; the secrets default to them in local development only (devOnly).
   */
  pharmacyBaseUrl: env('KIORLY_PHARMACY_BASE_URL', PARTNER_DEV_DEFAULTS.pharmacy.baseUrl),
  pharmacyClientKey: env('KIORLY_PHARMACY_CLIENT_KEY', PARTNER_DEV_DEFAULTS.pharmacy.clientKey),
  pharmacyClientSecret: devOnly('KIORLY_PHARMACY_CLIENT_SECRET', PARTNER_DEV_DEFAULTS.pharmacy.clientSecret),
  pharmacyWebhookSecret: devOnly('KIORLY_PHARMACY_WEBHOOK_SECRET', PARTNER_DEV_DEFAULTS.pharmacy.webhookSecret),
  labBaseUrl: env('KIORLY_LAB_BASE_URL', PARTNER_DEV_DEFAULTS.lab.baseUrl),
  labClientKey: env('KIORLY_LAB_CLIENT_KEY', PARTNER_DEV_DEFAULTS.lab.clientKey),
  labClientSecret: devOnly('KIORLY_LAB_CLIENT_SECRET', PARTNER_DEV_DEFAULTS.lab.clientSecret),
  labWebhookSecret: devOnly('KIORLY_LAB_WEBHOOK_SECRET', PARTNER_DEV_DEFAULTS.lab.webhookSecret),
  /** KNLAB01: Kiorly's registration at the Lab with the KIORLY_NURSE client source (same host as the lab by default). */
  labNurseClientKey: env('KIORLY_LAB_NURSE_CLIENT_KEY', PARTNER_DEV_DEFAULTS.labNurse.clientKey),
  labNurseClientSecret: devOnly('KIORLY_LAB_NURSE_CLIENT_SECRET', PARTNER_DEV_DEFAULTS.labNurse.clientSecret),
  /** Kiorly plan prices (Pharmacy and Lab): one platform-level signed credential, NOT tenant bound (the products' KIORLY_PLANS_ADMIN_CLIENT_KEY/SECRET). Unset = the product price screens say unavailable and the landing page shows no Pharmacy or Lab price. */
  plansAdminClientKey: env('KIORLY_PLANS_ADMIN_CLIENT_KEY', ''),
  plansAdminClientSecret: env('KIORLY_PLANS_ADMIN_CLIENT_SECRET', ''),
  /** Reference catalogue feed (ADR-063 addendum): JSON array of {product, keyId, secret}, one per consuming product, at most two active per product (rotation). DEDICATED, never the plan-price pair above. Unset = only control-plane product keys can pull. */
  referenceFeedClients: env('KIORLY_REFERENCE_FEED_CLIENTS', ''),
  /** Hosts of the product plan price routes (from the URL registry); unset falls back to the partner host above (local development). */
  plansAdminPharmacyUrl: env('KIORLY_PLANS_ADMIN_PHARMACY_URL', ''),
  plansAdminLabUrl: env('KIORLY_PLANS_ADMIN_LAB_URL', ''),
  /** Dental PlanPrice admin host (COM-15). Unset = NO_ACTIVE_PRICE until founder configures + publishes; never invent Egypt amounts. */
  plansAdminDentalUrl: env('KIORLY_PLANS_ADMIN_DENTAL_URL', ''),
  dentalBaseUrl: env('KIORLY_DENTAL_BASE_URL', ''),
  partnerTimeoutMs: num('PARTNER_TIMEOUT_MS', 8000),
  /** NEEDS_HUMAN (KX-12): marketplace take rates in basis points. 0 = unset. KX-03 §08 lists 4% / 8% only as "test points" — never final. */
  pharmacyTakeRateBps: num('PHARMACY_TAKE_RATE_BPS', 0),
  labTakeRateBps: num('LAB_TAKE_RATE_BPS', 0),
  teleConsultFeeMinor: num('TELE_CONSULT_FEE_MINOR', 0),
  /** NEEDS_HUMAN: VAT is config on Kiorly's OWN fee statements only (never reported to any authority). */
  feeStatementVatBps: num('FEE_STATEMENT_VAT_BPS', 0),
  deliveryFeeMinor: num('PHARMACY_DELIVERY_FEE_MINOR', 0),
  /** Market used to resolve policies for vertical orders (the partner's market is not carried on the order yet). Policy values: PolicyService, PROPOSED_DEFAULT delegated by founder 23 Nov 2026. */
  defaultMarket: env('DEFAULT_MARKET', 'EG').toUpperCase(),
  policyCacheSeconds: num('POLICY_CACHE_SECONDS', 30),
  analyticsMaxBatch: num('ANALYTICS_MAX_BATCH', 20),
  aiProvider: env('AI_PROVIDER', 'fake'),
  aiDailyQuota: num('AI_DAILY_QUOTA', 20),
  openaiBase: env('OPENAI_EU_BASE_URL'),
  openaiKey: env('OPENAI_EU_API_KEY'),
  jobsEnabled: bool('JOBS_ENABLED', true),
  /** Commission jobs (collection run + pending, rate/policy view sync): tick interval in ms. Default 15 minutes; clamped 1 minute .. 24 hours where it is read. */
  commissionJobIntervalMs: num('COMMISSION_JOB_INTERVAL_MS', 15 * 60_000),
  /** Notice before a money policy (commission, attribution, sponsored promotion) can take effect, in days. Default 7; counsel decides (13.15); clamped 1..90 where it is read. */
  moneyPolicyNoticeDays: num('MONEY_POLICY_NOTICE_DAYS', 7),
  /** NEEDS_HUMAN: quiet hours default (local Africa/Cairo hours) */
  quietStart: num('QUIET_HOURS_START', 22),
  quietEnd: num('QUIET_HOURS_END', 8),
  tzOffsetHours: num('MARKET_TZ_OFFSET_HOURS', 2),
  slotCacheTtlMs: num('SLOT_CACHE_TTL_MS', 60_000),
  /** Search "earliest" index: how long a provider's cached next-slot time is trusted, and the per-request refresh deadline for cold providers. */
  slotIndexTtlMs: num('SLOT_INDEX_TTL_MS', 300_000),
  slotIndexDeadlineMs: num('SLOT_INDEX_DEADLINE_MS', 6_000),
  holdMinutes: num('HOLD_MINUTES', 5),
  /** Partner connection intake (public, signed): per-IP / per-orgRef / failed-auth limits (in-memory per process) and the body cap. */
  intakeIpPerMin: num('INTAKE_RATE_IP_PER_MIN', 30),
  intakeStatusIpPerMin: num('INTAKE_STATUS_RATE_IP_PER_MIN', 120),
  intakeOrgPerHour: num('INTAKE_RATE_ORG_PER_HOUR', 20),
  intakeFailedPer10Min: num('INTAKE_RATE_FAILED_PER_10MIN', 12),
});
