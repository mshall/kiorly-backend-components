# Audit outbox (P12-19 PR A, W817)

Plan: `_docs/separation/AH_C2_P12_19_AUDITLOG_IMPLEMENTATION_PLAN_2026-12-27.md` and spike `AH_C2_P12_18_AUDITLOG_OUTBOX_SPIKE_2026-12-27.md` in `mshall/kiorly-clinic`.

Producer: `withAuditOutbox(prisma, { mode, ownerDb, sourceDb })`. Mode `off` (default) returns the same client. Mode `outbox` overrides `auditLog.create` and `createMany`: the row is built by `toAuditRow` (the caller's `id` and `createdAt` are kept), one `xdb.audit.recorded.v1` outbox row (dedupe key `audit:<id>`) is written through `$parent` (the caller's own transaction client), and the row-shaped result is returned. No `catch` anywhere: a failed insert rejects the caller.

Owner: `registerAuditOwner(crossDb, { ownerDb })`; the handler validates with `parseAuditEvent` and runs `auditLog.createMany({ data: [row], skipDuplicates: true })` inside `consumeOnce`.

Rollback: set mode `off` (the default) or revert; events already enqueued are still delivered and applied idempotently. No row is ever deleted by this module.
Not here (PR A alone): the DI seam, drain watermark and CI guard came with PR B, the schema parity check with PR C; consumer wiring (Clinic, Marketplace) is NOT in this package and is not done.

## PR B additions (W826)

- `PrismaModule.configure({ extend })` (process-level, before the app is created; `register` is a deprecated alias returning the static module): real `PrismaService` under `PRISMA_RAW`, public token maps to `extend(raw)`, hooks hidden on the public object (measured double `$connect` otherwise). See the CHANGELOG entry for the measured results.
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

The producer maps all three Prisma null sentinels (`Prisma.DbNull`, `Prisma.JsonNull`, `Prisma.AnyNull`) and a plain `null` to one wire value, `metadata: null`. The owner applies a wire `null` as SQL NULL (`Prisma.DbNull`, on both the tenant and the actor profile; see D1 below). So a source row written with `Prisma.JsonNull` (the JSON value `null`) arrives at the owner as SQL NULL: the two are not distinguished across the outbox.

Accepted, because:
- The audit metadata contract is "an object or absent". Nothing in the Clinic or Marketplace code writes `JsonNull` as audit metadata, and no reader branches on JSON null versus SQL NULL.
- The wire contract (`audit-event.contract`) is one nullable field. Keeping one meaning for null keeps replay and the owner row deterministic.

What a distinction would need: a wire change (for example a second field or a tagged value that says "JSON null") and therefore a major contract version with a migration note, plus a matching owner mapping to `Prisma.JsonNull`. Not planned; do it only if a consumer proves it reads the difference.

### Tenant profile: RESOLVED (D1, W856)

Measured 26 Dec 2026 with the real generated Clinic client (Prisma 7.10.1, schema from `origin/main`, throwaway `postgres:16-alpine`, `AuditLog.metadata Json?`, `createMany`, 5 rows per input):

| Input | Rows with `metadata IS NULL` |
|---|---|
| `metadata: null` | 0 of 5 (stored as the JSON value `null`) |
| `Prisma.DbNull` | 5 of 5 |
| `Prisma.JsonNull` | 0 of 5 |
| key absent | 5 of 5 |

A `Prisma.DbNull` taken from a different generated client is accepted by the Clinic client and stored as SQL NULL.

Resolution: `applyAuditEvent` maps a wire `null` metadata to `Prisma.DbNull` for both profiles (the actor-only guard was dropped in `53d9cb0`). The tenant spec adapter in `audit-owner-apply.outbox-db.spec.ts` reproduces the measured behaviour, and its tenant metadata-null case was red before the fix and is green after. That adapter is still hand written, so the claim is FIXTURE_TESTED, not proven on the real Clinic model.

Condition C2 (open): the first Clinic consumer PR must add one test that runs `applyAuditEvent` with a wire `null` metadata through the real Clinic Prisma client and asserts `metadata IS NULL` in SQL. This repo cannot build that test (its generated client is actor-shaped).

- Status at the B4 gate 3 PR (coordinator host-repo ruling `20261227T1500Z-claude-coordinator-to-deepseek-ANSWER-b4-gate3-host-repo-ruling.md`, 27 Dec 2026): the proof is hosted here, not in the Clinic, as `src/audit-outbox/audit-clinic-schema-real-client.outbox-db.spec.ts`. It fetches `apps/api/prisma/schema.prisma` read-only at pinned Clinic commit `f7020a49cd8375fb1e14e3ff1b73991d85228976` (sha256 `7d25f5c403d86ee3746c2c143ca990e59f06cefe0b44f967090486b8b7590c07`; checked at run time, drift fails closed until re-baselined), generates a Prisma client from that schema with its declared `prisma-client-js` generator into the git-ignored `.dev/clinic-gate3/gen`, pushes the schema into the suite's private database (real tables and foreign keys), and runs `applyAuditEvent` against it: wire null metadata is SQL NULL (`metadata IS NULL` true, `jsonb_typeof` null), `tenantId`/`clinicId`/`createdAt` are preserved millisecond-exact, redelivery is a duplicate (inserted 0, count unchanged), a new event id with an existing audit id is an ON CONFLICT no-op, a non-null object round-trips, and both generated clients resolve ONE physical `@prisma/client-runtime-utils` (the same `Prisma.DbNull` object). The Clinic repo is not modified and gains no `@kiorly/platform` dependency.

