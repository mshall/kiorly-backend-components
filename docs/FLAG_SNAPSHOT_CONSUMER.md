# Flag snapshot consumer (`@kiorly/platform/flag-snapshot`)

ONE implementation of the signed flag snapshot consumer that Clinic, Radiology, Dental, Pharmacy, Lab and provider-services each kept a copy of (V20.2 s11 follow-up, AH-C4; shared-components rule). Added in `0.2.0` (additive, semver-minor). **No consumer is migrated by this release and no consumer pin changes**: adoption is one pull request per consumer (plan in the Clinic repo, `_docs/agent-knowledge/w201.md`).

```ts
import { flagSnapshot } from '@kiorly/platform/flag-snapshot';            // group entry (namespace, like the other entries)
import { FlagSnapshotConsumer, flagSnapshotConfigFromEnv, FileFlagSnapshotStore } from '@kiorly/platform/flag-snapshot/flag-snapshot-public'; // flat deep import
```

## Use

```ts
const config = flagSnapshotConfigFromEnv(process.env, { product: 'kiorly-radiology', requireCredentials: true, expiredOffHold: 'always' });
const flags = new FlagSnapshotConsumer({ store: new FileFlagSnapshotStore(flagSnapshotCacheFile(process.env, 'radiology-flags.json')), config });
await flags.init();                      // loadPersisted() + startPolling() when a control plane is configured
flags.blocks('radiology.reports_v2', { launchLocked: true });   // restriction-only read (own flag rows stay authoritative)
flags.evaluate('kiorly.marketplace', { orgId, market });         // full read through the shared contracts evaluator
flags.meta();  flags.metrics();                                   // PHI-free state and counts
```

## Extension points (the only places a product differs; nothing is forked)

