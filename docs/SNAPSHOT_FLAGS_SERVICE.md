# Snapshot flag read path (`SnapshotFlagsService`, 0.35.0)

For a process that must answer flag questions without owning the flag tables (the Marketplace business process after the data split; AH-C2 Phase B wave W0). The owner process keeps `ControlPlaneModule` and `FlagsService`; this is the read-only twin.

```ts
import { controlPlane } from '@kiorly/platform/core'; // `src/entry/core.ts`: `export * as controlPlane from '../control-plane/control-plane-public'`
controlPlane.SnapshotFlagsModule.forRoot({ product: 'kiorly' })   // INSTEAD of controlPlane.ControlPlaneModule; global; also answers the FlagsService token
// also: controlPlane.SnapshotFlagsService, controlPlane.SnapshotMarketState, controlPlane.snapshotFlagsCodeDefaults()
```

`FlagGuard`, `MarketService` and `BootstrapService` keep injecting `FlagsService` and need no change (the token resolves to `SnapshotFlagsService`; `provideFlagsService: false` opts out). The last-known-good copy defaults to the atomic file store (`KIORLY_FLAGS_CACHE_FILE`); a DB store needs one owned table and is a separate decision.

## What it does
| Question | Answer |
|---|---|
| FRESH / STALE snapshot | the shared contracts evaluator over the verified snapshot, same decision as `FlagsService` on a full database |
| EXPIRED | ordinary flags keep last values (an OFF is never lifted on this clock); launch-locked flags are held closed (restriction only) |
| COLD and UNMANAGED | the service's own merged catalogue defaults (also for an injected `consumer` built without `codeDefaults`): ordinary ON, launch-locked closed, unknown key closed |
| a write, a definition sync, gate evidence, approvals, snapshot serving | throws `FLAGS_OWNER_ONLY` (405). `OWNER_ONLY_METHODS` lists them; a test fails if `FlagsService` gains a method nobody classified |
| `currentVersion()` | the verified snapshot version, 0 while COLD |

## 0.36.0 additions (W688)
`SnapshotFlagsModule.forRoot` also registers the global `FlagGuard` (`provideFlagGuard: false` opts out), serves `GET flags/effective` (`serveEffectiveFlags: false` opts out) and binds `MARKET_KEYS_SOURCE` so `MarketService.known()` reads the snapshot keys, not `FlagDefinition`. `RelationshipsModule` and `EnterpriseOpsModule` rely on the global `FlagsService` (mount `ControlPlaneModule` or `SnapshotFlagsModule` at the root). Owner-only routes (flag admin, approvals, snapshot serving, definition sync) are not mounted on the snapshot path: route them to the owner.

## Migration note
1. Pin this version (`libs.lock.json`), replace `ControlPlaneModule` in the Marketplace business process module graph by `SnapshotFlagsModule.forRoot({ product })`, and keep `ControlPlaneModule` on the owner process. Do not import both.
2. `MarketService.known()` reads `FlagDefinition` rows directly (finding N4). On the Marketplace process bind `SnapshotMarketState` as the market state (`SVC.marketState`) or read `SnapshotFlagsService.knownKeys('market.')`; the matrix test pins equal answers.
3. Set `KIORLY_FLAGS_URL` (or `KIORLY_CONTROL_PLANE_URL`), `KIORLY_FLAGS_PRODUCT_KEY`, `KIORLY_FLAGS_SECRET` for the process (names only here; values live in the environment's secret store). Without a URL the process is UNMANAGED and answers the cold defaults.
4. Flag definition sync, approvals, `flags` write controllers and ops flag consoles must not be mounted on that process (owner route).

## Known boundaries (labelled, not hidden)
- **Per-product snapshot.** A key outside the product's snapshot answers its code default (ordinary ON, launch-locked closed), not the owner's live state. Today an OFF override on such a key is invisible to this process. The wiring PR must check that every key the Marketplace reads is in its product snapshot (`snapshotKeys()`).
- **Cohort OFF** is expanded to member organisations inside the snapshot: the decision is equal, the reason label can read `OFF_ORG` where the owner says `OFF_COHORT`. A context with a cohort but no `orgId` cannot be resolved here.
- **D-37 local hierarchy layers** (environment, product, plan, branch, role, user) are never in the signed snapshot. No catalogue entry opts in to one today; if one does, this path is more permissive than the owner for that layer (restriction-only layers) and the entry needs a snapshot field first.
- **Two catalogues** (this package's and the contracts one) differ on 4 keys today (2 each way): `clinic.migration_hub_v1` and `account.passkeys` are locked only in this package; `kiorly.provider_applicant_portal` and `kiorly.onboarding_document_intelligence` are locked only in the contracts catalogue. The code defaults close a key when either locks it, so cold answers can be stricter than the old service, never more permissive.
- Not measured here: behaviour against a real control plane, a real database, the Marketplace process or any environment. FIXTURE_TESTED only.
- **Version coordination.** Draft PR 177 is also at 0.35.0 and is breaking (removes `verticalBooking` from the MARKETPLACE lists). Whichever of 177 and 182 merges second must re-bump; 177 takes the next free minor.