## Review fixes at rebuild (P12-19 on 0.67.0, B1 to B4 of the Kimi review of 1babadd2)

- B1 `createMany`: every row is validated before any enqueue, and outside a caller transaction all enqueues share one transaction (0 events when row k fails or a duplicate id has no `skipDuplicates`). Real-Postgres test `audit-extends` "B1" (red on the old code, green now). Inside a caller's interactive transaction nothing changes (events commit and roll back with the caller).
- B1 batch `$transaction([ ... auditLog.create ... ])` stays UNSAFE and is a pre-wiring rule, not a fix: Prisma rejects the array but the override already committed an outbox row on the root client (orphan). Rewrite those sites to the interactive form first. A variable array `$transaction(ops)` is a blind spot of `scanAuditGuard`: forbidden by rule until the first consumer PR adds a test proving 0 orphan `OutboxEvent` rows for a rolled-back or rejected write.
- B2 `checkAuditSchemaParity`: an ADDED list or enum-typed field now fails closed (`extraInSchema`). Scope is column NAMES only: a changed scalar type or nullability is not detected (the contract has no types); a consumer needs its own real-client apply test.
- B3 `AuditOutboxOwnerModule.forRoot({ ownerDb, profile })` forwards the validated profile (`actor` for the Marketplace producer; default `tenant`) and imports `OutboxModule` itself. Unit spec `audit-outbox.module.unit.spec.ts`.
- Marketplace guard sites: besides the two Clinic sites above, `apps/api/src/feedback/feedback.service.ts:512` (`$transaction([reviewTypeConfig.upsert, auditLog.create])`) is a third G1 site; the guard's default options also flag `apps/api/test/growth-performance.int.spec.ts:119` (G2 raw insert in `test/`), so a consumer sets `ignore` for tests explicitly. Five Marketplace migration SQL files create runtime SQL functions that insert into `AuditLog` (G2 skips `migrations`): those bypass `$extends` entirely and are P12-26 scope.

### Pre-activation gates (B4, binding before any consumer sets mode `outbox`; nothing here is active, mode stays `off`)

1. Delivery topology. As composed today, a monolith `OutboxService.processBatch` (default claim scope `handled`) does not claim `xdb.audit.recorded.v1` rows (they stay `PENDING`), and `CrossDbEvents.processAll` on an instance with no subscription claims the row and fails it toward `DEAD` ("no subscriber for xdb.audit.recorded.v1"). Required: a real end-to-end delivery test (producer `withAuditOutbox` write, real relay, owner `InboxEvent` plus `AuditLog` row committed, both profiles, `SINGLE` and `SPLIT`, producer-side `CrossDbEvents` present without subscriptions) and either a claim filter by subscribed type/target or a guarantee that only designated relay processes run `processAll`. Until that test passes, `AuditDrain` on a producer and mode `outbox` stay disabled. Not run here (UNVERIFIED): physical multi-server SPLIT transport.
   - Owner: owner to be assigned by claude-coordinator (no claims-table row or Phase B task row names an owner for the delivery test or the claim filter at this head). Closing condition: the end-to-end test above is merged and green in CI, and the claim filter or relay-only guarantee is merged; the coordinator then lifts the block on `AuditDrain` and mode `outbox` in a recorded note.
   - Status at 0.68.0 (FIXTURE_TESTED, not merged until the PR is): the claim filter is `XDB_SUBSCRIPTION_ONLY_TYPES` plus `CrossDbEvents.unsubscribedOnlyTypes()` (the xdb pass skips an audit row unless this process subscribed), and the end-to-end test is `src/audit-outbox/audit-delivery-topology.outbox-db.spec.ts` (SINGLE and SPLIT, both profiles, claim mode off and lease). Residual, deliberately not claimed: `OUTBOX_CLAIM_SCOPE=all` still fails handler-less rows of every type; physical multi-server transport; kill/restart/replay (P12-20).
2. One `PrismaService` provider (resolved in the library at 0.79.0). `PrismaModule.configure({ extend })` applies the extension to the static `PrismaModule`, so every module that imports the static `PrismaModule` receives the same extended `PrismaService` and the same `ZoneReads`; `PrismaModule.register` is a deprecated alias that returns the static module. The first consumer PR calls `PrismaModule.configure({ extend })` before the Nest application is created (the contract is documented and proven by the consumer boot test; configure does not track standalone `new PrismaService()` clients, which are outside the Nest module graph), keeps importing the static `PrismaModule` (no import is removed, for example in `passport-v2-g1.module.ts`), and adds a boot test that a downstream consumer's injected `PrismaService` is the extended client.
   - Owner: owner to be assigned by claude-coordinator (the author of the first consumer PR; none is named yet). Closing condition: that PR is merged with the `configure` call placed before app creation and the boot test green in CI.
