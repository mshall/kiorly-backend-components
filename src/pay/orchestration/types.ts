/**
 * Kiorly Pay WS2: canonical orchestration types (mandate sections 9, 10, 11, 13, 16, 17, 18). Pure data, no I/O.
 *
 * The provider registry, provider accounts, merchants, legal entities, country payment profiles, routing policy and scoped overrides live in ONE versioned control-plane document
 * (growth-config kind PAY_CONTROL_PLANE, GLOBAL scope), so every change goes through the existing maker-checker engine (draft, submit, second-person approval, effective date,
 * diff, rollback as a new version, propagation monitor). Runtime facts (attempts, routing decisions, kill switches) are database rows that reference the document version.
 * Names follow WS1's `@kiorly/pay-contract` 1.0.0 so the types become re-exports when it is published.
 */

export const LIFECYCLE_STATES = ['REGISTERED', 'CONFIGURED', 'SANDBOX_PENDING', 'SANDBOX_VERIFIED', 'CERTIFIED', 'APPROVED', 'ACTIVE', 'DEGRADED', 'SUSPENDED', 'DRAINING', 'DISABLED', 'RETIRED'] as const;
export type LifecycleState = (typeof LIFECYCLE_STATES)[number];

/** Allowed lifecycle moves (mandate section 16). Never destructive: RETIRED keeps every row and reference. */
export const LIFECYCLE_TRANSITIONS: Record<LifecycleState, readonly LifecycleState[]> = {
  REGISTERED: ['CONFIGURED', 'RETIRED'],
  CONFIGURED: ['SANDBOX_PENDING', 'RETIRED'],
  SANDBOX_PENDING: ['SANDBOX_VERIFIED', 'CONFIGURED'],
  SANDBOX_VERIFIED: ['CERTIFIED', 'ACTIVE', 'CONFIGURED'], // ACTIVE here only for a SANDBOX or SIMULATED account (validator)
  CERTIFIED: ['APPROVED', 'CONFIGURED'],
  APPROVED: ['ACTIVE', 'DISABLED'],
  ACTIVE: ['DEGRADED', 'SUSPENDED', 'DRAINING', 'DISABLED'],
  DEGRADED: ['ACTIVE', 'SUSPENDED', 'DRAINING', 'DISABLED'],
  SUSPENDED: ['ACTIVE', 'DRAINING', 'DISABLED'],
  DRAINING: ['DISABLED', 'ACTIVE'],
  DISABLED: ['ACTIVE', 'DRAINING', 'RETIRED'],
  RETIRED: [],
};

/** What each lifecycle state still allows (mandate sections 16 and 37 C, I). */
export type ProviderOperation = 'NEW_PAYMENT' | 'CAPTURE' | 'VOID' | 'REFUND' | 'INQUIRY' | 'WEBHOOK' | 'DISPUTE' | 'SETTLEMENT_IMPORT' | 'RECONCILIATION' | 'PAYOUT';
const FOLLOW_UP: readonly ProviderOperation[] = ['CAPTURE', 'VOID', 'REFUND', 'INQUIRY', 'WEBHOOK', 'DISPUTE', 'SETTLEMENT_IMPORT', 'RECONCILIATION', 'PAYOUT'];
const RECORDS_ONLY: readonly ProviderOperation[] = ['INQUIRY', 'WEBHOOK', 'DISPUTE', 'SETTLEMENT_IMPORT', 'RECONCILIATION'];
export const LIFECYCLE_ALLOWS: Record<LifecycleState, readonly ProviderOperation[]> = {
  REGISTERED: [], CONFIGURED: [], SANDBOX_PENDING: [], SANDBOX_VERIFIED: [], CERTIFIED: [], APPROVED: [],
  ACTIVE: ['NEW_PAYMENT', ...FOLLOW_UP],
  DEGRADED: ['NEW_PAYMENT', ...FOLLOW_UP],
  SUSPENDED: FOLLOW_UP, // emergency stop for new payments; money already taken is still serviced
  DRAINING: FOLLOW_UP,
  DISABLED: FOLLOW_UP, // scenario C: refunds, disputes and reconciliation of history still work
  RETIRED: RECORDS_ONLY, // obligations resolved first (retirement check); late webhooks and reports are still recorded
};
export const lifecycleAllows = (s: LifecycleState, op: ProviderOperation) => LIFECYCLE_ALLOWS[s].includes(op);

