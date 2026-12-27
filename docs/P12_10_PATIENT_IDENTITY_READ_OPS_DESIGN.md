# P12-10: patient-identity read ops and the PatientProfile read policy (design, W912)

Scope: what the Marketplace may read of `PatientProfile` through `ZoneReads.of('PatientProfile')` (P12-09, `owner-read-platform.zoneRead`) and the named port `patient-identity`. Additive, semver 0.47.0. Longer analysis (call-site counts, trap list): Clinic repo `_docs/separation/AH_C2_P12_10_PATIENT_IDENTITY_READ_OPS_DESIGN_2026-12-27.md`. Labels: CODE-READ, FIXTURE_TESTED (synthetic only), UNVERIFIED (nothing deployed, serve flag stays OFF).

## 1. Read ops

| Surface | Op | Input | Answer |
|---|---|---|---|
| named port `patient-identity` | `resolveSubject` (exists) | `{ sub }` | `{ exists, sub, locale, profileComplete, market? }` |
| named port `patient-identity` | `resolveSubjects` (new) | `{ subs: string[1..50] }` | `{ items: [same as resolveSubject, per position] }` |
| `owner-read-platform.zoneRead` | `findUnique`, `findFirst`, `findMany`, `count` on `PatientProfile` only | sanitised `where.sub` (`equals` or `in` up to 100), optional `select`, `take` (findMany, cap 100) | rows with `sub`, `market`, `preferredLocale` only |

`consentCheck` and `guardianCheck` are unchanged (`{ allowed }`, fail closed).

## 2. Allow-list (never a wildcard) and fail closed

- Model allow-list: `PLATFORM_ZONE_READ_POLICY` has one entry, `PatientProfile`. A PLATFORM model without an entry is refused (403 `OP_NOT_ALLOWED`).
- Op allow-list: the four reads above (`PLATFORM_ZONE_READ_ALLOW`, P12-09, unchanged).
- Owner builds fresh Prisma args; the caller's `args` are never forwarded. `include`, `orderBy`, `skip`, `cursor`, relation filters and any `where` key other than `sub` are 403; a missing `where.sub` is 400 (no table scan); bad types, `in` over 100, `take` over 100, empty `select` are 400.
- The answer is projected to the allowed columns even if the reader over-returns; an unreadable result is a typed 503 `ZONE_READ_UNAVAILABLE`. No owner reader: 503, never an empty read (P12-09).
- Nothing the caller sent is echoed in an error. `resolveSubjects`: bad shape or over 50 is 400, an unexpected read failure propagates, never a partial answer.

## 3. Field-subset proof

The port contract names a profile's fields in `src/service-ports/shared-port-handlers.ts` `resolveOne` (formerly lines 33 to 38 of `resolveSubject`): `exists`, `sub`, `locale`, `profileComplete`, `market`; and `patient-identity-market.ts` (the `market` rule, lines 1 to 31). Contract shape declared in `src/common/ports/port-definitions.ts:22-26`.

| Returned field | Named by the contract at | Proof |
|---|---|---|
| `sub` | `shared-port-handlers.ts` `resolveOne` (`sub: p.sub`) | same name |
| `market` | `resolveOne` (`market`), `patient-identity-market.ts:1-31` | same name, same two-letter rule in the named op |
| `preferredLocale` | `resolveOne` (`locale`) | same value: `locale` IS `preferredLocale` (it read a column that does not exist, always null; fixed here) |

Fails the proof (not returned, not selectable, not filterable; each is class F or a never): `phone`, `email`, `nameEn`, `nameAr` (the contract carries only the boolean `profileComplete`), `dateOfBirth`, `gender`, `id`, `createdAt`, `updatedAt`, `deletedAt`, `noShowCount`; `nationalIdEnc` and `nationalIdHash` never cross a port. `where` on a column that is not returned is refused too (it would be an existence oracle).

Consequence for P12-11: callers that read the full row or select `phone`, `email`, `nameEn`, `nameAr` (12 full-row sites, per the Clinic inventory) cannot move on this subset. They need a class F decision per field, or a narrower named op on the owner, and must fail closed (never fall back to a direct delegate) meanwhile. `where` on `id`, `createdAt`, `deletedAt` used by some callers is also outside this subset.

## 4. Not in scope

Owner local reader wiring (`ZoneReads.provide`), turning on `SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE`, `allowedCallers`, Dependant and IdentityRelationship, the four writes of `patient.service.ts`, the raw SQL join in the Marketplace growth fraud job, counsel or legal values.

## 5. Open items before `SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE` may be turned on (review W914; not part of this change)

- C1: owner local reader wiring: an owner-only module, never a global module the Marketplace mounts (a local reader wins over remote in `ZoneReads.of`); see the Clinic design section 4.
- C2: non-empty per-port `allowedCallers` plus a boot assertion (Clinic design 4.4). Today any caller with a valid signature could read `sub`, `market`, `preferredLocale` of any known `sub` (up to 100 per call); there is no tenant or subject scope (Clinic design 4.3 item 6 is not implemented). Acceptable only while the flag stays OFF.
- C3: the P12-10 acceptance row (port answer equal to the old direct read on a 100% fixture matrix: exists, unknown subject, no consent, expired guardian) is not met by this change; the matrix belongs to P12-11 or a follow-up. `consentCheck` and `guardianCheck` are unchanged.
