# Extending @kiorly/platform

One package, one copy at runtime per service, one version. A service never forks or copies it: it extends it through the points below, or asks for a new one (last section).

## What is in the package
`src/<directory>/` holds the SHARED zone of the Kiorly API: common kernel (errors, money, ports, hosts), Prisma service and zone reads, auth, control plane (flags), outbox, markets, service ports, Pay and commissions, messaging, identity and the rest listed in `groups.json`. Entry points (`exports` in `package.json`):

| Import | Contents |
|---|---|
| `@kiorly/platform/core` `/pay` `/comms` `/identity` | the public barrels (`<dir>/<dir>-public.ts`) of the directories of that group, each as a namespace (`import { pay } from '@kiorly/platform/pay'`) |
| `@kiorly/platform/messaging` | AH-D1 slice 1 (additive, semver-minor): the public barrel of `messaging` only. A messaging-only consumer imports this and does not load Pay, commissions, ops, auth or the other heavy modules (runtime closure: `messaging`, `common`, `prisma`, `providers`; checked by `tools/messaging-entry-closure.test.mjs` and, on the packed tarball, `tools/boot-proof.mjs`). `/comms` still exports the same `messaging` namespace, so existing imports keep working; nothing is removed. Rollback: delete the `./messaging` export and `src/entry/messaging.ts` (no consumer uses them yet) |
| `@kiorly/platform/comms-core` | AH-D1 stage 1 (additive, semver-minor): `comms` and `messaging` barrels only (no `engagement`). Runtime closure: `comms`, `messaging`, `channel-config`, `content-i18n`, `control-plane`, `outbox`, `providers`, `common`, `prisma`, plus 2 pure files of `auth` (the flag-ownership table); no Nest auth module, no Pay, ops or patient (checked by `tools/comms-entry-closure.test.mjs` and `tools/boot-proof.mjs`). Enabled by repointing `control-plane` from the `auth-public` barrel to the narrow `auth/flag-owner-public` facade (which now also exports `flagConsoleOf`, `ownsFlagProduct`; `auth-public` exports are unchanged). `/comms` still exports comms, messaging and engagement. Rollback: delete the `./comms-core` export and `src/entry/comms-core.ts` |
| `KiorlyClient.direct*` (in `kiorly-link`, W172, additive semver-minor) | a provider's OWN site calling the Clinic `/direct/v1` API: `directSlots`, `directCreateHold`, `directReleaseHold`, `directConfirmBooking`, `directGetBooking`, `directCancelBooking`, `directRescheduleBooking`. Own credential (`KIORLY_DIRECT_BASE_URL`, `KIORLY_DIRECT_CLIENT_KEY`, `KIORLY_DIRECT_CLIENT_SECRET`; unset = fails closed, never the Marketplace credential) and its own circuit per clinic (`direct:<clinicId>`). `DIRECT_ERROR_CODES` and `directErrorKind(e)` classify a failure as DEFINITIVE, RETRY_LATER (`CLINIC_PAUSED`, `CLINIC_SYSTEM_BUSY`) or RETRY_SAME_KEY (outcome unknown). `KiorlyTransientError` gains optional `code` and `retryAfterSeconds`; `PROMOTION_RESERVE_BUSY`, `CLINIC_PAUSED` and `CLINIC_SYSTEM_BUSY` 503s do not count toward a circuit. Rollback: remove the `direct*` methods and `direct-errors.ts` (no consumer yet) |
| `@kiorly/platform/flag-snapshot` | additive, semver-minor (0.2.0, V20.2 s11 follow-up): the shared signed flag snapshot consumer (last-known-good cache, anti-rollback, sticky OFF, bounded staleness, breaker). Extension points: storage port (file, db callbacks, memory), runtime (clock, fetch, crypto), config, classifiers, `onChange` / `onStaleAlert`. Leaf module (`node:*` and `@kiorly/contracts` only). Behaviour matrix, unreproduced list and use: `docs/FLAG_SNAPSHOT_CONSUMER.md`. Rollback: delete the `./flag-snapshot` export, `src/entry/flag-snapshot.ts`, the group and `src/flag-snapshot/` (no consumer yet) |
| `@kiorly/platform/share-token` | additive, semver-minor (0.11.0, KUXF CAP-09, W380): the secure-sharing token model (mint, expire, revoke, audit), PHI-free preview, recipient verification for clinical scope. Extension points: `ShareStore` (atomic persistence), `ShareAuthorizer` (the caller's resource decision, no default allow), `RecipientVerifier`, `RateLimiter`, `AuditSink`, clock, random source, `isEnabled` (kill switch `kuxf.secure_sharing`). Leaf module (`node:crypto` only); fakes in `share-token.testkit.testutil` are not exported. See `docs/SHARE_TOKEN.md`. |
| `@kiorly/platform/wallet-issuance` | additive, semver-minor (0.26.0, KUXF-WALLET-SIGN-1, W494, WN-02): wallet pass issuance core (template registry, lifecycle on the contracts 2.23.0 table, opaque `kq2_` references, revocation list, single-use distribution tokens, idempotency, in-app code fallback). Extension points: `WalletStore` (ONE atomic commit: pass compare-and-set, token, revocation entry, outbox events, audit), `IssuerAdapter` (design section 5; WN-03 adds Apple, Google, Huawei), `WalletAuthorizer` (no default allow), `RateLimiter`, `AuditSink`, clock, random source, `isEnabled` (`kuxf.wallet`) and `isProviderEnabled` (`kuxf.wallet_apple|google|huawei`), `tenantDailyCap`, template registry. Leaf module (`node:crypto` only); FAKE adapter and in-memory store are exported for tests and TEST. See `docs/WALLET_ISSUANCE.md`. Rollback: delete the `./wallet-issuance` export, `src/entry/wallet-issuance.ts`, the group and `src/wallet-issuance/` (no consumer yet) |
| `@kiorly/platform/sync-contract` | additive, semver-minor (0.12.0, KUXF CAP-04, W386): the server half of the revision and idempotency contract that `@kiorly/sync` 0.1.0 follows: idempotency (tenant and principal scoped key, request fingerprint, replay, reused-key conflict, bounded TTL), base-revision compare-and-set returning the typed conflict envelope `kiorly.sync.conflict/1`, an atomic apply wrapper (`createSyncWriter`) and the HTTP mapping (`toHttpResponse`). Extension points: `SyncUnitOfWork` (the product's ONE transaction), `IdempotencyStore`, `SyncTransaction.lockResource`, the product's write callback, clock, `ttlMs`, `onOutcome`. Leaf module (`node:crypto` only; no database, no Nest); `MemorySyncUnitOfWork` is a single-process reference adapter for tests; fakes in `sync-contract.testkit.testutil` are not exported. See `docs/SYNC_CONTRACT.md`. Rollback: delete the `./sync-contract` export, `src/entry/sync-contract.ts`, the group and `src/sync-contract/` (no consumer yet) |
| `@kiorly/platform/<dir>/<file>` | deep import of one module. Allowed while services migrate (the same path a service used relatively before). Only `*-public` barrels and the group entry points are covered by semver; other files may change in a minor version |
| `@kiorly/platform/tools/*` | `gen-prisma-client.mjs`, `libs.mjs` (build helpers) |

The Prisma client is NOT in the package. The package imports `@kiorly/prisma-client`, a package every service generates from its own schema with `tools/gen-prisma-client.mjs`. That is how the provider service (a schema subset) and the marketplace (the full schema) use the same code (`tools/boot-proof.mjs` proves it on every CI run).

## Installing in a service (found while proving it with the provider service)
- Declare `@kiorly/platform`, `@kiorly/prisma-client` and the shared libraries (`@kiorly/contracts`, `engines`, `pay-contract`, `patient-identity`) in the ROOT `package.json` of the repository as `file:vendor/...` dependencies, not in a workspace package. The package resolves its peers by walking up from its own directory, so they must sit in the root `node_modules` next to it; that is also what keeps one copy of Nest and one Prisma client at runtime.
- The tarball built by `tools/pack-vendor.mjs` (and `libs.mjs`, which strips them again) carries no `devDependencies` or `scripts`; otherwise npm would install the package's own `file:` development dependencies relative to the consumer and break its links. The `@kiorly/*` peers are optional peers for the same reason.
- Generate the service's client with `node vendor/kiorly-platform/tools/gen-prisma-client.mjs --schema <schema.prisma> --out vendor/kiorly-prisma-client`, then `npm install` links it.
- Module augmentations (`declare module '@kiorly/platform/common/ports/service-handles'`) use the package path. `tools/rewrite-consumer.mjs` rewrites them, together with imports, `jest.mock` strings and the generated client path.

## Extension points
1. **Service handles (declaration merging).** `ServiceHandles` (`common/ports/service-handles`) is an open interface with one DI token per handle in `SVC`. A service adds its own handle by merging an interface in its module file and providing the token; shared code reads handles only through that interface.
2. **Ports.** `PortRegistry.register(port, op, handler)` answers a signed service port; `PortClients` and the owner clients call one. Which ports are served or remote is configuration (`SEPARATION_PORT_<NAME>_SERVE|REMOTE`, `KIORLY_PORT_TRANSPORT`), never code. A new port is added in `service-ports/port-definitions.ts` additively.
3. **Dynamic module options.** Modules that vary per service take options through `register(env)` style factories (for example `OwnerClientsModule.register(process.env)`); defaults reproduce the previous behaviour.
4. **DI token overrides.** Providers (messaging adapters, payment providers, token verifier, clocks) are bound to tokens; a service overrides a token in its own module. Mode guards stay in force (providers are mock until the founder gate).
5. **Events.** Outbox event types are registered by the producing service; consumers subscribe by type. The package never needs to know a service's event.
6. **Flags.** A service consumes the signed flag snapshot through `@kiorly/platform/flag-snapshot` (never its own copy). Flag definitions are catalogue data synced at boot; a service adds its own keys in its own catalogue file, following the flag policy (new flags enabled by default, security and readiness exempt).
7. **Schema.** Models a service needs beyond the kernel live in that service's schema. Raw-SQL objects follow the service's own migrations.

Rule of thumb: configuration over code, additive over breaking, a documented default that keeps every existing consumer unchanged.

## Tooling the package ships once (services call it, they do not copy it)
- `tools/libs.mjs --root <service>`: builds the service's pinned libraries, the package itself (from the checkout that runs the tool, which must be the commit in `libs.lock.json` -> `platform`) and a placeholder Prisma client into `<service>/vendor/`; `--prisma-client` then generates the service's own `@kiorly/prisma-client` from its schema (`libs.lock.json` -> `prismaClient.schema`); `--check` verifies vendor against the lock. A service keeps only a tiny `scripts/bootstrap.mjs` that fetches this repository at the pin and runs that tool.
- The tarball ships the compiled `dist/` plus the non-spec TypeScript sources under `src/`, so a service's drift guards can scan moved code without a second copy living in its repository.
- `@kiorly/platform/test-kit`: `createHarness(AppModule, options)` (one Nest app on a private Postgres database, local identity-provider key, per-test reset, `token()/as()/http()/get()`), `db-url`, `env-setup`, `global-setup`, `global-teardown`. A service writes a thin harness with its own fakes (`overrides`, `before`, `after`, `onReset`, `onClose`). Optional peers: `@nestjs/testing`, `supertest`.
- `@kiorly/platform/test-kit/pay-fixtures`: shared Pay vendor payload fixtures (JSON/CSV, shape-faithful samples with dummy ids and test secrets only) and the helpers `fixture()`, `fixtureText()`, `fakeVendor()`, `paymobTxn()`, `paymobCallback()`, `fawryCallback()`, `cardgwEvent()`, `cardgwSigned()`, dummy `*_ENV` objects. The fixture files are copied into `dist/` by `tools/build.mjs`.
- `@kiorly/platform/test-kit/fake-passport-mapr-reader`: `FakePassportMaprReader`, the in-memory Passport MAPR reader test double (`seed`, `clear`, `fetchApproval`).

- `tools/pack-slim.mjs` (`npm run pack:slim`): the flag snapshot SLIM PACK `@kiorly/flag-snapshot` (additive, 0.3.0; tool fixes 0.3.1). A consumer that is not a Nest service (Radiology, Dental, Pharmacy, Lab, Clinic) fetches this repository at its pin and runs `node <checkout>/tools/pack-slim.mjs --contracts <consumer>/node_modules/@kiorly/contracts --out <new or empty dir>` and copies the tarball into its `vendor/` (`--out` refuses a non-empty directory and never deletes; 0.3.1): no dev-setup, no marketplace schema, no Prisma client, no `nest build`; needs `typescript` and `@types/node` it already has. See `docs/FLAG_SNAPSHOT_CONSUMER.md` (Slim pack).

## Versioning and consumption
- Semver. Patch = fix, minor = additive (new export, new option with an unchanged default), major = anything a consumer must change. Every release notes a migration step; a major also goes to the agent mailbox.
- Removal inside the package API: deprecate in one minor (JSDoc `@deprecated` plus a changelog line naming the replacement), remove in the next major.
- Consumers pin a commit SHA and the version in their `libs.lock.json`; `libs.mjs` builds the package from that commit into a gitignored `vendor/` directory (no registry, no token, no tarball in a consumer repository). Moving to a new version is a one-line pin change plus the lockfile.
- `moved.json` lists every file that moved here from a service. `tools/consumer-guard.mjs` fails when a consumer still holds a moved path or a byte-identical file.

## Asking for more flexibility without a fork
Open a pull request here (or an issue if you cannot code it) titled `extension: <what you need>` with:
1. the use case in the service and what it does today (a copy or a workaround you want to remove);
2. the smallest hook that would serve it (option, token, handle, port, event) and its default;
3. a test that fails without the hook and passes with it, plus proof that the default leaves all current consumers unchanged.
It lands as a minor version. If the need is specific to one service, it stays in that service as a consumer of an existing point. Never copy a file here into a service; never patch the built `dist`.

## Known boundary defects (tracked, not hidden)
Follow-ups agreed with the coordinator: `ai-gateway` needs a port to the marketplace growth module before it can move; the `ServiceHandles` any index signature and the `@ts-nocheck` ops file are replaced by typed handle registration in the layering step; `tools/libs.mjs` is the one copy of the library builder (services call it from the vendored package, then delete their own copy).

- `stays.json`: `ai-gateway/` reaches the marketplace growth barrel and stays in the marketplace; 53 drift-guard specs read consumer files and stay with their repository.
- `patches.json`: one `any` index signature on `ServiceHandles` and one `@ts-nocheck` file (`ops` commercial management reads marketplace-declared handles) until those interfaces are owned here; 17 controller return types are annotated for declaration emit.
- Follow-up (layering, not needed for correctness): the group entry points are cyclic at directory level (identity to core 47 edges, pay to core 14, comms to core 14, core to comms 6, core to identity 5, core to pay 3, pay to identity 3, comms to identity 1, identity to pay 1). The upward edges come from `ops`, `ai-gateway`, `channel-config`, `webhooks` and `service-ports`; moving those into a top layer and breaking the four pay/identity edges allows separate packages later.

## Consumer-provided inputs (never in the package)

Three tables derive from the consuming service's own schema and module tree, so they live in the consumer and are read at runtime; a schema or module change never needs a package release:

| File (JSON) | Shape |
| --- | --- |
| `model-databases.json` | `{ "<PrismaModel>": "MARKETPLACE" or "PROVIDER" or "PLATFORM" or "ALL" }` |
| `module-zones.json` | `{ "<RootModuleClass>": { "dir": "...", "zone": "MARKETPLACE" or "PROVIDER" or "SHARED" or "UNCLASSIFIED" } }` |
| `service-dependencies.json` | `{ "marketplace": [{ "module", "reason" }], "provider": [...] }` |

Point the package at the directory with `KIORLY_CONSUMER_INPUTS_DIR` (default `<cwd>/boundaries/generated`) or `configureConsumerInputs(dir)`. Files load lazily on first use and a missing file fails loudly; there is no built-in fallback. The package unit tests use `test-fixtures/consumer-inputs`.

## Package guards

`tools/package-guards.mjs` (CI job `package-guards`) checks the package source for host literals outside `src/common/hosts.ts`, `@aws-sdk` imports outside `src/platform/adapters`, and key-shaped secrets. The retired brand word is covered by `tools/tree-gate.mjs` with no baseline.
