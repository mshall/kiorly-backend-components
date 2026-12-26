# Audit outbox (P12-19 PR A, W817)

Plan: `_docs/separation/AH_C2_P12_19_AUDITLOG_IMPLEMENTATION_PLAN_2026-12-27.md` and spike `AH_C2_P12_18_AUDITLOG_OUTBOX_SPIKE_2026-12-27.md` in `mshall/kiorly-clinic`.

Producer: `withAuditOutbox(prisma, { mode, ownerDb, sourceDb })`. Mode `off` (default) returns the same client. Mode `outbox` overrides `auditLog.create` and `createMany`: the row is built by `toAuditRow` (the caller's `id` and `createdAt` are kept), one `xdb.audit.recorded.v1` outbox row (dedupe key `audit:<id>`) is written through `$parent` (the caller's own transaction client), and the row-shaped result is returned. No `catch` anywhere: a failed insert rejects the caller.

Owner: `registerAuditOwner(crossDb, { ownerDb })`; the handler validates with `parseAuditEvent` and runs `auditLog.createMany({ data: [row], skipDuplicates: true })` inside `consumeOnce`.

Rollback: set mode `off` (the default) or revert; events already enqueued are still delivered and applied idempotently. No row is ever deleted by this module.
Not here: DI seam, drain watermark, CI guard, Marketplace wiring (PR B and later).

## PR B additions (W826)

- `PrismaModule.register({ extend })`: real `PrismaService` under `PRISMA_RAW`, public token maps to `extend(raw)`, hooks hidden on the public object (measured double `$connect` otherwise). See the CHANGELOG entry for the measured results.
- `auditPendingBefore` and `drainVerdict` (day seal), `scanAuditGuard` and `scanAuditGuardDir` (CI guard for consumers), `AuditOutboxProducerModule` and `AuditOutboxOwnerModule.forRoot`.
- Real-database proof: `npm run test:outbox-db -- audit-extends` (private database per run on `AUDIT_TEST_ADMIN_URL`, else `OUTBOX_TEST_ADMIN_URL`, else the local cluster on 5433).
- Still not decided here: the `DEAD` rule, retention, deletion, demo-reset (class F or G).

## PR C placement and the consumer check (W830, measured 27 Dec 2026)

Plan section 12 assigns PR C to "marketplace" (M1 to M3, two `$transaction` rewrites, CI guard, T15). Read against the code, the premise does not hold yet:

| Fact | Evidence |
|---|---|
| The two batch-transaction sites (`subscriptions/dunning.service.ts:365`, `integrations/integration-failure-governance.service.ts:32`) and the Clinic-shaped `AuditLog` (`tenantId`, `actorId`, `clinicId`, `patientId`, `patientMrn`) live in the **Clinic** repo `apps/api` | `scanAuditGuardDir` over Clinic `origin/main` `apps/api/src`: exactly those two G1 hits, plus one G2 hit that is a string fixture inside `org-backup-safe.security.node.test.ts` (consumers pass `ignore` for test files) |
| The standalone Marketplace repo has none of those files and an actor-shaped `AuditLog` (`actor`, `action`, `resource`, `resourceId`, `metadata`, `createdAt`) | `checkAuditSchemaParity` would report `actor` as extra and `tenantId`, `actorId`, `clinicId`, `patientId`, `patientMrn` as missing |
| The Clinic has its own `PrismaModule` and `PrismaService` and no dependency on `@kiorly/platform`; the Marketplace pins the package by commit in `libs.lock.json` | so `PrismaModule.register` (B8) has no consumer in either repo yet |

So a consumer PR needs a decision first (which repo hosts the audit callers after the split, and how the Clinic consumes the package). Until then `checkAuditSchemaParity` is the part of PR C that is independent of that choice: the Clinic `AuditLog` model parses to exactly the 11 contract columns.

## Null metadata: accepted semantic (W856, review item D2)

The producer maps all three Prisma null sentinels (`Prisma.DbNull`, `Prisma.JsonNull`, `Prisma.AnyNull`) and a plain `null` to one wire value, `metadata: null`. The owner applies a wire `null` as SQL NULL (`Prisma.DbNull` on the actor profile; see the tenant note below). So a source row written with `Prisma.JsonNull` (the JSON value `null`) arrives at the owner as SQL NULL: the two are not distinguished across the outbox.

Accepted, because:
- The audit metadata contract is "an object or absent". Nothing in the Clinic or Marketplace code writes `JsonNull` as audit metadata, and no reader branches on JSON null versus SQL NULL.
- The wire contract (`audit-event.contract`) is one nullable field. Keeping one meaning for null keeps replay and the owner row deterministic.

What a distinction would need: a wire change (for example a second field or a tagged value that says "JSON null") and therefore a major contract version with a migration note, plus a matching owner mapping to `Prisma.JsonNull`. Not planned; do it only if a consumer proves it reads the difference.

### Tenant profile: open item (D1)

Measured 26 Dec 2026 with the real generated Clinic client (Prisma 7.10.1, schema from `origin/main`, throwaway `postgres:16-alpine`, `AuditLog.metadata Json?`): `createMany` with `metadata: null` stores the JSON value `null` (0 of 5 rows have `metadata IS NULL`), while `metadata: Prisma.DbNull` stores SQL NULL (5 of 5). `Prisma.JsonNull` stores JSON null (0 of 5); an absent key stores SQL NULL (5 of 5). A `Prisma.DbNull` taken from a different generated client is accepted by the Clinic client and stored as SQL NULL. The owner apply maps null to `Prisma.DbNull` for the actor profile only, so on a Clinic owner a wire null would be stored as JSON null, not equal to what a producer using `DbNull` wrote. The committed tenant spec uses a hand-written pg adapter and cannot detect this. The fix is to drop the actor-only guard in `applyAuditEvent`; it needs a real-client spec, which this repo cannot build for the tenant shape (its generated client is actor-shaped).
