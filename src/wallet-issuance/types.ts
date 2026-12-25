import type { WalletActorRole, WalletDeviceClass, WalletErrorCode, WalletPassState, WalletProviderId, WalletResult, WalletRevokeReason, WalletTemplateId } from './vocabulary';

/** Closed error codes of the service (thrown only for caller mistakes, authorization, conflicts and infrastructure; adapter outcomes are `WalletResult`s). */
export const WALLET_ISSUANCE_ERROR_CODES = [
  'WALLET_INVALID_INPUT', 'WALLET_NOT_AUTHORIZED', 'WALLET_NOT_FOUND', 'WALLET_ILLEGAL_TRANSITION', 'WALLET_IDEMPOTENCY_CONFLICT', 'WALLET_RATE_LIMITED',
  'WALLET_TEMPLATE_UNKNOWN', 'WALLET_TEMPLATE_RETIRED', 'WALLET_NEVER_ELIGIBLE', 'WALLET_TOKEN_INVALID', 'WALLET_CONFLICT', 'WALLET_STORE_ERROR', 'WALLET_MISCONFIGURED', 'WALLET_DISABLED',
] as const;
export type WalletIssuanceErrorCode = (typeof WALLET_ISSUANCE_ERROR_CODES)[number];
/** The message is the code: no value, id or provider text is ever put in an error. */
export class WalletIssuanceError extends Error {
  constructor(readonly code: WalletIssuanceErrorCode) { super(code); }
}
Object.defineProperty(WalletIssuanceError.prototype, 'name', { value: 'WalletIssuanceError' }); // not an own property: the object carries the code and nothing else

// ---- Issuer adapter port (design section 5) -------------------------------------------------------------------------------------------------------------------------
export type WalletOperation = 'issue' | 'update' | 'revoke' | 'status';
export type WalletAdapterEvidence = 'UNVERIFIED' | 'FIXTURE_TESTED' | 'ISSUER_CONFIGURED' | 'SIGNING_VERIFIED' | 'DEVICE_VERIFIED';
export type WalletSigningMethod = 'kms_p256' | 'kms_rsa' | 'provider_api' | 'external_secret' | 'none';
export interface AdapterCapabilities {
  readonly types: Readonly<Partial<Record<WalletTemplateId, { readonly versions: readonly number[]; readonly operations: readonly WalletOperation[] }>>>;
  /** ISO 3166 alpha-2 codes the issuer account is verified for; empty until VERIFIED. */
  readonly regions: readonly string[];
  /** Device classes this adapter can distribute to (wallet_apple => ios, wallet_google => android, wallet_huawei => huawei). */
  readonly deviceClasses: readonly WalletDeviceClass[];
  readonly signing: { readonly method: WalletSigningMethod; readonly certificateExpiry?: string; readonly rotation: 'supported' | 'manual' };
  readonly evidence: WalletAdapterEvidence;
}
export interface AdapterHealth { readonly configured: boolean; readonly certificateDaysToExpiry?: number; readonly evidence: WalletAdapterEvidence }
/** What an adapter sees: opaque ids and closed fields only. Never a name, never a subject handle. */
export interface IssueRequest {
  readonly passId: string; readonly ref: string; readonly tenantId: string; readonly templateId: WalletTemplateId; readonly templateVersion: number; readonly region: string;
  readonly deviceClass: WalletDeviceClass; readonly revision: number; readonly expiresAt: number; readonly fields: Readonly<Record<string, string>>; readonly idempotencyKey: string;
}
export interface UpdateRequest extends IssueRequest { readonly previousRevision: number }
export interface RevokeRequest { readonly passId: string; readonly ref: string; readonly tenantId: string; readonly templateId: WalletTemplateId; readonly idempotencyKey: string }
/** A distribution artifact (pkpass reference, save link, provider pass reference): never key material. */
export interface IssueResult { readonly artifact: string }
export type UpdateResult = { readonly updated: true };
export type RevokeResult = { readonly voided: true };
export type ProviderStatus = { readonly state: 'unknown' | 'installed' | 'removed' | 'voided' };
export interface IssuerAdapter {
  readonly id: WalletProviderId | (string & {});
  /** Pure, no network. The source of the Control Center capability matrix. */
  describe(): AdapterCapabilities;
  health(): Promise<AdapterHealth>;
  issue(req: IssueRequest): Promise<WalletResult<IssueResult>>;
  update?(req: UpdateRequest): Promise<WalletResult<UpdateResult>>;
  revoke?(req: RevokeRequest): Promise<WalletResult<RevokeResult>>;
  status?(ref: string): Promise<WalletResult<ProviderStatus>>;
}

