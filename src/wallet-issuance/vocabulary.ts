// Wallet pass vocabulary used by the issuance core. It mirrors `@kiorly/contracts` 2.23.0 `wallet-issuance` (states, template ids, provider ids, error codes, transition table).
// The module stays a leaf (node:crypto only) so it does not depend on the contracts pin of the consuming service; `wallet-issuance.vocabulary.unit.spec.ts` asserts equality with
// the installed contracts (this repository pins contracts 2.25.0 or newer), so the two copies cannot drift unnoticed.

export const WALLET_PASS_STATES = ['DRAFTED', 'AUTHORIZED', 'SIGNED', 'DISTRIBUTED', 'INSTALL_REPORTED', 'ACTIVE', 'UPDATED', 'EXPIRED', 'REVOKED', 'REPLACED', 'FAILED'] as const;
export type WalletPassState = (typeof WALLET_PASS_STATES)[number];
export const WALLET_TEMPLATE_IDS = ['patient_identity_ref', 'passport_ref', 'appointment', 'membership', 'loyalty', 'provider_identification', 'facility_access', 'event_service', 'queue_ticket'] as const;
export type WalletTemplateId = (typeof WALLET_TEMPLATE_IDS)[number];
export const WALLET_PROVIDER_IDS = ['apple', 'google', 'huawei', 'fake'] as const;
export type WalletProviderId = (typeof WALLET_PROVIDER_IDS)[number];
export const WALLET_ERROR_CODES = ['UNSUPPORTED', 'NOT_CONFIGURED', 'RATE_LIMITED', 'PROVIDER_REJECTED', 'TRANSIENT', 'INVALID'] as const;
export type WalletErrorCode = (typeof WALLET_ERROR_CODES)[number];
export type WalletResult<T> = { ok: true; value: T } | { ok: false; code: WalletErrorCode; reason?: string };
/** Kinds that are never eligible for a pass (Passport rules): anything with money or clinical context. */
export const WALLET_NEVER_ELIGIBLE = ['receipt', 'payment_reference', 'document', 'insurance', 'money', 'clinical'] as const;

export const WALLET_PASS_TRANSITIONS: Readonly<Record<WalletPassState, readonly WalletPassState[]>> = {
  DRAFTED: ['AUTHORIZED', 'FAILED'],
  AUTHORIZED: ['SIGNED', 'EXPIRED', 'REVOKED', 'FAILED'],
  SIGNED: ['DISTRIBUTED', 'EXPIRED', 'REVOKED', 'FAILED'],
  DISTRIBUTED: ['INSTALL_REPORTED', 'EXPIRED', 'REVOKED', 'FAILED'],
  INSTALL_REPORTED: ['ACTIVE', 'EXPIRED', 'REVOKED', 'FAILED'],
  ACTIVE: ['UPDATED', 'EXPIRED', 'REVOKED', 'REPLACED', 'FAILED'],
  UPDATED: ['ACTIVE', 'EXPIRED', 'REVOKED', 'REPLACED', 'FAILED'],
  EXPIRED: [], REVOKED: [], REPLACED: [], FAILED: [],
};
export const canWalletTransition = (from: WalletPassState, to: WalletPassState): boolean => WALLET_PASS_TRANSITIONS[from]?.includes(to) ?? false;
export const isWalletTerminalState = (state: WalletPassState): boolean => WALLET_PASS_TRANSITIONS[state]?.length === 0;

/** Device class a distribution token is bound to. `web` has no wallet: the in-app code is the only path there. */
export const WALLET_DEVICE_CLASSES = ['ios', 'android', 'huawei', 'web'] as const;
export type WalletDeviceClass = (typeof WALLET_DEVICE_CLASSES)[number];
/** Closed actor role class carried on events (contracts `actorRole`). Never a name. */
export const WALLET_ACTOR_ROLES = ['PATIENT', 'STAFF', 'SYSTEM', 'OPS', 'ADMIN', 'PROVIDER'] as const;
export type WalletActorRole = (typeof WALLET_ACTOR_ROLES)[number];
/** Closed reason codes for revocation and failure (contracts `reasonCode` pattern `^[A-Z][A-Z0-9_]{2,63}$`). */
export const WALLET_REVOKE_REASONS = ['CONSENT_WITHDRAWN', 'IDENTITY_DISPUTE', 'REFUND', 'UNLINKED', 'STAFF_ACTION', 'ADMIN_ACTION', 'REPLACED', 'SECURITY'] as const;
export type WalletRevokeReason = (typeof WALLET_REVOKE_REASONS)[number];
