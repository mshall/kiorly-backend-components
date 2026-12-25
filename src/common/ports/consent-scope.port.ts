/**
 * Marketplace-owned record-sharing consent read the Provider consumes instead of reading the marketplace's RecordShareConsent table (provider handle-reads wave 5; contract
 * `consent.revoked-scope.v1`, `@kiorly/contracts` 2.20.0, openapi/kiorly-consent-scope.v1.openapi.json). Shapes are declared structurally here so the platform package does not
 * depend on an unreleased contracts version; the marketplace implementation and the contract tests keep the two aligned. The consumer step (fail closed) is written once in the
 * contracts package: `readConsentRevokedFailClosed(consentScope.isRevoked, { subs, scope })`.
 */
export type ConsentRevokedScope = 'VISIT_SUMMARY' | 'PRESCRIPTIONS' | 'LAB_RESULTS' | 'SHARE_WITH_OTHER_CLINICS';
export interface ConsentRevokedScopeInput { subs: string[]; scope: ConsentRevokedScope }
export interface ConsentRevokedScopeAnswer { revoked: boolean; asOf: string }

/** One read; it answers ONE boolean (never a row, a count or a per-account breakdown). It guards a sharing action: the caller must treat any failure as revoked. */
export interface ConsentScopePort {
  isRevoked(input: ConsentRevokedScopeInput): Promise<ConsentRevokedScopeAnswer>;
}

declare module './service-handles' {
  interface ServiceHandles {
    /** Served by the marketplace (it owns the record-sharing consent); read by the provider before it relays a lab result. Fail closed: an unreachable marketplace is a typed 503 and the caller BLOCKS the sharing. */
    consentScope: ConsentScopePort;
  }
}