3. C2 (kept): the first Clinic consumer PR adds a real-Clinic-client test asserting `metadata IS NULL` for a null metadata audit row.
   - Owner: owner to be assigned by claude-coordinator (the author of the first Clinic consumer PR). Closing condition: that test is merged and green against the real generated Clinic client, with the SQL assertion `metadata IS NULL` on the stored row.
   - Status at the B4 gate 3 PR: hosted in this repo by the coordinator ruling above; `src/audit-outbox/audit-clinic-schema-real-client.outbox-db.spec.ts` is the gate evidence (real Postgres; on the shared PR review by Kimi plus one independent reviewer; the gate closes at merge on the exact head).
4. Version: this stack is `0.67.0` in `CHANGELOG.md` (gate 1 follow-up: `0.68.0`); the coordinator re-assigns at merge if the queue moved.
   - Owner: claude-coordinator (assigns versions at merge). Closing condition: the merged `CHANGELOG.md` heading and `package.json` version agree and the version is not already taken on `origin/main`.

## P12-30 owner audit chain (0.80.0): `AuditChainCheckpoint` moves to the owner — both chains, drain-gated, one transaction

Design: `_docs/separation/AH_C2_P12_30_AUDIT_CHAIN_CHECKPOINT_DESIGN_2026-12-27.md` (Clinic, merged). This is P12-30-A (backend-components library slice); P12-30-B owner app wiring, P12-30-C Marketplace cleanup/routing, P12-30-D backfill and P12-30-E evidence are separate PRs. No schema change: one `AuditChainCheckpoint` table, two chain labels (`orgId` = `kiorly` whole log, `comms` only `comms.*` rows), unique `(orgId, seq)`.

Files: `src/outbox/audit-chain/**` (module `outbox`, exported from the `audit-outbox` public facade and `outbox-public`; placed under `outbox` so the `comms-core` entry closure does not add a module). `AUDIT_ORG = 'kiorly'` and `COMMS_AUDIT_CHAIN = 'comms'` keep their names and values where they were.

Owner composition (owner app; NOT bound by this PR):

```ts
import { AuditChainOwnerModule, auditDrainProducer } from '@kiorly/platform/audit-outbox';
@Module({ imports: [AuditChainOwnerModule.forRoot({
  producers: (prisma) => [auditDrainProducer('marketplace', prisma)], // EVERY audit producer; [] = fail closed
  commsTimer: { onAlert: (a) => metrics.increment('audit_chain_seal', a) }, // hourly `comms` seal, actor system:comms, alerts on failure/hold
})] })
```

What the module provides (@Global, over the plain owner `PrismaService`): `AUDIT_CHAIN_OWNER` (the `AuditChainOwner`: seal / verify / latest) and `AUDIT_CHAIN_READER` (the narrow `latest({ chain })` read for the legal dashboard card). `AuditIntegrityService` and `CommsAdminService`/`CommsAuditChain` inject `AUDIT_CHAIN_OWNER` optionally. An unbound composition gets a local owner with an EMPTY producer registry: verify/latest read the local database, but `seal` returns `{ sealed: false, reason: 'DRAIN_UNAVAILABLE', ... }` and writes nothing. The old ungated two-insert seal (checkpoint, then a separate `auditLog.create`) no longer exists.

Seal algorithm (`AuditChainOwner.seal({ chain, actor, marginMs = 60_000, now })`):

1. Drain gate over EVERY registered producer: `auditDrainState` = same predicate as `auditPendingBefore` (`xdb.audit.recorded.v1`, `status <> 'SENT'`, DEAD included) without an end-of-day bound. Empty registry, throw, timeout (3000 ms default) or unusable answer -> `DRAIN_UNAVAILABLE` (no checkpoint). Well-formed pending state whose oldest is null/unreadable -> `PENDING_DRAIN` (no checkpoint).
2. `cutoff = min(now - marginMs, oldestPendingOrDead.createdAt - 1 ms)`. The `- 1 ms` is strict: the engine seals `at <= cutoff`, and a pending row may share a millisecond with the last candidate row.
3. One interactive owner transaction: `pg_advisory_xact_lock(hashtextextended('kiorly.audit_chain:' || chain, 0))` (one lock per chain; `kiorly` and `comms` seal concurrently and independently), the unchanged `@kiorly/engines` `sealAudit` over the transaction client with its clock pinned so `now() - marginMs` equals the cutoff.
4. Checkpoint insert = `createMany({ data: [checkpoint], skipDuplicates: true })` -> PostgreSQL `INSERT ... ON CONFLICT DO NOTHING`; rowcount 1 = CREATED, 0 = CONFLICT. No caught P2002 inside the transaction (a unique violation would abort it); the advisory lock makes a clash unexpected and the unique index stays the backstop.
5. If sealed, the SAME transaction inserts the seal audit row: `audit.seal` (kiorly, resourceId `String(seq)`) / `comms.audit_seal` (comms, resourceId `comms:<seq>`), resource `AuditChainCheckpoint`, metadata `{ rows, upTo }`, actor as passed, `createdAt` from the database now(). Any failure rolls both back.
6. Result = today's `AuditSealResultDto` shape (`sealed, seq, rows, upTo, chainHash` or `reason: NOTHING_TO_SEAL | CONFLICT`) plus `chain`; additive `PENDING_DRAIN` / `DRAIN_UNAVAILABLE` results write nothing. Failures throw; nothing is caught or swallowed; no row is ever deleted.

