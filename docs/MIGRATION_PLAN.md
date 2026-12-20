# Migration plan: duplicated backend code into this repository

Status: PLAN ONLY (docs, no code). Measured 20 Dec 2026 by `kiorly-workspace` `scripts/dup-watch.mjs` over `origin/main` snapshots of 19 Kiorly repos: backend duplication is 15,527 redundant lines in 256 clone families across 10 repos (redundant lines = duplicated significant lines minus the largest copy). This file covers the ranked, still-unplanned families. Out of scope here: the provider shared closure (being built as `@kiorly/platform` by its own lane), UI families (kiorly-ui-components), CI snippets (kiorly-workspace CI library), Prisma schemas (stay per database).

Rule (founder, 20 Dec 2026): write once here, consume by pinned SHA or version, no copies, no generated copies as a target state. Existing byte-identical or near-identical copies are deleted in the consumer's migration PR, never re-synced.

## Preconditions and common method
1. `@kiorly/platform` exists at a pinned SHA with the groups `core`, `pay`, `comms`, `identity` and the `./tools/*` export (in progress in the platform-package lane). Every family below lands as a subpath of that package unless it says otherwise. Nothing here may start before that pin exists.
2. Per family: (a) parity tests first, written against the CURRENT copies and committed here as golden vectors; (b) extract the lowest-common-denominator implementation with the differences exposed as options or ports (never a fork); (c) one migration PR per consumer repo that deletes its copy, imports the package, keeps a 5-line smoke test; (d) `consumer-guard` (byte-identical file check) goes from report-only to enforced once the last consumer merged.
3. Differences between copies are classified before extraction: naming only (parameter), env-key spelling (alias option, tracked for removal), schema column names (mapping option), real behaviour (stop, ask the owner, record in the mailbox).
4. Order inside a family: leaf service with the smallest diff first, the largest or most customised copy last. One consumer per PR. No flag value changes, no gate relaxed, no deploy as part of a migration PR.
5. dup-watch (`kiorly-workspace` PR #418) counts progress: the family count and redundant lines per class must fall, caps only ratchet down.

## Summary (ranked by redundant lines x repos, MEASURED)

| # | Family | Repos | Redundant lines | Differences between copies | Target subpath | Risk |
|---|---|---|---|---|---|---|
| F1 | Launch guard bundle (`launch-eval`, `launch-guard`, schema, policy) | 7 | 1,164 (834 + 330) | none, byte-identical (kept in sync by a copy script) | `@kiorly/platform/tools/launch-block/*` | high (release gate) |
| F2 | Billing projection core | 6 | 511 | vertical constant and interface names; Clinic variant is larger | `@kiorly/platform/ops/billing-projection` (+ existing `billing-read-contracts`) | high (money maths) |
| F3 | Demo-seed guard and seed Lambda entry | 5 and 4 | 252 + 162 | legacy env-key spelling; 2 to 4 comment lines | `@kiorly/platform/common/demo-seed-guard`, `tools/demo-seed/run.mjs` | low (non-production safety) |
| F4 | Bilingual PDF writer | 2 | 449 | 5 lines | `@kiorly/platform/pay` group, `finance-documents/bilingual-pdf` | medium (assets) |
| F5 | Migration connector catalogue core | 2 | 313 | 4 lines | keep owner `kiorly-migration-hub`; Clinic consumes it (not moved here) | low |
| F6 | Workflow execution store | 4 | 126 | tenant column name (`orgId` vs `tenantId`) | `@kiorly/platform/core/workflow-automation` | low |
| F7 | Passport client (Lab, Pharmacy, Radiology) | 3 | 161 | product constant, env helper, Radiology inlines request signing | `@kiorly/platform/identity/passport-client` | high (auth signing) |
| F8 | Pay redirect allow-list (+ its test) | 5 | 102 + source | env key list per product | `@kiorly/platform/pay/pay-redirect-allowlist` (exists) | medium (Pay threat 5) |
| F9 | Workspace gate (+ its test) | 5 | 96 + source | env access helper, product constant, interceptor in Clinic | `@kiorly/platform/identity/workspace-gate` | medium (auth) |
| F10 | `canonicalJson` and `validateSchema` small utilities | 9 and 7 | 98 and 192 | 13 variants of `canonicalJson` (behaviour not yet compared) | `@kiorly/platform/common/canonical-json` after analysis | medium (hashing) |

## F1 Launch guard bundle
- Files: `launch-eval` (about 200 lines: `evaluate`, `MANDATORY`, `VERDICT_*`, `validateSchema`, `remoteHeadsFor`), `launch-guard` (84 lines: `decide`), manifest schema, guard policy. Seven repos hold identical copies; Clinic holds the source and a `sync-block` script that copies and drift-checks them (a generated-copy mechanism, not a target state).
- Target: zero-dependency ESM under `tools/launch-block/` in the package (`./tools/*` is already exported), plus a `bin` entry. Public API: `evaluate(manifest, ctx)`, `decide(verdict, policy)`, constants, CLI flags `--target --repo --sha --resources --manifest --policy` unchanged.
- Extension points: `--policy <path>` (per-repo policy overrides stay in the repo as data, never as code), manifest path or URL.
- Migration order: Clinic (owner, moves its fixtures and tests here first), workspace, account, dental, radiology, lab, pharmacy. Each PR replaces `scripts/launch-block/*` with a call to the package CLI in the workflow and deletes `sync-block` use.
- Risk and rules: this is a release gate. The new path must produce the same verdict on every fixture; the policy and schema must stay byte-identical; never weaken a mandatory item. A migration PR is blocked on the owner of the gate (launch-gates lane) approving in the mailbox.
- Proof of parity: Clinic's fixture suite (`launch-gates/tests`) runs unchanged against the package copy; golden verdict JSON for every fixture compared byte for byte between old and new; a negative test proves a missing mandatory gate still yields NO_GO.

## F2 Billing projection core
- Four vertical copies (Lab, Pharmacy, Radiology, Dental, about 246 lines each) differ only by the vertical constant and the fact and snapshot interface names. Clinic's copy (about 419 lines) carries extra vertical, revenue-kind, authority and freshness types; the marketplace holds the authoritative contract (`billing-read-contracts`, about 716 lines, already in the package).
- Target: `createBillingProjection({ vertical })` returning `BillingSubscriptionProjection` builders; helpers `moneyMulDiv`, `amountStringToMinor`, `monthlyEquivalentMinor`; types `BillingVertical`, `BillingInterval`, `BillingSubscriptionStatus`, `PAID_BILLING_STATUSES`. Type and schema definitions move to `kiorly-contracts` (contracts stay there); only logic lives here.
- Extension points: `vertical` literal, per-vertical fact mapper (`toFact`), optional `statusMap`.
- Migration order: Radiology, Dental (smallest), Lab, Pharmacy, then Clinic last (largest, reconcile its extra types with the contract first).
- Risk: money arithmetic; integer minor units only, no float. Proof of parity: property-style vector file with at least 200 cases (rounding, zero, negative, large) executed against all five current copies and the new implementation, outputs identical; the existing consumer unit tests unchanged; no Prisma change.

## F3 Demo-seed guard and seed entry
- Guard: five copies (73 to 75 lines); differences are comment wording and the legacy env spelling (`env-compat`). The platform package already contains the marketplace copy; the other four consume it. Seed Lambda entry: four copies (129 lines, comment-only diffs), configured by env.
- Target: `common/demo-seed-guard` (exports `SeedEnv`, `DemoSeedRefusedError`, `declaredEnvironment`, `checkDemoSeedAllowed`, `assertDemoSeedAllowed`) and `tools/demo-seed/run.mjs`.
- Extension point: `envAliases` option for any legacy key still deployed; the alias list is a removal tracker, empty once the old spelling is purged.
- Migration order: account (script copy), Lab, Pharmacy, Clinic, marketplace (already owner of the package copy: delete its local duplicate if any remains).
- Risk: low, but it protects production data: default stays refuse-unless-declared-non-production. Proof: the guard unit test (five copies today) is moved here once and run against production, staging, unset and legacy-key environments; each consumer keeps one smoke test importing the package.

## F4 Bilingual PDF writer
- Two copies (about 636 lines, 5-line diff); the platform package already holds the marketplace copy. Clinic consumes it.
- Target: `finance-documents/bilingual-pdf` with `loadArabicFont` taking an injected font loader (the font file stays outside this repo if licence requires; no licensed asset enters this public repo), `shapeArabic`, `toVisualOrder`, `measureLatinText`, page formats.
- Extension points: font loader, page format, direction.
- Order: Clinic only. Risk: bundled font asset and byte-level PDF output. Proof: render the same fixture documents with the old and new code, compare extracted text and layout metrics (page count, line breaks, RTL order) and require byte equality after masking the creation timestamp.

## F5 Migration connector catalogue (keep owner, consume)
- Clinic and `kiorly-migration-hub` hold the same catalogue core (about 380 lines, 4-line diff). Domain owner is the migration hub package; this is a "keep with owner, delete the copy" item, not a backend-components move. Action: Clinic imports the migration-core package at a pinned version and deletes its copy; falsely-claimed-support assertions (`assertNoFalseSupportClaims`) keep their tests in the owner repo.
- Proof: catalogue JSON snapshot equality before and after; the false-support assertion test runs in both repos until Clinic's copy is gone.

## F6 Workflow execution store
- Four copies (65 lines); only the tenant column name differs (`orgId` in two repos, `tenantId` in two).
- Target: `core/workflow-automation` exporting `DbExecutionStore`, `ExecutionDb` (port), `ExecutionRow`, `StaleExecutionError`, option `tenantColumn: "orgId" | "tenantId"` (extension point; default `tenantId`).
- Order: marketplace (identical to Clinic), Clinic, Lab, Pharmacy. Risk: low; optimistic-locking semantics (`StaleExecutionError`) must not change. Proof: shared contract test against an in-memory `ExecutionDb` fake covering stale write, audit buffer flush and both column mappings.

## F7 Passport client (Lab, Pharmacy, Radiology)
- Three copies (159, 159, 172 lines). Differences: `PASSPORT_PRODUCT` constant, env helper (`kiorlyEnv` vs an alias helper), and Radiology re-implements `signKiorlyRequest` because it does not depend on `@kiorly/contracts`. The package already has passport control-plane and activity clients; check for overlap before adding a third entry.
- Target: `identity/passport-client` with `createPassportClient({ product, env })` exposing `passportMode`, `readRedeemPatientRef`, `PassportClientError`; request signing comes from `@kiorly/contracts` (Radiology gains that dependency instead of keeping its own copy).
- Order: Lab, Pharmacy (identical), then Radiology. Risk: HMAC request signing; any change breaks partner auth. Proof: signature vector test (fixed timestamp, nonce, body, secret) with the expected `X-Kiorly-Signature` computed by the current Lab copy and required from the package and from Radiology's inlined copy before it is deleted; mock-mode test (default stays `mock`).

## F8 Pay redirect allow-list
- Five sources (37 to 39 lines) plus five near-identical tests. The package already holds the marketplace version. Differences: the list of env keys naming trusted pay hosts.
- Target: `pay/pay-redirect-allowlist` with `PAY_REDIRECT_ENV_KEYS` as a default and an `extraEnvKeys` option; behaviour unchanged (https only, localhost over http outside production, `*.suffix` entries).
- Order: Lab, Pharmacy, Clinic (identical), Radiology, then marketplace local deletion. Proof: one shared host-matrix test (production refuses unknown host, non-production with empty list accepts https and localhost, wildcard, http rejection) lives here; consumers keep a 3-line smoke test.

## F9 Workspace gate
- Five sources (58 to 60 lines); differences: env reads (direct `KIORLY_*` vs `kiorlyEnv`), product constant (`clinic`, `lab`, ...), Clinic also ships an interceptor.
- Target: `identity/workspace-gate` exporting `workspaceGateOn`, `workspaceStale`, `WORKSPACE_HEADER`, `GateInput`, and an interceptor factory `createWorkspaceGateInterceptor({ product })`.
- Extension point: `product`, injected `env` and `send` (already parameters today).
- Order: Dental, Radiology, Lab, Pharmacy, Clinic last (interceptor). Risk: authorization path; default must stay observe-only unless the existing env switches say otherwise. Proof: shared test matrix (check on, observe on, both off, stale response, network failure fails safe as today) run against each current copy and the package, same outcomes.

## F10 `canonicalJson` and `validateSchema` (analysis first)
- `canonicalJson` has 14 definitions with 13 distinct bodies across 9 repos; `validateSchema` has 7 identical definitions (inside F1). Different bodies may mean different escaping or number handling, so nothing is merged until a vector file shows where they differ.
- Step 0 (no code in product repos): build a vector set (unicode, key order, numbers, nested arrays, undefined and null) and run all 14 variants; group by output. If a majority share one behaviour, that becomes `common/canonical-json`; variants that hash signed data (erx signing, idp payload digest, governed action) must stay output-compatible with what is already persisted or signed. Variants that differ on purpose are renamed, not merged.
- Risk: signed or hashed data; a changed byte invalidates stored digests. Proof: digests of recorded fixtures identical before and after.

## Not planned here
- Provider shared closure and the twilio and other vendor adapters (platform-package lane).
- Marketing scene runtime and molecule scene (UI planning lane).
- Brand tokens, cards, logo, Tailwind preset (kiorly-ui-components).
- Security-scan, deploy, drift and infra-plan workflow snippets (kiorly-workspace CI library).
- Prisma model overlap between Lab and Pharmacy (16 identical models): review for a contracts fragment; schemas stay per database.