export const CAPABILITIES = ['HOSTED_CHECKOUT', 'EMBEDDED_CHECKOUT', 'AUTHORIZE', 'CAPTURE', 'VOID', 'STATUS_INQUIRY', 'REFUND', 'PARTIAL_REFUND', 'SAVED_METHOD', 'TOKEN_CHARGE', 'RECURRING', 'PAYMENT_LINK', 'WALLET', 'CASH_REFERENCE', 'BANK_TRANSFER', 'PAYOUT', 'MARKETPLACE_SPLIT', 'SETTLEMENT_REPORT', 'DISPUTE_NOTICE', 'QR', 'POS', 'BNPL'] as const;
export type Capability = (typeof CAPABILITIES)[number];

/** The eight eligibility layers of mandate section 11. A capability is available to a product only when ALL hold (and, for SANDBOX or SIMULATED accounts, production approval is not needed). */
export const CAPABILITY_LAYERS = ['implemented', 'documented', 'countryAvailable', 'merchantEnabled', 'contractApproved', 'sandboxVerified', 'productionApproved', 'operational'] as const;
export type CapabilityLayer = (typeof CAPABILITY_LAYERS)[number];
export type CapabilityLayers = Record<CapabilityLayer, boolean>;

export const METHOD_FAMILIES = ['card', 'wallet', 'cash_reference', 'bank_transfer', 'qr', 'bnpl', 'pos'] as const;
export type MethodFamily = (typeof METHOD_FAMILIES)[number];

export const ENVIRONMENTS = ['SIMULATED', 'SANDBOX', 'LIVE'] as const;
export type PayEnvironment = (typeof ENVIRONMENTS)[number];

/** Mandate section 18: three operating models, separate ownership, merchant relationship, fees and ledger accounting. */
export const OPERATING_MODELS = ['STANDALONE', 'MARKETPLACE', 'SAAS'] as const;
export type OperatingModel = (typeof OPERATING_MODELS)[number];

