// Types and ports of the shared secure-sharing token capability (KUXF CAP-09, W380). Leaf module: `node:crypto` only, no Nest, no Prisma, no network.
// Wire shapes (`SharePreviewWire`, `RedeemWire`, ...) are the server half of the contract that `@kiorly/secure-sharing` (client) validates strictly.

export const SHARE_CONTRACT_VERSION = 1 as const;
/** Kill switch key in the contracts flag catalogue (default ON). Off: no mint, no redeem, no verify, no authorize; revoke ALWAYS keeps working. */
export const SHARE_TOKEN_FLAG = 'kuxf.secure_sharing' as const;

export type ShareScope = 'general' | 'clinical';
/** Closed, content-free categories: the only thing a preview may say about what is shared. */
export type ShareCategory = 'document' | 'report' | 'image' | 'other';
export type RevokeReason = 'sender' | 'admin' | 'locked' | 'expired_cleanup';

/** Who calls mint and revoke. The CALLER (an authenticated product service) establishes this; the module trusts nothing else about a request. */
export interface ShareActor {
  readonly tenantId: string;
  readonly actorId: string;
  /** The caller's own authorization decision: this actor may revoke shares created by others of the same tenant (for example a clinic admin). */
  readonly canRevokeAny?: boolean;
}

export interface MintInput {
  readonly actor: ShareActor;
  /** Product that owns the shared thing (`clinic`, `pharmacy`, ...). authorize() must be called by the same product: no cross-product access. */
  readonly productKey: string;
  /** Opaque id of the shared thing inside the product. Stays server side: never in the link, the preview, an audit event or a log. */
  readonly resourceRef: string;
  readonly category: ShareCategory;
  readonly scope: ShareScope;
  /** Opaque id of the intended recipient record (never a name, phone number or e-mail). REQUIRED for the clinical scope. */
  readonly recipientRef?: string;
  readonly ttlSeconds?: number;
  readonly maxAccesses?: number;
}

export interface MintResult {
  readonly shareId: string;
  /** The access code. Returned ONCE; only its keyed hash is stored. Hand it to the sender's UI, never to a log, a link or a notification. */
  readonly secret: string;
  readonly expiresAt: number;
  readonly maxAccesses: number;
  readonly requiresRecipientVerification: boolean;
}

export interface ShareRecord {
  readonly shareId: string;
  readonly tenantId: string;
  readonly productKey: string;
  readonly createdBy: string;
  readonly scope: ShareScope;
  readonly category: ShareCategory;
  readonly resourceRef: string;
  readonly recipientRef: string | null;
  readonly secretHash: string;
  readonly requiresRecipientVerification: boolean;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly maxAccesses: number;
  accessCount: number;
  failedAttempts: number;
  revokedAt: number | null;
  revokedReason: RevokeReason | null;
}

export type GrantStatus = 'pending_verification' | 'active';
export interface GrantRecord {
  readonly grantId: string;
  readonly shareId: string;
  readonly tenantId: string;
  status: GrantStatus;
  /** Keyed hash of the grant secret; set when the grant becomes active. */
  grantHash: string | null;
  readonly createdAt: number;
  /** Pending: end of the verification window. Active: end of the grant. */
  expiresAt: number;
  verifyAttempts: number;
}

/** Persistence port. Every method is atomic in the implementation (one SQL statement or one transaction). There is NO un-revoke and NO update of secretHash. */
export interface ShareStore {
  insertShare(r: ShareRecord): Promise<void>;
  getShare(shareId: string): Promise<ShareRecord | null>;
  /** One-way and idempotent: the first revocation wins, a later call returns the stored record unchanged. null = no such share in that tenant. */
  revokeShare(shareId: string, tenantId: string, at: number, reason: RevokeReason): Promise<ShareRecord | null>;
  /** Atomically increments failedAttempts and returns the new value. */
  recordFailedAttempt(shareId: string): Promise<number>;
  /** Atomically increments accessCount ONLY while not revoked, not expired and accessCount < maxAccesses. Returns the new count, or null when refused. */
  tryConsumeAccess(shareId: string, now: number): Promise<number | null>;
  insertGrant(g: GrantRecord): Promise<void>;
  getGrant(grantId: string): Promise<GrantRecord | null>;
  /** Atomically moves a pending grant to active (only from pending). Returns false when it was not pending. */
  activateGrant(grantId: string, grantHash: string, expiresAt: number): Promise<boolean>;
  /** Atomically increments verifyAttempts of a pending grant and returns the new value. */
  recordVerifyAttempt(grantId: string): Promise<number>;
}