// ---- Records ----------------------------------------------------------------------------------------------------------------------------------------------------------
export type ProviderVoid = 'NONE' | 'PENDING' | 'DONE' | 'UNSUPPORTED' | 'FAILED';
export type Distribution = 'pending' | 'wallet';
export interface PassRecord {
  readonly passId: string;            // wpa_<26>
  readonly ref: string;               // kq2_<26> opaque revocable reference (the only value on the pass or in the barcode)
  readonly tenantId: string;
  readonly subjectRef: string;        // opaque handle of the subject, resolved by the owning product; never a name
  readonly templateId: WalletTemplateId;
  readonly templateVersion: number;
  readonly provider: WalletProviderId | (string & {});
  readonly region: string;
  readonly deviceClass: WalletDeviceClass;
  readonly state: WalletPassState;
  readonly revision: number;
  readonly distribution: Distribution;
  readonly fields: Readonly<Record<string, string>>;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly createdBy: string;
  readonly idempotencyKey: string;
  readonly requestHash: string;
  /** Distribution artifact, returned once to the token holder. Not key material. */
  readonly artifact: string | null;
  readonly providerVoid: ProviderVoid;
  readonly replacedByRef: string | null;
  readonly endedReason: string | null;
  readonly correlationId: string;
}
export interface DistributionTokenRecord {
  readonly tokenHash: string; readonly passId: string; readonly tenantId: string; readonly subjectRef: string; readonly deviceClass: WalletDeviceClass;
  readonly createdAt: number; readonly expiresAt: number; readonly consumedAt: number | null;
}
export interface RevocationEntry { readonly ref: string; readonly tenantId: string; readonly passId: string; readonly revokedAt: number; readonly reasonCode: string; readonly seq?: number }

/** Contract event payloads (`WalletPassStateChanged`, `WalletPassRevoked`, `@kiorly/contracts` 2.23.0). The store writes them to the outbox in the SAME transaction as the pass. */
export interface WalletOutboxEvent { readonly type: 'WalletPassStateChanged' | 'WalletPassRevoked'; readonly aggregateId: string; readonly data: Readonly<Record<string, string | number>> }
export type WalletAuditName =
  | 'wallet.pass.created' | 'wallet.pass.authorized' | 'wallet.pass.signed' | 'wallet.pass.distributed' | 'wallet.pass.install_reported' | 'wallet.pass.activated' | 'wallet.pass.updated'
  | 'wallet.pass.expired' | 'wallet.pass.revoked' | 'wallet.pass.replaced' | 'wallet.pass.failed' | 'wallet.pass.fallback_in_app' | 'wallet.denied' | 'wallet.rate_limited' | 'wallet.replay_denied' | 'wallet.disabled' | 'wallet.check';
export type WalletAuditReason = 'ok' | 'invalid_input' | 'not_authorized' | 'rate_limited' | 'kill_switch' | 'unsupported' | 'not_configured' | 'illegal_transition' | 'token_invalid' | 'idempotency_conflict' | 'not_found' | 'provider_error' | 'expired' | 'revoked' | 'never_eligible' | 'template' | 'store_error' | 'cancelled' | 'replaced';
/** Closed audit shape: ids, enumerations and counts. No payload, no field value, no token, no artifact, no provider text. */
export interface WalletAuditEvent {
  readonly event: WalletAuditName; readonly at: number; readonly outcome: 'ok' | 'denied' | 'error'; readonly reason: WalletAuditReason;
  readonly tenantId: string | null; readonly actorId: string | null; readonly passId: string | null; readonly ref: string | null;
  readonly templateId: string | null; readonly provider: string | null; readonly fromState: WalletPassState | null; readonly toState: WalletPassState | null;
}
export interface CommitBatch {
  /** Compare-and-set: the row must still be in `expectedState` at `expectedRevision` (or must not exist when `expected` is null). */
  readonly writes: ReadonlyArray<{ readonly record: PassRecord; readonly expected: { readonly state: WalletPassState; readonly revision: number } | null }>;
  readonly tokens?: readonly DistributionTokenRecord[];
  readonly revocations?: readonly RevocationEntry[];
  readonly events: readonly WalletOutboxEvent[];
  readonly audit: readonly WalletAuditEvent[];
}
/** Persistence port. `commit` is ONE transaction: all writes, tokens, revocation entries, outbox events and audit rows, or none (the outbox pattern). A failed compare-and-set returns false. */
export interface WalletStore {
  getPass(passId: string): Promise<PassRecord | null>;
  getPassByRef(ref: string): Promise<PassRecord | null>;
  findByIdempotency(tenantId: string, idempotencyKey: string): Promise<PassRecord | null>;
  commit(batch: CommitBatch): Promise<boolean>;
  /** Single-use: atomically marks the token consumed when it exists, is unconsumed, unexpired and bound to this tenant, subject and device class. Returns the token row or null. */
  consumeToken(tokenHash: string, bind: { tenantId: string; subjectRef: string; deviceClass: WalletDeviceClass }, now: number): Promise<DistributionTokenRecord | null>;
  isRevoked(tenantId: string, ref: string): Promise<boolean>;
  listRevocations(tenantId: string, afterSeq: number, limit: number): Promise<readonly RevocationEntry[]>;
  listExpirable(now: number, limit: number): Promise<readonly PassRecord[]>;
  /** Outstanding provider voids (providerVoid PENDING or FAILED) for the retry job. */
  listPendingVoids(limit: number): Promise<readonly PassRecord[]>;
}