export interface LegalEntity {
  id: string; name: string; country: string; taxRegistrationRef?: string;
  /** WS3 (G22): Arabic name printed on bilingual financial documents. */
  nameAr?: string;
  /** WS3: the VAT line on Kiorly commission invoices issued by this entity; null or absent = not configured (LG-COM VAT open). Basis points, never a float. */
  commissionInvoiceTax?: { rateBps: number; labelEn: string; labelAr: string } | null;
}
export interface ProviderEntry { id: string; adapter: string; adapterVersion: string; displayName: string; brandingRequired?: boolean }
/** G12: brands inside the wallet family. Apple Pay and Google Pay require their brand marks (branding). */
export const WALLET_BRANDS = ['apple_pay', 'google_pay', 'vodafone_cash', 'orange_cash', 'etisalat_cash'] as const;
export type WalletBrand = (typeof WALLET_BRANDS)[number];
export interface CapabilityGrant { capability: Capability; methods: MethodFamily[]; layers: CapabilityLayers; /** Wallet brands this grant covers (absent = any wallet the adapter offers; a request for a brand then needs it listed). */ brands?: WalletBrand[] }
export interface ProviderAccount {
  id: string; providerId: string; legalEntityId: string; environment: PayEnvironment; lifecycle: LifecycleState;
  countries: string[]; currencies: string[]; operatingModels: OperatingModel[]; ownership: 'PLATFORM' | 'MERCHANT';
  /** Secret references by NAME only (for example `/kiorly/test/paymob-api-key`); never a value. */
  secretRefs: Record<string, string>;
  capabilities: CapabilityGrant[];
  limits?: { minAmountMinor?: number; maxAmountMinor?: number };
  /** Fees as configuration; null = unknown (cost routing then refuses to claim a cost). */
  cost?: { fixedMinor: number | null; percentBps: number | null };
  priority?: number; weight?: number;
  certifiedAt?: string; commercialApprovedAt?: string; activatedAt?: string; retiredAt?: string;
}
export interface MerchantAccountLink { providerAccountId: string; providerMerchantRef?: string; status: 'ACTIVE' | 'SUSPENDED'; methods?: MethodFamily[] }
export interface Merchant {
  id: string; tenantRef: string; product: string; country: string; legalEntityId?: string; operatingModel: OperatingModel;
  status: 'ONBOARDING' | 'ACTIVE' | 'SUSPENDED' | 'CLOSED'; kybStatus: 'NOT_STARTED' | 'PROVIDER_MANAGED_PENDING' | 'APPROVED' | 'REJECTED';
  riskClass?: 'LOW' | 'MEDIUM' | 'HIGH'; accounts: MerchantAccountLink[];
  /** The organisation's default merchant for this product when it has several (for example STANDALONE and MARKETPLACE). At most one per organisation and product. */
  isDefault?: boolean;
  /** Shown to the product (and the payer) when a merchant must be chosen; never a provider name. */
  displayName?: { en: string; ar: string };
  /** Mandate section 17: onboarding tracked by REFERENCE only (documents live with the provider or in the document store; KYC data is minimised, never copied here). */
  onboarding?: {
    businessRegistrationRef?: string; commercialAgreementRef?: string; feeScheduleRef?: string; commissionAgreementRef?: string;
    /** Verified beneficiary reference for settlement (ben_...), never an account number. */
    settlementBeneficiaryRef?: string;
    providerOnboarding?: Array<{ providerAccountId: string; state: 'NOT_STARTED' | 'SUBMITTED' | 'PROVIDER_REVIEW' | 'APPROVED' | 'REJECTED'; providerMerchantRef?: string }>;
    approvedBy?: string; approvedAt?: string; restrictions?: string[];
  };
}
/**
 * Which merchant pays when an organisation has several for one product and the product did not send merchantRef.merchantId. The most specific rule wins (tenantRef, then product, then country,
 * then a rule with no scope). Strategies: DEFAULT_MERCHANT (the merchant marked isDefault, or `merchantId`), PREFER_OPERATING_MODEL (the first model in `preferOperatingModels` that has exactly
 * one ACTIVE merchant), REQUIRE_CHOICE (the product must choose). With no rule, a merchant marked isDefault wins; otherwise the product must choose.
 */
export interface MerchantSelectionRule {
  scope?: { product?: string; tenantRef?: string; country?: string };
  strategy: 'DEFAULT_MERCHANT' | 'PREFER_OPERATING_MODEL' | 'REQUIRE_CHOICE';
  merchantId?: string; preferOperatingModels?: OperatingModel[];
}
export interface CountryPaymentProfile {
  country: string; currencies: string[]; defaultCurrency: string; settlementCurrencies: string[]; methods: MethodFamily[]; timeZone: string;
  legalEntityIds: string[]; refundWindowDays: number;
  /** The platform's own legal entity in this market: the issuer of Kiorly documents (receipts, commission invoices) for payments in this country. */
  platformLegalEntityId?: string; dataResidency?: string; localAcquiringRequired?: boolean;
}
export const SCOPE_DIMENSIONS = ['region', 'country', 'legalEntityId', 'product', 'vertical', 'tenantRef', 'merchantId', 'providerAccountId', 'method', 'currency', 'environment'] as const;
export type ScopeDimension = (typeof SCOPE_DIMENSIONS)[number];
export type Scope = Partial<Record<ScopeDimension, string>>;
export interface ScopedOverride { scope: Scope; settings: Record<string, unknown>; /** A locked setting cannot be changed by any more specific override (security, regulatory, commercial). */ locked?: boolean; reason?: string }
export interface Restriction { scope: Scope; denyProviderAccountIds?: string[]; denyMethods?: MethodFamily[]; reason: string }