export interface RateLimitResult { readonly allowed: boolean; readonly retryAfterMs: number }
export interface RateLimiter { hit(key: string, limit: number, windowMs: number): Promise<RateLimitResult> }

/** Checks the recipient (for example a one-time code to the contact stored in the product, or a Passport step-up). The module never learns the channel or the contact. */
export interface RecipientVerifier {
  start(i: { shareId: string; tenantId: string; recipientRef: string; challengeId: string }): Promise<void>;
  check(i: { shareId: string; tenantId: string; recipientRef: string; challengeId: string; proof: string }): Promise<boolean>;
}

/** The caller's resource authorization: may this actor share this resource at this scope? Required; there is no default allow. */
export interface ShareAuthorizer { canShare(i: { actor: ShareActor; productKey: string; resourceRef: string; scope: ShareScope }): Promise<boolean> | boolean }

export type AuditEventName =
  | 'share.minted' | 'share.mint_denied' | 'share.preview' | 'share.redeem' | 'share.verify_started' | 'share.verify' | 'share.granted'
  | 'share.authorize' | 'share.revoked' | 'share.revoke_denied' | 'share.rate_limited' | 'share.locked' | 'share.disabled';
export type AuditReason =
  | 'ok' | 'invalid_input' | 'not_authorized' | 'ttl_out_of_bounds' | 'access_limit_out_of_bounds' | 'recipient_required' | 'unavailable' | 'wrong_code'
  | 'rate_limited' | 'locked' | 'access_limit_reached' | 'verification_failed' | 'verification_unavailable' | 'tenant_mismatch' | 'product_mismatch'
  | 'expired' | 'revoked' | 'not_found' | 'kill_switch' | 'store_error';

/** CLOSED audit event: ids, enumerations and counts only. No secret, grant, recipient reference, resource reference, name, address or free text can be expressed. */
export interface ShareAuditEvent {
  readonly event: AuditEventName;
  readonly at: number;
  readonly outcome: 'ok' | 'denied' | 'error';
  readonly reason: AuditReason;
  readonly shareId: string | null;
  readonly tenantId: string | null;
  readonly actorId: string | null;
  readonly productKey: string | null;
  readonly scope: ShareScope | null;
  readonly counts: { readonly accessCount?: number; readonly maxAccesses?: number; readonly failedAttempts?: number; readonly ttlSeconds?: number };
}
export interface AuditSink { record(e: ShareAuditEvent): Promise<void> | void }

// ---- wire shapes (what the HTTP layer of a product returns; the client validates them strictly) ----
export type SharePreviewWire =
  | { readonly v: 1; readonly state: 'unavailable' }
  | { readonly v: 1; readonly state: 'rate_limited'; readonly retryAfterSeconds: number }
  | { readonly v: 1; readonly state: 'available'; readonly category: ShareCategory; readonly clinical: boolean; readonly requiresCode: true; readonly requiresVerification: boolean; readonly expiresAt: number };
export type RedeemWire =
  | { readonly v: 1; readonly status: 'granted'; readonly grant: string; readonly expiresAt: number }
  | { readonly v: 1; readonly status: 'verification_required'; readonly challengeId: string }
  | { readonly v: 1; readonly status: 'denied' }
  | { readonly v: 1; readonly status: 'rate_limited'; readonly retryAfterSeconds: number }
  | { readonly v: 1; readonly status: 'disabled' };
export type VerifyWire =
  | { readonly v: 1; readonly status: 'granted'; readonly grant: string; readonly expiresAt: number }
  | { readonly v: 1; readonly status: 'denied' }
  | { readonly v: 1; readonly status: 'rate_limited'; readonly retryAfterSeconds: number }
  | { readonly v: 1; readonly status: 'disabled' };

export interface AuthorizedShare {
  readonly shareId: string;
  readonly tenantId: string;
  readonly productKey: string;
  readonly scope: ShareScope;
  readonly category: ShareCategory;
  /** The product serves THIS resource and nothing else. */
  readonly resourceRef: string;
  readonly expiresAt: number;
}

export class ShareTokenError extends Error {
  constructor(public readonly code: 'SHARE_DISABLED' | 'SHARE_NOT_AUTHORIZED' | 'SHARE_TTL_OUT_OF_BOUNDS' | 'SHARE_ACCESS_LIMIT_OUT_OF_BOUNDS' | 'SHARE_RECIPIENT_REQUIRED' | 'SHARE_INVALID_INPUT' | 'SHARE_MISCONFIGURED' | 'SHARE_STORE_ERROR' | 'SHARE_RATE_LIMITED') {
    super(code);
    this.name = 'ShareTokenError';
  }
}
