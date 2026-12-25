// Public barrel of the wallet pass issuance core (KUXF-WALLET-SIGN-1, WN-02). Server half: template registry, lifecycle on the contracts 2.23.0 transition table, opaque revocable `kq2_` references,
// revocation list, single-use distribution tokens, idempotency, rate-limit and audit/outbox ports, issuer-adapter port and a FAKE in-memory adapter. No issuer, no key, no network, no real pass.
export * from './vocabulary';
export * from './types';
export { WALLET_POLICY, RATE_LIMITS } from './config';
export { REF_RE, ADMITTED_KQ2_RE, PASS_ID_RE, TOKEN_RE } from './ids';
export { DEFAULT_TEMPLATES, createTemplateRegistry } from './templates';
export type { FieldSpec, TemplateDef, TemplateRegistry, TemplateStatus } from './templates';
export { createWalletIssuanceService } from './service';
export type { RequestContext, WalletIssuanceConfig, WalletIssuanceService } from './service';
export { createFakeIssuerAdapter } from './fake-adapter';
export type { FakeAdapterOptions, FakeIssuerAdapter } from './fake-adapter';
export { createMemoryWalletStore } from './memory-store';
export type { MemoryWalletStore } from './memory-store';
export { adapterConformanceProblems } from './conformance';