// ---- Caller ports -----------------------------------------------------------------------------------------------------------------------------------------------------
export interface WalletActor {
  readonly tenantId: string; readonly actorId: string; readonly role: WalletActorRole;
  /** Subject callers: the subject they act for (must equal the pass subject). */
  readonly subjectRef?: string;
  /** True only when the caller recorded the subject's consent for this issuance. */
  readonly consent?: boolean;
  readonly canRevokeAny?: boolean;
  /** True when the caller recorded an identity step-up (required by identity-type templates). */
  readonly stepUp?: boolean;
}
export interface IssuanceAuthorization { readonly actor: WalletActor; readonly subjectRef: string; readonly templateId: WalletTemplateId; readonly provider: string }
export interface WalletAuthorizer {
  /** The product's decision (subject consent or staff role in the same tenant; step-up for identity-type passes). No default allow. */
  canIssue(req: IssuanceAuthorization): Promise<boolean>;
}
export interface RateLimitResult { readonly allowed: boolean; readonly retryAfterMs: number }
export interface RateLimiter { hit(key: string, limit: number, windowMs: number): Promise<RateLimitResult> }
export interface AuditSink { record(event: WalletAuditEvent): Promise<void> }

// ---- Inputs and wire shapes -------------------------------------------------------------------------------------------------------------------------------------------
export interface CreatePassInput {
  readonly actor: WalletActor; readonly idempotencyKey: string; readonly subjectRef: string; readonly templateId: WalletTemplateId; readonly templateVersion?: number;
  readonly provider: WalletProviderId | (string & {}); readonly region: string; readonly deviceClass: WalletDeviceClass; readonly fields?: Readonly<Record<string, string>>;
  readonly ttlSeconds?: number; readonly correlationId?: string;
  /** `passport_ref` only: admit an existing Passport `kq2_` registry handle as the pass reference instead of a generated one. */
  readonly admittedRef?: string;
}
export interface PassView {
  readonly passId: string; readonly ref: string; readonly state: WalletPassState; readonly revision: number; readonly templateId: WalletTemplateId; readonly templateVersion: number;
  readonly provider: string; readonly region: string; readonly distribution: Distribution; readonly expiresAt: number;
}
export type InAppReason = 'UNSUPPORTED' | 'NOT_CONFIGURED' | 'KILL_SWITCH' | 'PROVIDER_REJECTED' | 'TRANSIENT';
export type SignOutcome =
  | { readonly kind: 'wallet'; readonly pass: PassView; readonly distributionToken: string; readonly tokenExpiresAt: number }
  | { readonly kind: 'in_app_code'; readonly pass: PassView; readonly code: string; readonly reason: InAppReason }
  /** The issuer rejected the pass for good (PROVIDER_REJECTED or INVALID): the pass is FAILED and its reference is dead. */
  | { readonly kind: 'failed'; readonly pass: PassView; readonly code: WalletErrorCode };
export type UpdateOutcome = { readonly ok: true; readonly pass: PassView } | { readonly ok: false; readonly code: WalletErrorCode; readonly reason: 'UNSUPPORTED' | 'KILL_SWITCH' | 'NOT_CONFIGURED' | 'PROVIDER_REJECTED' | 'TRANSIENT'; readonly replaceInstead: boolean };
export interface DistributionResult { readonly pass: PassView; readonly artifact: string }
export interface RevokeOutcome { readonly pass: PassView; readonly alreadyEnded: boolean; readonly providerVoid: ProviderVoid }
/** Point-of-use answer. Unknown, malformed and other-tenant references are indistinguishable (`unknown`). */
export type CheckOutcome = { readonly valid: true; readonly templateId: WalletTemplateId; readonly state: WalletPassState; readonly expiresAt: number } | { readonly valid: false; readonly reason: 'unknown' | 'revoked' | 'expired' | 'not_active' };
export type { WalletActorRole, WalletDeviceClass, WalletErrorCode, WalletPassState, WalletProviderId, WalletResult, WalletRevokeReason, WalletTemplateId };