| Point | What | Default |
|---|---|---|
| Storage port `FlagSnapshotStore` | `load` / `save` / optional `touch`. Adapters: `FileFlagSnapshotStore` (atomic, 0600), `createDbFlagSnapshotStore({ product, find, upsert, touch? })` (a product maps ITS OWN table with callbacks: the package never imports a product's Prisma client), `MemoryFlagSnapshotStore` | none: the product binds one |
| Runtime `FlagSnapshotRuntime` | `fetch`, `now` (clock), `newNonce`, `log`, `crypto` (`signRequest`, `verifySnapshot`) | global fetch, `Date.now`, `randomUUID`, console, `@kiorly/contracts` |
| Config `FlagSnapshotConsumerConfig` | `flagSnapshotConfig(partial)` or `flagSnapshotConfigFromEnv(env, { product, urlEnv, productKeyEnv, secretEnv, maxStaleDefaultMs, expiredOffHold, requireCredentials, devSecret, backoff, strictShape, market })` | `KIORLY_FLAGS_*` names, 24 h bound, 8 s timeout, breaker 3 / 5 min, strict shape, sticky OFF `always` |
| Classifiers | `isMfaGated`, `isLaunchLockedDefault`, `coldOrdinary`, `codeDefaults` | the contracts catalogue |
| Hooks | `onChange(prev, next, source)` (audit, reactions), `onStaleAlert(meta)` (on-call), `refresh('webhook')` (push) | none |

Environment variables read by `flagSnapshotConfigFromEnv` (names only): `KIORLY_CONTROL_PLANE_URL` then `KIORLY_FLAGS_URL`, `KIORLY_FLAGS_PRODUCT_KEY`, `KIORLY_FLAGS_SECRET`, `KIORLY_FLAGS_POLL_MS`, `KIORLY_FLAGS_STALE_ALERT_MS`, `KIORLY_FLAGS_MAX_STALE_MS`, `KIORLY_FLAGS_GATE_SATISFIED_MAX_STALE_MS`, `KIORLY_FLAGS_HARD_VALIDITY_MS`, `KIORLY_FLAGS_TIMEOUT_MS`, `KIORLY_FLAGS_ACCEPT_VERSION_RESET` (takes effect only when equal to the product name), `KIORLY_FLAGS_HOLD_EXPIRED_OFF` (`1` always, `0` never), `KIORLY_FLAGS_LOCAL_OFF`, `KIORLY_FLAGS_MARKET`, `KIORLY_FLAGS_CACHE_FILE` / `KIORLY_FLAGS_CACHE_PATH` (file store helper). The module is a leaf: it imports only `node:*`, `@kiorly/contracts` (optional peer, one file) and itself; no Nest, no Prisma (checked by test B50).

## Rules it enforces (all fail closed)
Signed snapshot only (a persisted copy and a response must verify; with no secret a persisted copy is ignored) · anti-rollback (lower version refused and counted, equal idempotent, reset only through the operator override) · sticky OFF (`expiredOffHold`: an OFF whose `expiresAt` passed is not lifted on this process's clock) · last-known-good persisted after every verified change, a 304 moves the age anchor · bounded staleness (default 24 h, `0` = unbounded): at EXPIRED launch-locked flags close, ordinary flags keep their value · cold start holds launch-locked flags OFF · opt-in extension for already-satisfied, non-MFA-gated launch-locked flags (only ever declines to close) · per-host circuit breaker (3 failures, probe every 5 min; or exponential 5 s to 5 min) · break-glass `localOff` (names only, narrows only) · logs and `meta()` carry state, versions, ages and counts only.

## Behaviour matrix (derived from the real copies, CODE-READ at the `origin/main` of 25 Dec 2026; "contract test" = `src/flag-snapshot/flag-snapshot.contract.unit.spec.ts`)

Legend: Y = same rule; the other cells say what differs. **Shared** is what this module does.

| # | Behaviour | Clinic | Radiology / Dental (identical files) | Pharmacy / Lab | provider-services | Shared (contract test) |
|---|---|---|---|---|---|---|
| 1 | Signature of a fetched snapshot verified, bad copy kept out | Y | Y | Y | Y | Y (B07) |
| 2 | Persisted copy verified on load | Y (no secret in production: ignored) | Y | Y, but with NO secret configured the copy is kept | Y (no secret: ignored) | Y, no secret = ignored (B12, B13); **D-PHA-1** |
| 3 | Anti-rollback, equal idempotent, reset override `=<product>` | Y | Y | Y | Y | Y (B28-B31) |
| 4 | Rollback protection survives a restart | Y (DB) | Y (file) | Y (DB) | Y (file) | Y (B30) |
| 5 | Sticky OFF past `expiresAt` | only while STALE/EXPIRED by default; `HOLD_EXPIRED_OFF` 1 always, 0 never | always | only while stale/expired, and only for expiries AFTER the last confirmation | always | `expiredOffHold` always / outage / never (B32, B33); **D-PHA-2** |
| 6 | Last-known-good storage | DB `KiorlyFlagSnapshot` | file | DB `FlagSnapshotCache` | file | store port (B42-B44) |
| 7 | Age anchor moves on 304 | Y (touch) | Y (rewrite) | Y (touch) | Y (rewrite) | Y: `touch` when the store has it, else `save` (B06) |
| 8 | Staleness bound | 24 h default, `KIORLY_FLAGS_MAX_STALE_MS`, 0 = off | 24 h default, same variable | NO default unless polling is on (then 24 h from `KIORLY_FLAGS_LKG_MAX_AGE_MS`, clamp 60 s to 30 d); explicit variable wins | 24 h default, same variable | 24 h default; `maxStaleDefaultMs: null` for "no bound unless set" (B18); **D-PHA-3** |
| 9 | State without a control plane URL but with a snapshot | FRESH | cache not installed | FRESH (no bound) | EXPIRES by age | FRESH (B19); **D-PSV-1** |
| 10 | Cold start | launch-locked OFF | launch-locked OFF | code defaults: ON, launch-locked OFF | everything closed except the ordinary catalogue class (ON) | closed + ordinary ON, or `codeDefaults` (B02, B04) |
| 11 | Expired: launch-locked closes, ordinary keep value | Y | Y | Y | Y | Y (B17) |
| 12 | Opt-in extension for satisfied, non-MFA launch-locked flags | Y (`GATE_SATISFIED_MAX_STALE_MS`) | no | Y | no | Y (B20, B21) |
| 13 | Breaker | 3 failures, probe 5 min | same | exponential 5 s to 5 min, no breaker | 3 failures, probe 5 min | `backoff: 'breaker'` or `'exponential'` (B24, B25) |
| 14 | Single-flight refresh | Y | Y | Y | Y | Y (B09) |
| 15 | Request timeout | 8 s | 8 s | 5 s (`KIORLY_FLAGS_FETCH_TIMEOUT_MS`, clamp 0.2 s to 60 s) | 8 s (`KIORLY_FLAGS_TIMEOUT_MS`) | `timeoutMs` (default 8 s) (B08) |
| 16 | Shape validation | lenient (key, values) | lenient | none beyond the signature | strict | strict default, `strictShape: false` (B48) |
| 17 | Break-glass `KIORLY_FLAGS_LOCAL_OFF` | Y | no | no | no | `localOff` (B36, B37) |
| 18 | Market OFF applied, org OFF not applied | via own evaluator | market yes, org no (scope note) | via evaluator | via evaluator | `blocks()` market only; `evaluate()` all (B33, B34) |
| 19 | Hard validity 72 h counted | no | no | no | Y | `hardValidityMs` (B22) |
| 20 | Change audit, stale alert | DB audit + `notifyOnCall` | no | no | no | hooks `onChange`, `onStaleAlert` (B38, B39); the audit stays in Clinic |
| 21 | PHI-free meta/logs, static error strings | partly (error messages) | partly | partly | Y | Y (B40) |
| 22 | State transitions logged once | Y | Y | Y (own enum) | Y | Y (B41) |
| 23 | Signature scheme | local HMAC (`marketplace-hmac`) | `@kiorly/contracts` | `@kiorly/contracts` (Lab also carries an unused local `signControlRequest`, dead code to delete on migration) | `@kiorly/contracts` | `@kiorly/contracts`; byte parity with the Clinic scheme proven by golden vectors (B49) |
| 24 | `blocks()` on an EXPIRED snapshot for a key the snapshot marks launch-locked but the consumer's own manifest does not | n/a (own evaluator) | manifest bit only: `blocks(key, { launchLocked })` followed the gate bit | n/a | n/a | closes: the snapshot's `launchLocked` is OR-ed with the caller's bit (B35b); **D-RAD-3** |
| 25 | Operator switches | `KIORLY_FLAGS_LOCAL_OFF`, `KIORLY_FLAGS_HOLD_EXPIRED_OFF`, `KIORLY_FLAGS_GATE_SATISFIED_MAX_STALE_MS` | none of the three; fixed 8 s timeout | own names (D-PHA-3) | `KIORLY_FLAGS_TIMEOUT_MS` | all of them are read by `flagSnapshotConfigFromEnv`; a consumer that never had one pins it (see "What a migrating consumer sees") |
| 26 | `meta()` shape | own | `state` plus its counters | `lkgState` vocabulary | own | the superset: every key of `SnapshotMeta` (see below); a product keeps its old key in glue |

### Behaviours NOT reproduced (deliberately; every one is listed here and handled in the product glue or a decision)

| Id | Copy | What | Why / what the product does |
|---|---|---|---|
| D-PHA-1 | Pharmacy, Lab | With no `KIORLY_PRODUCT_SECRET` a persisted snapshot is kept unverified | Unverifiable cache = trust nothing: shared ignores it (COLD). Deployments that never poll and never set the secret must set it or stay UNMANAGED. Behaviour change on migration, to be accepted by the owner |
| D-PHA-2 | Pharmacy, Lab | An OFF whose expiry was already past at the last confirmation is lifted | Shared holds it until a newer verified snapshot (stricter, same as Clinic/Provider). Online parity is unchanged because the origin sweeps expired OFFs |
| D-PHA-3 | Pharmacy, Lab | `KIORLY_FLAGS_LKG_MAX_AGE_MS` (60 s to 30 d clamp), `KIORLY_FLAGS_FETCH_TIMEOUT_MS`, `FLAGS_POLL_ENABLED`, `FLAGS_POLL_INTERVAL_MS`, `KIORLY_PRODUCT_KEY`, `KIORLY_PRODUCT_SECRET`, `KIORLY_FLAGS_URL` holding the FULL snapshot URL | Names and clamps are product glue: pass them through `flagSnapshotConfig` / `urlEnv` / `productKeyEnv` / `secretEnv` / `splitSnapshotUrl`; `FLAGS_POLL_ENABLED` decides in the product whether `startPolling()` is called |
| D-PHA-4 | Pharmacy, Lab | `lkgState` vocabulary (`none/static/live/stale/expired`), `registerLkgStatus` / `readLkgStatus` health registry, `restored`/`restoreRejected`/`persistFailed` counters under that shape | Shared vocabulary is `SnapshotCacheState`; the counters exist in `meta()`; the health-route mapping stays in the product |
| D-PHA-5 | Pharmacy, Lab | `setSnapshot()` push handler installs a body without verifying it | Shared `setSnapshotForTests` does not verify either and is for tests; a push handler must call `refresh('webhook')` (re-fetch and verify). Migration step, not a behaviour copied |
| D-PHA-6 | Pharmacy, Lab | `evaluate()` throws for safety-control keys and unknown keys; 403 scope mapping | Product glue over `evaluate()` |
| D-PHA-7 | Pharmacy, Lab | `common/outbound-breaker.ts`: a per-target-host call-site breaker (closed / open / half-open, `KIORLY_MP_BREAKER_*`) around non-essential marketplace calls | A different component from the snapshot poll breaker (which this module has: one control plane host per consumer). Not part of this release; the package already ships two call-site breakers (`messaging/circuit-breaker.ts`, `service-ports/circuit-breaker.ts`): a follow-up should move the Lab / Pharmacy breaker onto one of them, not into this module |
| D-CLI-1 | Clinic | `signedPost` (Kiorly-signed POST for the telemedicine lab order), the `flag.changed` webhook controller and its HMAC (`signFlagWebhook`, event-id dedupe) | Not snapshot consumption; stays in Clinic (the controller calls `refresh('webhook')`) |
| D-CLI-2 | Clinic | Audit rows (`kiorlyFlagAuditEvent`, per-tenant `FEATURE_FLAG_SNAPSHOT_CHANGED`), unregistered-key warning, `NODE_ENV=test` poll skip, dev-secret default | Done in the product through `onChange` and its own startup code (`devSecret` option exists, never in production) |
| D-CLI-3 | Clinic | Layer evaluation (DB layers, entitlements, `UNMANAGED_DEFAULT_ON`, `layerValues`) | Clinic keeps its own evaluator and consumes `effectiveSnapshot()` / `holdsFlagOff()` / `cacheState()` |
| D-RAD-1 | Radiology, Dental | `flagCacheConfig` throws for a half-configured control plane; `KIORLY_FLAGS_URL` ignored | `requireCredentials: true` and `urlEnv: ['KIORLY_CONTROL_PLANE_URL']` reproduce both |
| D-RAD-2 | Radiology, Dental | Process-wide singleton `installFlagCache` / `flagBlockedByControlPlane` | Product glue (one line over `blocks()`) |
| D-PSV-1 | provider-services | A persisted snapshot expires by age even with no control plane configured | Shared treats "nothing is expected to refresh it" as FRESH (Clinic / Pharmacy rule); a provider with a static snapshot would otherwise close forever after 24 h |
| D-PSV-2 | provider-services | Error text `snapshot rollback rejected` | Shared message names the two versions (numbers only): cosmetic |
| D-RAD-3 | Radiology, Dental | `blocks(key, { launchLocked })` followed only the product manifest's launch-locked bit | Shared `blocks()` ORs in the `launchLocked` bit carried by the snapshot, so after a control-plane outage longer than the staleness bound (default 24 h, snapshot EXPIRED) a key the snapshot locks but the consumer's manifest does not mark CLOSES instead of following its gate bit. Stricter, fails closed, COLD unchanged, never opens anything. Covered by the module contract test **B35b** here and by a test in each of Dental and Radiology |
| D-ALL-1 | all | Exact log wording of the RAD/DEN JSON logger and of Nest `Logger` | The `log` runtime port receives `(level, message)`; products format |

## Slim pack (`@kiorly/flag-snapshot`, 0.3.0; tool fixes in 0.3.1)
For consumers that are not Nest services. `node tools/pack-slim.mjs [--contracts <installed node_modules/@kiorly/contracts>] [--out <dir>] [--clean] [--no-smoke]` compiles `src/flag-snapshot/**` (byte for byte, spec excluded, the test kit included) with `tsc` alone and packs `kiorly-flag-snapshot-<version>.tgz` (about 33 kB). Same version number as `@kiorly/platform`; one source of truth, no second copy in a repository.
- Tree: `node:*` plus the peer `@kiorly/contracts`. No `@nestjs/*`, `@prisma/*`, `class-validator`, `pg`, `jose`, no `@kiorly/platform`. The pack fails when a compiled file requires anything else (`slimProblems`, negative fixtures in `tools/pack-slim.test.mjs`).
- Build needs only `typescript` and `@types/node` (resolved from the current directory, then this repository) and a built `@kiorly/contracts` (`--contracts`, or `vendor/kiorly-contracts`). No `tools/dev-setup.mjs`, no marketplace schema fetch, no Prisma client, no `nest build`.
- Smoke (always unless `--no-smoke`): the tarball is inspected, installed with `npm install` into a scratch project with contracts as a directory link (offline, no registry), the install must not pull Nest or Prisma, then the entry and `@kiorly/flag-snapshot/testkit` are loaded and a signed round trip, a refused rollback and a refused unsigned snapshot are checked.
- Import: `import { FlagSnapshotConsumer, flagSnapshotConfigFromEnv, FileFlagSnapshotStore } from '@kiorly/flag-snapshot'`; fixtures `from '@kiorly/flag-snapshot/testkit'`. Consumer wiring: see "Recommended consumption route" (committed tarball under `vendor/`, `file:` reference, lockfile integrity).
- Pin: the merged squash SHA of the slim-pack pull request or later (never `06ea519c`; `a2ea0d20` or later). A consumer already on the full platform (provider-services) keeps importing `@kiorly/platform/flag-snapshot`: same source, no second copy.

## What a migrating consumer sees (found by the first two adopters, Radiology and Dental, 26 Dec 2026)
- **Two switches the old copies did not have**, both read by `flagSnapshotConfigFromEnv`:
  - `KIORLY_FLAGS_LOCAL_OFF` (break-glass, comma-separated key names): can only CLOSE flags (`blocks()` true, `evaluate()` OFF, reason `local_off`), with or without a snapshot; it never opens or widens anything; malformed tokens are dropped.
  - `KIORLY_FLAGS_TIMEOUT_MS`: the request timeout (default 8000).
  A consumer that wants the old fixed behaviour overrides the parsed config (`localOff: new Set()`, `timeoutMs: 8000`) after `flagSnapshotConfigFromEnv`, exactly as Radiology and Dental pin `expiredOffHold: 'always'` and `gateSatisfiedMaxStaleMs: null` against `KIORLY_FLAGS_HOLD_EXPIRED_OFF` and `KIORLY_FLAGS_GATE_SATISFIED_MAX_STALE_MS`.
- **`meta()` is a superset.** Keys: `managed, product, version, generatedAt, fetchedAt, ageSeconds, stale, cacheState, launchLockedHeldOff, launchLockedHeldOffReads, maxStaleSeconds, gateSatisfiedMaxStaleSeconds, staleAfterSeconds, pollSeconds, breakerThreshold, breakerProbeSeconds, breakerOpen, refreshOk, refreshNotModified, refreshFailed, consecutiveFailures, servedStaleReads, lastError, rejectedSignature, rejectedRollback, restored, restoreRejected, persistFailed, coldDefaultReads, expiredHeldReads`. A product that exposed a key of its own (Radiology and Dental: `state`) keeps it in its glue; a test asserting an exact key set must be updated to this list.
- **D-RAD-3** (above): after an outage longer than the staleness bound, `blocks()` also closes a key the SNAPSHOT marks launch-locked even when the consumer's manifest does not.
- Smaller: `load()` is async, the `If-None-Match` header is sent with that exact casing, shared log wording, `acceptVersionReset` is `false` rather than absent, and a failed poll rewrites the cache file with the same bytes when the store has no `touch` (atomic, harmless).

## Recommended consumption route (committed tarball, as Dental and Radiology did)
Consumers that already vendor checked-in tarballs (`vendor/*.tgz`, `file:` dependencies, `npm ci`, lockfile integrity, no sibling repository fetched in CI) take the slim pack the same way:
1. In a checkout of this repository at the pin, build the tarball into a **new or empty** folder (never into the consumer's `vendor/`): `node tools/pack-slim.mjs --contracts <consumer>/node_modules/@kiorly/contracts --out <scratch dir>`.
2. Copy `kiorly-flag-snapshot-<version>.tgz` into the consumer's `vendor/`, add `"@kiorly/flag-snapshot": "file:../../vendor/kiorly-flag-snapshot-<version>.tgz"` (path relative to the package that depends on it) and run `npm install` once so the lockfile records the integrity hash. Nothing is published and CI needs no build step.
3. Keep the tarball, the lockfile entry and the pin note in one pull request. To upgrade, repeat with the new pin; old tarballs stay valid (the output is deterministic, see below).
A consumer that vendors the full platform (provider-services) imports `@kiorly/platform/flag-snapshot` instead and does not need the slim pack.

**Pin trap:** the pin is `a2ea0d20` or later (the slim pack merged as `2e19bcb3`, and `0.3.1` is the first with the tool fixes below); never `06ea519c`.

## Slim pack tool: behaviour and guarantees (0.3.1)
- **`--out` never deletes.** A missing or empty `--out` is used as is. A non-empty `--out` is refused with a clear message unless `--clean` is given; with `--clean` the tool still removes nothing: it copies exactly one file, `kiorly-flag-snapshot-<version>.tgz`, into the folder and only overwrites a file of that same name. (0.3.0 deleted everything in `--out`; a consumer lost five tarballs that way. Use `git checkout -- vendor` to recover.) Without `--out` the tool's own folder `dist-pack-slim/` is used.
- **`--contracts` must be an installed copy** (`<project>/node_modules/@kiorly/contracts`, whose runtime dependencies such as `ajv` resolve beside it). An unpacked tarball or a bare directory is refused before anything is compiled, with a message naming the missing dependencies.
- **TypeScript 5.9, 6 and 7 all work.** The compiler is found through `typescript/package.json` (exported by every version, including TypeScript 7 whose `exports` map hides `bin/tsc`) and its `bin`. The repository's own toolchain is unchanged (`typescript ~6.0.3`). The tarball is byte-identical under TypeScript 6.0.3 and 7.1.2 (MEASURED, same sha1, `diff -r` of the unpacked trees empty), so the compiler used by the consumer does not matter.

## Rollback
Delete the `./flag-snapshot` export, `src/entry/flag-snapshot.ts`, the `flag-snapshot` group and `src/flag-snapshot/`. No consumer uses it yet.

## Mode `and` (0.30.0, AH-C2 F3, W540): the snapshot restricts the local decision

A product that moved to its own database (the Provider) no longer has the operator's `FlagValue` OFF rows, so `FlagsService` alone would answer ON for a flag the operator switched OFF. Set `KIORLY_FLAGS_SNAPSHOT_MODE=and` and provide `FLAG_DECISION_OVERLAY` (the consumer): the effective decision is `local AND snapshot`.

| Snapshot state | Ordinary flag | Launch-locked flag |
|---|---|---|
| FRESH, STALE, EXPIRED (verified snapshot, last known values) | snapshot OFF (global, market, org, dependency) blocks; otherwise local decides | snapshot gate and hold apply, stays OFF without a satisfied gate |
| COLD, UNMANAGED (control plane URL missing), overlay error | `KIORLY_FLAGS_SNAPSHOT_COLD_POLICY`: `closed` (default, OFF) or `local` (local decision) | OFF |

Never enables anything, never defaults an operator OFF to ON. Reasons `not_entitled`, `out_of_org_scope` and `default` give the snapshot no opinion. Counters: `flagAndStats` (counts, at most 20 keys). Rollback: unset the mode variable. Cutover precondition for a product on its own database: control plane URL, flags secret and product name set, `/health/service` reports `FRESH`.
