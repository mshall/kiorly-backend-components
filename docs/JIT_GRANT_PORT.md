# `jit-grant-owner` read port and `JitGrantReader` guard seam (A0G-06 P1 / AH-C2 G1)

Authority: `mshall/kiorly-clinic` `_docs/separation/AH_C2_G1_JIT_GRANT_PORT_DESIGN_2026-12-27.md` (interface, owner, envelope, fail-closed matrix, guard seam, tests, mutants) and `_docs/admin-separation/ADMIN_A0G06_JIT_GRANT_OWNER_PORT_DESIGN_2026-12-27.md` (PR split). This page is the runbook for the library part shipped in 0.76.0 (P1b); P1a (0.72.0) shipped the leaf contract and the signed envelope.

**Status vocabulary**: code `BUILT`; local unit runs `FIXTURE_TESTED` (see the PR for exact counts); remote owner enablement `UNVERIFIED`; Marketplace/Admin cut-over `NOT_STARTED`; nothing here is deployed, no flag is flipped, and no PAM write is part of this port.

## Surface

| Export path | Contents |
|---|---|
| `@kiorly/platform/jit-grant-port` (`jitGrantPort` namespace) | contract types + `JIT_GRANT_READER`, `signJitGrantsResult`, `verifyJitGrantsResult`, `readJitGrantsFailClosed`, `JitGrantPortError`, `LocalJitGrantReader`, `RemoteJitGrantReader`, `JitGrantPortHandlers`, `JitGrantPortModule`, `assertJitGrantPortConfig` |
| `@kiorly/platform/auth/auth-public` | the same single `JIT_GRANT_READER` Symbol, `elevatingRolesOf`, `isElevatableRole`, reader types |

The port has **one read-only operation**: `activeGrantsFor` on port `jit-grant-owner` (`callee: 'SHARED'`, `mutating: false`, `timeoutMs: 500`). There is no write operation on this port and none may be added: the PAM state machine (`ControlCenterJitService`) stays where it is (G1 decision D1: list/inbox/calendar/customer-success readers remain until separate owner routes or contracts exist).

## Owner enablement (P2 — later coordinator window)

On the process that owns the `PLATFORM` database zone (`SEPARATION_PEER_SHARED_URL`):

- `SEPARATION_PORT_JIT_GRANT_OWNER_SERVE=true` — imports `ServicePortsModule` and registers `activeGrantsFor`. Without the flag, `PortServerController` answers `404 PORT_NOT_SERVED` and the module imports no port server graph.
- `SEPARATION_PORT_SECRET` (32+ characters; `SEPARATION_PORT_SECRET_PREVIOUS` during rotation). The same pair secret signs the transport request and the inner response envelope.
- `SEPARATION_PORT_ALLOWED_CALLERS` — hygiene only; privilege never depends on the caller label (the shared pair secret makes it self-asserted, G1 D3).
- `SERVE=true` with no `PortRegistry` in the graph refuses to start (W552 lesson).

The handler reads ACTIVE, non-revoked, unexpired rows of ONE subject (`take: 20`, `orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }]`), evaluates `grantAppliesTo` and `elevatingRolesOf` on the same row, logs refused rows as `CONTROL_CENTER_JIT_GRANT_REFUSED` with `{ grantId, rejected }` only, signs `{ meta, result }` with the current secret for a default TTL of 15 s (ceiling 30 s), and never puts `reason`, `decisionNote` or `ticketRef` on the wire.

## Caller opt-in (P3 — Marketplace / Admin, separate PRs)

The consumer adds ONE import in its composition root:

```ts
JitGrantPortModule.register({ withReader: true })
```

- Place it adjacent to `AuthModule` in `app.module.ts` imports; never after `MarketplaceServedHandlesModule` (global guard ordering). The module is `@Global()` because `JwtAuthGuard` is a provider of `AuthModule` and can only resolve optional dependencies from its own module or exported providers of a `@Global` module. `AuthModule` registers no default reader.
- With `withReader` unset/false the module exports nothing and `JwtAuthGuard.jitReader` stays `undefined`: the existing local Prisma block runs verbatim and all existing guard specs stay unmodified.
- Remote is `SEPARATION_PORT_JIT_GRANT_OWNER_REMOTE=true` (or global `KIORLY_PORT_TRANSPORT=http` for a non-owner zone unless `..._REMOTE=false` explicitly). It requires `SEPARATION_PEER_SHARED_URL` and a 32+ character `SEPARATION_PORT_SECRET`; missing settings refuse at `register()` naming variables only. A remote reader constructs no local Prisma reader, imports no `PrismaModule` and no `ServicePortsModule`.
- The remote reader uses ONE `HttpPortTransport` call with `retries: 0`, `retryBudget: false`, `deadlineMs: 500`, `breakerScope: 'op-class'`, `breakerThreshold: 5`, `breakerResetMs: 15_000`. It has ZERO client cache: a revoked grant is not honoured on the next request even if `CONTROL_CENTER_JIT_CACHE_MS=30000`.
- **Do not run with `withReader: true` and a local reader on a database that does not own `controlCenterJitGrant`.** To roll back a cut-over, remove the `withReader` registration (or the PR) and redeploy; setting only `..._REMOTE=false` selects the in-process local reader (the owner table must then exist in that database).