export const ROUTING_STRATEGIES = ['PRIORITY', 'WEIGHTED', 'MERCHANT_PREFERENCE', 'SUCCESS_RATE', 'COST'] as const;
export type RoutingStrategy = (typeof ROUTING_STRATEGIES)[number];
export interface RoutingRule {
  id: string;
  match: { country?: string; currency?: string; method?: MethodFamily; product?: string; merchantId?: string };
  strategy?: RoutingStrategy; order?: string[]; weights?: Record<string, number>;
  /** Canary: this share (0-100) of matching payments goes to the named account when it is eligible; the rest follow the rule. */
  canary?: { providerAccountId: string; percent: number };
}
export interface RoutingPolicy { label: string; defaultStrategy: RoutingStrategy; rules: RoutingRule[]; /** Shadow: a second strategy evaluated and recorded beside every live decision; it never sends anything. */ shadowStrategy?: RoutingStrategy; minSuccessSamples?: number }

export interface PayControlPlaneDoc {
  schemaVersion: 1;
  legalEntities: LegalEntity[];
  providers: ProviderEntry[];
  providerAccounts: ProviderAccount[];
  merchants: Merchant[];
  countryProfiles: CountryPaymentProfile[];
  routing: RoutingPolicy;
  overrides: ScopedOverride[];
  restrictions: Restriction[];
  /** Where Kiorly Pay tells a product about its payments (contract events PaymentIntentStatusChanged, PaymentRefundStatusChanged), signed with the product's callback secret (reference only). */
  productCallbacks?: ProductCallback[];
  /** How a merchant is chosen when an organisation has several for one product (maker-checker like the rest of the document). */
  merchantSelection?: MerchantSelectionRule[];
  /** Approved failover pairs (W65). Absent = NO failover: a payment whose provider failed before acting fails; it is never sent elsewhere. Maker-checker like the rest of the document. */
  failoverPolicy?: import('@kiorly/pay-contract').ApprovedFailoverPolicy;
}
export interface ProductCallback { product: string; url: string; secretRef: string }

export const EMPTY_CONTROL_PLANE: PayControlPlaneDoc = { schemaVersion: 1, legalEntities: [], providers: [], providerAccounts: [], merchants: [], countryProfiles: [], routing: { label: 'none', defaultStrategy: 'PRIORITY', rules: [] }, overrides: [], restrictions: [] };

/** What a product asks for: never a provider name. */
export interface PaymentContext {
  product: string; tenantRef: string; merchantId?: string; country: string; currency: string; amountMinor: number; method: MethodFamily;
  capability?: Capability; environment: PayEnvironment; vertical?: string; channel?: 'web' | 'ios' | 'android' | 'pos';
  /** G12: a wallet brand the payer chose (Apple Pay, Google Pay, a mobile wallet). */
  brand?: WalletBrand;
  /** Deterministic bucketing key for weighted and canary routing (the payment id), so a retry of the same payment lands on the same account. */
  bucketKey: string;
}

/** ISO 4217 minor-unit digits for the currencies the platform knows, incl. zero- and three-decimal ones (mandate section 9). Anything else is refused until added. */
export const CURRENCY_DIGITS: Record<string, number> = { EGP: 2, SAR: 2, AED: 2, QAR: 2, OMR: 3, KWD: 3, BHD: 3, JOD: 3, USD: 2, EUR: 2, GBP: 2, JPY: 0, KRW: 0 };