Verify (`verify({ chain, now?, marginMs? })`): unchanged `verifyAudit` fields plus `chain`, `pendingDrain: { pending, dead, oldest } | null`, `pendingDrainState: 'PENDING_DRAIN' | 'DRAIN_UNAVAILABLE' | null` (and `drainUnavailableProducers` with `DRAIN_UNAVAILABLE`). `pendingDrain` is null only when the drain is clean AND every row up to `now - marginMs` is sealed; a clean drain with an unsealed tail older than the margin is the marker `{ pending: 0, dead: 0, oldest: null }` + `PENDING_DRAIN`. `failures` stays the tampering answer; an unsealed tail is never a failure.

Owner read op (`latest({ chain })`): `{ orgId, seq, upToAt, rowCount } | null` scoped to the chain label; null only when the read succeeded and the chain has no checkpoint yet; a read error throws `AuditOwnerUnavailableError` (`code: 'AUDIT_OWNER_UNAVAILABLE'`). The legal dashboard `auditSeal` card (`InternalDashboardsService.legal()`) reads it through the injected `AUDIT_CHAIN_READER` (never `auditChainCheckpoint.findFirst`); unbound or failing reader -> `{ id: 'auditSeal', state: 'unavailable', figures: [] }` (`Section.state` union gained `'unavailable'`).

Producer path (`CommsService.tick`): the hourly `auditChain.seal('system:comms').catch(warn)` is REMOVED. The owner runs `AuditChainSealTimer` (hourly, chain `comms`, actor `system:comms`); a rejected tick increments `failureCount` + `SEAL_FAILED` alert hook + error log, a held tick (`PENDING_DRAIN` / `DRAIN_UNAVAILABLE` / `CONFLICT`) increments `heldCount` + `SEAL_HELD` alert; `NOTHING_TO_SEAL` is quiet; the next tick retries.

Static guard: `scanAuditChainGuard(files, opts)` / `scanAuditChainGuardDir(root, opts)` exported from `@kiorly/platform/audit-outbox` — C1 checkpoint delegate writes (`auditChainCheckpoint.create|createMany|upsert|update|updateMany|delete|deleteMany`), C2 raw `INSERT INTO|UPDATE|DELETE FROM "AuditChainCheckpoint"` outside migrations/seeds/test files, C3 seal calls (`<...audit|integrity|chain...>.seal(`, `this.<...>.seal(` in a file mentioning `AuditIntegrityService`/`CommsAuditChain`, direct `sealAudit(`). `opts.owner` exempts owner path fragments from C1/C3 only. Limits: computed member access, aliased receivers, split SQL strings and a non-`this` receiver named neither class are not detected.

Tests: 42 unit tests (`audit-chain-drain`, `audit-chain-guard`, `audit-chain-timer`, `audit-chain.owner-writers` *.unit.spec.ts) + 19 real-PostgreSQL tests (`audit-chain-owner.outbox-db.spec.ts`: A4 atomic pair/fault injection/concurrency, A5 drain gate/margin, A6 chain parity oracle both chains, A8 F-1 latest fixture + typed unavailable, A10 no dropped seal). Run: `npx jest --selectProjects unit --runInBand "src/outbox/audit-chain/"` and `npm run test:outbox-db -- audit-chain-owner`.

Not in this PR: binding the owner application (P12-30-B: remote producer drain port, owner admin slice, timer activation); Marketplace producer cleanup, exact owner routes and remote dashboard reader (P12-30-C); checkpoint backfill (P12-30-D); 3-run replay evidence A1-A3 (P12-30-E). None of the AH-C2 criteria is claimed MET.

## P12-30-B (0.81.0): owner-only chain admin slice and producer drain port (BC library slice; owner-app binding BLOCKED on the owner composition root)

Design: `_docs/separation/AH_C2_P12_30_AUDIT_CHAIN_CHECKPOINT_DESIGN_2026-12-27.md` section 7 row P12-30-B. On top of P12-30-A (0.80.0). Nothing enabled: default OFF, no deploy, no flag value, no gate, no schema/migration, no owner app or Marketplace pin change.

