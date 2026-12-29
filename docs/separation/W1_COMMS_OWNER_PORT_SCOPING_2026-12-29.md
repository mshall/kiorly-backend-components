# W1 comms owner-port slice — scoping on `origin/main` (2026-12-29)

**Claim:** DeepSeek, claim-first REQUEST `20261229T1045Z` (1100Z ORDER item 3). **Status:** scoping done 10:50Z; the bounded slice (option a below) is now implemented in `kiorly-backend-components` PR 256 (`activeTemplate` read op + `content-i18n` caller), DRAFT pending coordinator scope confirmation and review. Full W1 remains a separate, larger claim.

Pins (MEASURED 2026-12-29T10:50Z):
- `kiorly-backend-components` `origin/main` = `f036d57` (Q-440 G1 flag in control-plane catalogue #248).
- `kiorly-marketplace` `origin/main` = `8c0cf938`.

## What the 1100Z order names
"comms W1 (`ChannelDeadLetter`, `CommsTemplate`, `Communication`)". The 27 Dec inventory (`Clinic _docs/separation/AH_C2_P12_01_W1_CALLSITE_INVENTORY_2026-12-27.md`) recorded 19 W1 models, 191 direct call sites in 30 files (all owner `PLATFORM`).

## Current `main` — where the three tables are touched

| Table | File on today's main | Sites | Owner-zone? |
|---|---|---|---|
| `ChannelDeadLetter` | `backend-components src/channel-config/dead-letter.service.ts` | 9 delegate calls (record L27/33/40, requeueDue L44, resolveSent L51, list L53, counts L54, requeue L58/60, discard L62) | **owner-zone** module (`channel-config`, platform); no Marketplace caller |
| `CommsTemplate` | `backend-components src/comms/comms-admin.service.ts` | L38,68,71,77,85,90,91,98 (owner admin S5) | **owner-zone** (comms) |
| `CommsTemplate` | `backend-components src/content-i18n/content-i18n.service.ts` | **L74** `sourceOf('COMMS_TEMPLATE')` → `prisma.commsTemplate.findFirst(...)` | **cross-owner read** (content-i18n reads the comms-owned template) — the one real port candidate |
| `Communication` | `backend-components src/comms/comms.service.ts` | 24 delegate calls (pipeline: L135/140/142/181/204/235/244/246/248/...) | **owner-zone** (comms) |
| `Communication` | `backend-components src/comms/comms-admin.service.ts` | L170 list | **owner-zone** (comms) |
| `Communication` | `backend-components src/ops/*` | **0** non-test direct reads on main; ops uses `dashboard-read-port` / `owner-dashboard-reads` (tests `owner-dashboard-read.unit.spec.ts`, `owner-dashboard-reads.unit.spec.ts` reference the models only as static-guard/baseline text) | already ported |
| all three | `kiorly-marketplace apps/api/src` | **0** direct delegate calls on today's main (`git grep` over `origin/main`); the comms/channel-config/content-i18n sources no longer exist in marketplace `apps/api/src` | moved to backend-components |

## Finding
On today's `main` the only **cross-owner direct read** among the three named relations is `content-i18n.service.ts:74` (`CommsTemplate`). `ChannelDeadLetter` and `Communication` are read/written only inside owner-zone modules (channel-config dead-letter ledger; comms pipeline/admin), and Marketplace has no direct read of any of the three. This is consistent with the 27 Dec inventory's disposition: `channel-config` and `comms` = "owner pipeline", `content-i18n` = "gap owner-read CommsTemplate (STAY-DI)"; the gap that remains for `CommsTemplate` is the one read in content-i18n.

Note: the inventory's **35 not-covered sites** are a different set — `DeviceToken` 11, `CommunicationSuppression` 13, `ProviderOtp` 3, 8 others — none of which is `ChannelDeadLetter`, `CommsTemplate` or `Communication`.

## Proposed bounded slice (pending coordinator approval)
1. **Additive comms-owner op** for the source text lookup: `activeTemplate(key)` (or `templateSource`) on `CommsOwnerPort` — returns `{ key, version, textEn, textAr, subjectEn, subjectAr } | null` for the ACTIVE row newest version; subject-scoped rule not applicable (key is a template key, not a person); read-only, bounded length, same fail-closed error contract as the other read ops.
2. **LOCAL + REMOTE implementations** in `src/comms-owner-port/*` (handler, public route, contract validator), contract tests.
3. **`content-i18n.service.ts:74`** calls the port (LOCAL default = today's behaviour; REMOTE when `COMMS_OWNER_PORT_REMOTE=true`), keeping the `staticSource` fallback exactly as today; red-first test: owner read through the port; remote unavailable → same fail-closed behaviour as `sourceOf` expectations.
4. **No change** to `ChannelDeadLetter` or `Communication` direct access (owner-zone), unless the coordinator defines a different ownership boundary; **no flag value, no gate/MFA, no LIVE/TEST, no migration, no data**.

If the coordinator instead wants the full W1 slice (all 19 models / the 35 gap sites: `DeviceToken`, `CommunicationSuppression`, `ProviderOtp`, ...), that is a different, larger claim and I will need a scope split.

## Open question for the coordinator
Is the `ChannelDeadLetter`/`CommsTemplate`/`Communication` list still the intended W1 slice on today's `main`, or has the 31-relation floor list been superseded by the code move to backend-components? If the former, I propose the bounded slice above (single port op + content-i18n caller).
