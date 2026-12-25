# Accounting Period Engine, Pay adapter (U9)

Entry `@kiorly/platform/accounting-period` (namespace `accountingPeriodPay`). Design: Clinic `_docs/architecture-hardening/ACCOUNTING_PERIOD_ENGINE_DESIGN.md` (decision D-FIN-PERIOD-CLOSE-1). Rules come from `@kiorly/engines` 1.1.0 (`accountingPeriod`, pure, no I/O); this module adds the Pay ledger facts, storage, lock, audit chain and guard.

Internal management reports only. Statutory use stays inactive until validated; country values stay empty (`emptyCountryPolicy`, `emptyAccountingPolicy`); ADR-011 stands (no tax authority). Nothing here files, submits or certifies anything.

## What it does

| Part | File | Notes |
| --- | --- | --- |
| Lifecycle | `service.ts` | seven states, maker-checker, `expectedVersion`, idempotent replay, a refusal row for every refusal, cascade of soft-closed children |
| Facts | `facts.ts` | readiness facts computed from stored Pay data; a source that is not `complete` reports nothing, so the check stays NOT_EVALUATED and cannot finalise |
| Figures | `figures.ts` | frozen at soft close and approval, SHA-256 fingerprint, drift detection |
| Reopen | `service.ts` | request, approval with fresh MFA, scoped window, forced review, RECLOSED |
| Audit | `chain.ts` | engines `audit-chain`; append-only tables, verified on read |
| Guard | `guard.ts` | OFF, SHADOW (default), ENFORCE |
| Consolidation | `consolidation.ts` | read model only, per currency, A-16 fingerprint |
| Stores | `memory-store.ts`, `pg-store.ts`, `pg-ledger-reader.ts` | the SQL reader is read-only and provider scoped |

## Host integration

1. Resolve the mode with contracts `resolveAccountingGuardMode` (ENFORCE only with engine flag, enforce flag and an explicit tenant ENFORCE) and pass it as `resolveMode`. This package does not bump the contracts pin; the host passes the function.
2. In a Pay writer, call `guard.check({ ref, occurredAtMs, intent, actor, site, timeZone, join: tx })` inside the writer's own transaction, so the per-ledger advisory lock is held until commit and a close cannot interleave with the write (A-5).
3. If `allow` is false, roll back and call `guard.recordRefusal(check, result)` AFTER the rollback (the refusal row must outlive the failed write).
4. Map the principal with `toPeriodActor`; an unknown role is refused, never defaulted.
5. Apply `docs/accounting-period/pay-period-tables.proposal.sql` through the Pay schema owner. It is a proposal; this package changes no Pay schema.

## Limits (stated, not hidden)

- Periods are stored as the engine produced them; there is no fiscal calendar or policy table in the proposal. `policyFor` is injected.
- Reopen delta explanation by entry is not implemented: `amendmentsReconciled` means a fresh finalisable run was saved after the reopen approval.
- `SOLO_ATTESTED` single-person closes are not implemented.
- Event names are pinned locally to contracts 2.24.0 by a unit test.
- Not wired into any Pay writer yet; no tenant is set to ENFORCE.

## Tests

`npx jest --selectProjects unit --testPathPatterns src/accounting-period` and, with a reachable PostgreSQL, `PERIOD_TEST_ADMIN_URL=... npm run test:period-db` (private database per suite).