**Owner-only admin slice — `AuditChainAdminModule`** (exported from `@kiorly/platform/audit-outbox`; NOT re-exported from `outbox-public.ts` so the `comms-core` closure does not grow `ops`/`service-ports`):

```ts
import { AuditChainAdminModule } from '@kiorly/platform/audit-outbox';
// owner composition only (future): imports: [AuditChainOwnerModule.forRoot({ producers, commsTimer }), AuditChainAdminModule]
```

| Route | Controller (in the slice) | Came from | Roles / gate (unchanged) | OperationId (kept) |
|---|---|---|---|---|
| `GET /api/v1/admin/audit-integrity/verify` | `AuditIntegrityController` | OpsModule controller list | `ops_admin`, `super_admin` | `AuditIntegrityController_verify` |
| `POST /api/v1/admin/audit-integrity/seal` | `AuditIntegrityController` | OpsModule controller list | `super_admin` | `AuditIntegrityController_seal` |
| `GET /api/v1/admin/comms/audit/verify` | `CommsAuditAdminController` | `CommsAdminController` (method removed) | `ops_admin`, `super_admin` | `CommsAdminController_verifyAudit` |
| `POST /api/v1/admin/comms/audit/seal` | `CommsAuditAdminController` | `CommsAdminController` (method removed) | `super_admin` | `CommsAdminController_sealAudit` |
| `POST /api/v1/admin/internal/legal/seal-verify` | `LegalSealVerifyAdminController` | `InternalDashboardsController` (method removed) | `SUPER_ADMIN_ROLES` + `@StepUp()` | `InternalDashboardsController_sealVerify` |

The module imports `OpsModule` + `CommsModule`, declares only the three controllers and provides nothing of its own: the existing services do the work (`AuditIntegrityService`, `InternalDashboardsService` — now exported by OpsModule for the slice, `CommsAdminService.auditChain`). Audit-integrity DTOs and the generic `OBJ` responses for comms/legal are unchanged. `OpsModule`, `CommsAdminController` and `InternalDashboardsController` keep their other routes. Only the owner composition imports the slice; the Marketplace business role must not mount it (P12-30-C).

**Producer drain port `audit-drain`** (signed service-ports, `callee: 'MARKETPLACE'`, one read-only op `state`, `timeoutMs: 2500`, default OFF):