## Fail-closed behaviour (bound guard)

Any reader rejection (typed 503 `JIT_GRANT_UNAVAILABLE` / `JIT_ENVELOPE_INVALID`, timeout, network, 5xx, 429, 404 not served, 400, 401, 403, 409 replay, 501, malformed 200) is caught by `JwtAuthGuard` and yields **zero** added JIT roles while keeping the base `tokenRoles`, empty seats and empty grant ids. There is no local Prisma fallback and no legacy "merge unvalidated role names on error" path on this branch, and the caller never receives a 503 because of a failed JIT lookup. A verified `grants: []` resolves `[]` (owner confirmed no elevation). Non-internal tokens (patient, clinician, partner), structured-claim-denied tokens, `@Public()` routes and missing bearers never call the reader at all; the guard re-checks every returned item (expiry, `grantedBy !== sub`, scope, elevatable roles, 20 cap, duplicate ids) even against a custom reader, and still applies every downstream check and audit unchanged.

## Rollback

1. Library: pin consumers back to the previous version; remove the `withReader` import to return to the unchanged local block.
2. Owner: `SEPARATION_PORT_JIT_GRANT_OWNER_SERVE=false` -> `404 PORT_NOT_SERVED` -> bound callers withhold elevation and keep base roles. No data or schema to restore.

## Tests (P1b)

- `src/jit-grant-port/local-jit-grant-reader.unit.spec.ts` — same-row scope + use-time policy, audit log shape, per-role filter, non-ACTIVE/revoked/expired rows, market/product/vertical/org matrix, cross-scope overlap regression, 21 -> 20 deterministic cap/order, misbehaving-store defence.
- `src/jit-grant-port/remote-jit-grant-reader.unit.spec.ts` — local vs remote parity over a real loopback signed HTTP `PortServerController`, revocation next request, distinct nonces + replay 409, fail-closed matrix (single fetch on timeout), forgery/tamper/cross-subject/cross-scope/rotation window, legitimate empty answer.
- `src/jit-grant-port/jit-grant-guard.unit.spec.ts` — table-getter trap in every port-mode test, merge + `Date` `effectiveUntil`, scope passthrough, zero calls for patient/provider/structured-denied/public/missing bearer, rejection -> zero JIT/no 503, custom-reader defence, ineligible-only grant, multi-role single id (+ existing mixed-family refusal), revocation next request, legacy parity.
- `src/jit-grant-port/jit-grant-port.module-graph.unit.spec.ts` — real `AuthModule` + `@Global` module injection and end-to-end guard use, unbound AuthModule legacy path, `withReader:false` shape, remote config refusal naming variables only, remote reader with no Prisma, real owner `ServicePortsModule` graph serving a verifiable signed answer, replay 409, bad input 400, missing-registry boot refusal, `JIT_GRANT_OWNER_NOT_LOCAL`.
- `src/common/ports/jit-grant-port.unit.spec.ts`, `src/jit-grant-port/jit-grant-envelope.unit.spec.ts` — P1a contract/envelope suites; the two "nothing imports it yet / never served" pins are updated to the exact P1b consumers.

G1 section 9.2 lists 14 mutants. The P1b specs are written so the same mutation matrix kills them (M1 zero-call spy, M2/M3 fail-closed rejection tests, M4 cross-subject/scope envelope tests, M5 expired envelope/future issued, M6 TTL covered in the P1a envelope spec, M7 forged sig, M8 scope matrix, M9 platform_owner rejection, M10 custom-reader self-grant, M11 21-row rejection, M12 unknown-key/canonical query, M13 ineligible-only grant, M14 single fetch + transport options pinned in the module-graph spec).
