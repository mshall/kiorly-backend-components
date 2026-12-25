// Public barrel of the Pay and Marketplace adapter of the Accounting Period Engine (unit U9). Pure rules: `@kiorly/engines` `accountingPeriod`.
export * from './types';
export { PROVIDER_ROLE_MAP, toPeriodActor, type PeriodPrincipal } from './roles';
export { GENESIS, sealRow, verifyChain, type ChainVerdict } from './chain';
export { figuresOf, figuresFingerprint } from './figures';
export { buildFacts, PAY_NOT_APPLICABLE, type FactContext } from './facts';
export { consolidate, type ConsolidationResult, type ConsolidationSource } from './consolidation';
export { MemoryPayPeriodStore } from './memory-store';
export { PgPayPeriodStore, type SqlConnector, type SqlRunner, type SqlTx } from './pg-store';
export { PgPayLedgerReader } from './pg-ledger-reader';
export { PayPeriodGuard, type GuardCheck, type GuardResult, type PayPeriodGuardOptions } from './guard';
export { PayPeriodService, type PayPeriodServiceOptions, type ReadinessOutcome, type TransitionOutcome, type TransitionRequest } from './service';