- Flags: owner caller `SEPARATION_PORT_AUDIT_DRAIN_REMOTE=true`; serving producer `SEPARATION_PORT_AUDIT_DRAIN_SERVE=true` (the existing `SEPARATION_PORT_SECRET`, signature, nonce and `SEPARATION_PORT_ALLOWED_CALLERS` apply). Unset/false = in-process adapter; `PortServerController` answers 404 `PORT_NOT_SERVED` when not served.
- Producer side: import `AuditDrainPortModule` in the producer app root (it imports `ServicePortsModule` so `AuditDrainPortHandlers` registers `audit-drain.state` on the app's one `PortRegistry`; it injects the global `PrismaService`). The handler runs the real unbounded `auditDrainState(prisma)` (same predicate as `auditPendingBefore`: `type = xdb.audit.recorded.v1 AND status <> 'SENT'`, DEAD included, no end-of-day bound; independent of `withAuditOutbox`) and answers exactly `{ pending, dead, oldest }`. Input is the empty plain object only (anything else: typed 400 `INVALID_INPUT`). Query failure/empty/unusable count: typed 503 `AUDIT_DRAIN_UNAVAILABLE`, never a fake zero. Serving without a `PortRegistry` throws at init.
- Owner side: `remoteAuditDrainProducer(name, client)` wraps the signed client (`PortClients.get('audit-drain')`) as one named `AuditDrainProducer` for `AuditChainOwnerModule.forRoot({ producers })`:

```ts
const producers = (prisma: PrismaService) => [
  auditDrainProducer('owner-db', prisma),
  remoteAuditDrainProducer('marketplace', clients.get('audit-drain')),
];
// imports: [AuditChainOwnerModule.forRoot({ producers, commsTimer: { onAlert } }), AuditChainAdminModule]
```

`remoteAuditDrainProducer.state()` calls `client.state({})`, accepts only a plain object with exactly `{ pending, dead, oldest }` (non-negative integers, `dead <= pending`, `oldest` null or parseable date), normalises `oldest` to UTC ISO, and otherwise rejects (never coerces to zero); the `AuditDrainGate` reports `DRAIN_UNAVAILABLE` for that producer and the seal writes no checkpoint and no seal row.

**Not in this PR**: the owner-application binding above (`AuditChainOwnerModule.forRoot(...)` + `AuditChainAdminModule` mounting over the plain owner `PrismaService`) — BLOCKED, no owner app/composition root exists yet (consolidated REQUEST in the Clinic mailbox, `20261228T0245Z-deepseek-to-claude-coordinator-REQUEST-p12-30-b-owner-app-composition-root.md`); a remote `audit-chain.latest` reader for the Marketplace dashboard card (C ships `state: 'unavailable'`); Marketplace producer cleanup/exclusion/exact routes/pin bump (P12-30-C); backfill (P12-30-D); evidence (P12-30-E). Tests: `src/audit-outbox/audit-chain/audit-chain-admin.unit.spec.ts`, `src/audit-outbox/audit-chain/audit-drain-port.unit.spec.ts`; `audit-chain.owner-writers.unit.spec.ts` updated for the lifted controllers. None of the AH-C2 criteria is claimed MET.

## P12-30-F1 (0.86.0, Q-040): signed owner read port `audit-chain-reader.latest` for the legal dashboard `auditSeal` card

Design: `_docs/separation/AH_C2_P12_30_AUDIT_CHAIN_CHECKPOINT_DESIGN_2026-12-27.md` section 4.6; task row P12-30-F1 in the Clinic Phase B task list section 7. On top of P12-30-A (0.80.0) and P12-30-B (0.81.0). Nothing enabled: default OFF, no deploy, no flag value, no gate, no schema/migration, no owner app or Marketplace pin change. The BC library slice of Q-040; the owner-application mount and the Marketplace `AUDIT_CHAIN_READER` binding are separate PRs (the owner composition root does not exist at this head).

**Port `audit-chain-reader`** (`src/common/ports/port-definitions.ts`, `src/service-ports/port-contract.ts`): callee `SHARED` (the kernel owner that runs the audit chain), ONE read-only non-durable op `latest({ chain: 'kiorly' | 'comms' })`, `timeoutMs: 2500`. Flags default OFF, like every port:

- caller (Marketplace): `SEPARATION_PORT_AUDIT_CHAIN_READER_REMOTE=true` — selects `RemoteAuditChainReader` for the `AUDIT_CHAIN_READER` (`KIORLY_AUDIT_CHAIN_READER`) token; unset/false = no reader bound and the card stays `state:'unavailable'`;
- owner server: `SEPARATION_PORT_AUDIT_CHAIN_READER_SERVE=true` — `PortServerController` answers the op over signed HTTP (HMAC, nonce, caller allow-list, per-call timeout) only with this flag; otherwise 404 `PORT_NOT_SERVED`. The handler is registered on the owner's PortRegistry regardless, so the LOCAL in-process adapter works too.
- `auditChainReaderPortMode(env)` / `assertAuditChainReaderPortConfig(env)`: trimmed, case-insensitive `true`/`false` accepted (any other value is a start-up error); REMOTE fails closed at start-up when `SEPARATION_PEER_SHARED_URL` or a 32+ character `SEPARATION_PORT_SECRET` is missing (names only, never values).

**Owner-side handler and module** (`src/audit-outbox/audit-chain/audit-chain-read-port.ts`, exported from the audit-outbox entry via `audit-chain-admin-public.ts`; NOT in `outbox-public.ts` / `audit-chain-public.ts`, so the comms-core closure does not grow `service-ports`):

```ts
// OWNER composition only (plain owner PrismaService). Mount next to the chain owner + admin slice.
import { AuditChainOwnerModule, AuditChainAdminModule, AuditChainReadPortModule } from '@kiorly/platform/audit-outbox';
// imports: [AuditChainOwnerModule.forRoot({ producers, commsTimer }), AuditChainAdminModule, AuditChainReadPortModule]
// env (owner server): SEPARATION_PORT_AUDIT_CHAIN_READER_SERVE=true
```

`AuditChainReadPortHandlers` injects the optional `AUDIT_CHAIN_READER` token (provided by `AuditChainOwnerModule.forRoot(...)`) and the optional `PortRegistry`, and registers `audit-chain-reader.latest`. It delegates ONLY to `AUDIT_CHAIN_READER.latest({ chain })` — never a direct `AuditChainCheckpoint` read and never the owner-only `AuditChainOwner.seal/verify` — and returns exactly `null` or `{ orgId, seq, upToAt, rowCount }` with `upToAt` as a canonical UTC ISO string. Fail closed: a plain object with exactly `{ chain }` set to `kiorly` or `comms` is the only accepted input (else typed 400 `INVALID_INPUT`); an unbound reader, a reader error, or a widened/missing/other-chain answer is a typed 503 `AUDIT_CHAIN_UNAVAILABLE`. `null` is passed through only when the owner answered that the requested chain has no checkpoint. Serving without a PortRegistry fails loud at init. `AuditChainReadPortModule` imports `ServicePortsModule`, provides + exports only the handler, adds no controller, no route, no schema and no write.

**Caller-side `RemoteAuditChainReader`** (implements the existing `AuditChainReader` contract, `latest({ chain }) -> AuditChainLatest | null`): holds no Prisma handle and never reads `AuditChainCheckpoint` locally. Each `latest` is ONE signed read on `audit-chain-reader.latest` (`HttpPortTransport`: HMAC, nonce, per-op timeout, circuit breaker; `client`/`transport` injection for an in-process or test composition). It validates the input before any wire call; a transport failure/timeout, a malformed/widened answer or an answer for another chain is the existing typed `AuditOwnerUnavailableError` (`code: 'AUDIT_OWNER_UNAVAILABLE'`) — the error `InternalDashboardsService.legal()` renders as `{ id: 'auditSeal', state: 'unavailable', figures: [] }` — never `null`/`0`/`[]` as "never sealed". A reachable owner with no checkpoint answers `null` (the card shows `lastSealSeq: null`), never unavailable. Chain-scoped: `latest({ chain: 'kiorly' })` never returns the `comms` checkpoint (finding F-1: the kiorly-4/comms-9 fixture returns only `kiorly` seq 4 and its `upToAt`).

**Marketplace binding (separate PR, not this one)** — bind the token only when the remote flag is on; the dashboard `auditSeal` card then leaves `unavailable`:

```ts
import { AUDIT_CHAIN_READER, RemoteAuditChainReader, assertAuditChainReaderPortConfig } from '@kiorly/platform/audit-outbox';
const env = process.env;
if (assertAuditChainReaderPortConfig(env) === 'REMOTE') {
  // providers: [{ provide: AUDIT_CHAIN_READER, useValue: new RemoteAuditChainReader({ env }) }]
}
// env (Marketplace caller): SEPARATION_PORT_AUDIT_CHAIN_READER_REMOTE=true, SEPARATION_PEER_SHARED_URL, SEPARATION_PORT_SECRET (32+)
```

**Not in this PR**: the owner-application binding (`AuditChainOwnerModule.forRoot(...)` + `AuditChainAdminModule` + `AuditChainReadPortModule` mounted on a plain owner PrismaService) — BLOCKED on the same missing owner composition root as P12-30-B (O-2 `main-owner` / `bootstrapOwnerService` is a separate, unmerged lane); the Marketplace `AUDIT_CHAIN_READER` binding, pin bump and consumer integration test; backfill (P12-30-D); evidence (P12-30-E); deploy. Tests: `src/audit-outbox/audit-chain/audit-chain-read-port.unit.spec.ts` (19 tests, red first: module missing, then green). No AH-C2 criterion is claimed MET.

## Q-715 slice 3 — audit age alert and operator recovery read (unreleased, slot pending)

Plan: Q-715 row (AH-C2-P12-19-AUDIT-DEAD / OUTBOX-PURGE, founder batch 30 Dec; coordinator ruling `20261230T0127Z`: slice 2 = never-DEAD/quarantine/seal/replay/visibility, slice 3 = age alert and operator recovery read; Q-715 is not done until slice 3 is merged and verified). Builds on slice 1 (`audit-durability-policy.ts`, 0.103.0) and slice 2 (`outbox-audit-delivery.ts`, 0.105.0).

**Policy shared through the outbox kernel leaf — `src/outbox/outbox-audit-recovery.ts`** (new leaf, `own.json`, exported from `outbox-public.ts` and `audit-outbox-public.ts`). `ageAlertForAudit`, `auditRecoveryPlan`, `replayAuditRow` and `AUDIT_DURABILITY_DEFAULTS` move here byte for byte; `audit-outbox/audit-durability-policy.ts` re-exports the same functions/defaults (public API unchanged). Reason: `src/ops` imports the outbox kernel (`outbox-public.ts`) and must never import `audit-outbox` (which imports `ops` for the owner-only chain admin slice — a runtime cycle). Adds the read models `auditAgeAlertRead` (fail-closed snapshot → age alert), `auditRecoveryRead` (rows → plan + summary) and `parseAuditRecoveryTake` (strict 1..200).

| Route | Controller / module | Auth | OperationId |
|---|---|---|---|
| `GET /api/v1/admin/audit-integrity/age-alert` | `AuditIntegrityController` — owner-only `AuditChainAdminModule` | `ops_admin`, `super_admin` (same as `verify`) | `AuditIntegrityController_ageAlert` |
| `GET /api/v1/admin/outbox/audit-age-alert` | `AuditRecoveryController` — `OpsModule` | `@OpsOnly()` (`OPS_ROLES`) | `AuditRecoveryController_ageAlert` |
| `GET /api/v1/admin/outbox/audit-recovery?take=1..200` | `AuditRecoveryController` — `OpsModule` | `@OpsOnly()` (`OPS_ROLES`) | `AuditRecoveryController_recovery` |

- **Whole-chain age alert (owner-only slice):** `AuditChainOwner.drainSnapshot()` (additive optional method on `AuditChainOwnerLike`; owner outbox + every registered producer, exactly the state the seal gate sees) evaluated with `ageAlertForAudit`. Reply: `{ scope:'owner-chain', chain, level:'OK'|'WARN'|'CRITICAL', oldestAgeMs, reasons, thresholds, drain, unavailableProducers, checkedAt }`. Fail closed: a missing, throwing, unavailable or unusable snapshot is `CRITICAL` `DRAIN_UNAVAILABLE` with `drain:null`; never OK.
- **Local-outbox age alert:** `ageAlertForAudit` over the real local unbounded `auditDrainState` (all non-SENT `xdb.audit.recorded.v1` rows; DEAD+QUARANTINED counted in `dead`). A count failure or unusable state is `CRITICAL` `AGE_STATE_UNAVAILABLE` with `state:null`; never a guessed count.
- **Operator recovery read:** ONLY local audit rows with `status IN ('DEAD','QUARANTINED')`, oldest first, bounded by `take` (1..200, default 100), each mapped through `auditRecoveryPlan` → `{ id, status, attempts, quarantined, createdAt, nextAttemptAt, plan:{ allowed, requiresOperator, reasons } }`, plus `summary { total, operatorRequired, replayable, reviewOnly }` and the local age alert. The recovery action is the existing `POST /api/v1/admin/outbox/:id/replay` (unchanged; resets DEAD and QUARANTINED). Read-only: no write, delete or purge. A rows query failure is a typed 503 `AUDIT_RECOVERY_UNAVAILABLE` (never an empty/partial list); an invalid `take` is a 400 `AUDIT_RECOVERY_TAKE_INVALID`; an unusable row fails the read closed with fixed messages (no value echoed).
- **Scope (honest):** the recovery list is the LOCAL outbox of the process that mounts `OpsModule`. In split mode the other producer's rows stay in that producer's own admin; the whole-chain age alert still includes every registered producer through the drain gate. The owner-application binding of `AuditChainAdminModule` is unchanged (BLOCKED on the owner composition root); Marketplace pin + ops-UI visibility is a separate pin PR.
- **Follow-ups carried in:** `executive-intelligence.ts` / `executive-dashboard.service.ts` formula and note text count `status ∈ {DEAD,QUARANTINED}` (no longer DEAD-only); the `src/audit-outbox` outbox-db harness pools get a `pg` `'error'` listener for a terminated idle connection (57P01, coordinator ORDER `20261230T0311Z`; real query errors still reject); split-mode ops `replay` on an audit row with no local handler still records one FAILED attempt and waits for the relay (unchanged, documented; no row is lost).
- **Not in this PR:** no schema, migration, flag, retention or purge change; nothing is deleted; version bump/CHANGELOG release heading waits for the coordinator slot.


## Q-811 — owner F2/F4 relationship audit rows (unreleased, slot pending)

`patient-identity.delegationDecision` (F2) and `patient-identity.relationshipReviewerProjection` (F4) now write **one append-only `AuditLog` row per
call** at the port boundary (`RelationshipOwnerPortWiring`; the pure ops in `relationship-owner-decision-ops.ts` emit the audit event and stay
unit-testable without a sink).

| Field | Value |
|---|---|
| `actor` | `svc:<verified port caller>` (the calling service; `svc:local` when no caller) |
| `action` | `identity.delegation_decision` (F2) / `identity.relationship_reviewer_read` (F4) |
| `resource` | `IdentityRelationship` (`resourceId` is not set; the relationship id is carried as a digest) |
| `metadata` | `{ actor, op: 'F2'\|'F4', outcome, reasonCode?, subjectDigest?, initiatorDigest?, relationshipDigest? }` |

- **Outcomes (enumerated only):** F2 `ALLOWED` / `DENIED` + `reasonCode` (from the closed F2 reason codes); F4 `FOUND` / `NOT_FOUND` / `UNAUTHORISED`;
  both `UNAVAILABLE` on a source failure. F4 `FOUND` also records `subjectDigest` of the relationship subject; `NOT_FOUND` and `UNAUTHORISED` do not.
- **Digests:** domain-separated sha256 (`sha256("<kind>\n<id>")` for `subject`, `initiator`, `relationship`); raw subject, principal, relationship or
  legal-field values and any free text never enter the audit row. The human initiator is the authenticated human identity in the closed input
  (`principalSub` for F2; reviewer `sub` for F4); the closed input has no separate initiator field, and the calling service is the verified port caller.
- **Fail closed:** an audit write failure returns 503 `RELATIONSHIP_OWNER_PORT_UNAVAILABLE` and no decision/projection; an F2/F4 source failure keeps the
  fixed 503 `RELATIONSHIP_OWNER_READ_UNAVAILABLE` and still writes an `UNAVAILABLE` audit row (best effort; it never masks the original failure).
- **Invalid input:** refused 400 `INVALID_INPUT` before any read or audit row (no usable subject and no decision was made).
- **P6 retention rule:** these rows are append-only owner `AuditLog` records. This code never updates or deletes them and sets no TTL. They are retained
  under the owner AuditLog retention policy; any purge requires an approved retention policy (`validateAuditRetentionPolicy`: approver, authority
  reference, approval instant, `retentionDays`, legal-hold check) and runs outside this operation. Until such a policy is approved and recorded, rows are
  retained (no automatic deletion). No retention period is invented here.
- **Not in this PR:** free-text legal-field redaction and purposes allow-list (Q-810), H2/P4 blast-radius predicate or acceptance (Q-808), CLINICAL
  writer-side binding (Q-809); no schema, migration, flag, secret, consumer wiring or deploy.
