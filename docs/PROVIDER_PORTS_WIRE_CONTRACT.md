# Provider ports: wire contract for the marketplace to provider direction (stage 1 of the provider removal)

Agreed between the marketplace side (owner of callers, clients, adapters, contract tests) and the provider side (owner of the handlers in `kiorly-provider-services`). No new transport: everything below reuses the stage 4 signed port mechanism in `src/service-ports/`. Nothing here changes a money or booking command (those stay `501 PORT_OP_NOT_WIRED`).

## Transport (unchanged, reused)
- `POST /api/v1/internal/ports/:port/:op` on the provider service; body `{ ...input }`; response `{ result }` with values wire-encoded (`port-wire-codec`: Date, Decimal, bigint, undefined are tagged).
- Signature: `signKiorlyRequest` with key id `svc:<caller>`, skew 60 s, nonce replay refused, pair secret `SEPARATION_PORT_SECRET` (previous secret accepted for rotation).
- Calls are served only while the port's SERVE flag is on at the callee (`SEPARATION_PORT_<NAME>_SERVE`); a caller uses the remote client only while its REMOTE flag is on (`SEPARATION_PORT_<NAME>_REMOTE`). Both default OFF, so the in-process binding stays the default.
- Timeout, up to 2 retries with the SAME idempotency key, per-port circuit breaker (5 failures, half-open after 15 s). A 4xx answer is definitive.

## Service handles (port `service-handle-provider`)
- Ops: `read` and `command`, input `{ key, method, args[] }`. `key` is a `SERVICE_HANDLE_EXPOSURE` entry; `method` must be listed under `read` (or `command`) for that key, anything else is `403 OP_NOT_ALLOWED`. `args` is the wire-encoded argument array, resolved against the callee's in-process binding of the same `SVC` token.
- A method is exposed on purpose, by adding it to `SERVICE_HANDLE_EXPOSURE` with the owner. Stage 1 exposes READ methods only:

| key | read methods (stage 1) | consumers (marketplace and shared zones) |
|---|---|---|
| `catalog` | `getRow`, `search` (existing), `slots`, `careTypeEnabled` (new) | assistant tools, WhatsApp booking, public site data |
| `surveys` | `verify`, `displayName` (new) | feedback |
| `lab` | `quoteFor`, `searchTests` (new) | diagnostics |
| `pharmacy` | `pharmacies`, `erxHandoffState` (new) | rx-choice |

- Stage 2 (this release): `catalog.track`, `catalog.updateRating` (BEST EFFORT: a failure is logged and answered `undefined`, the caller continues; track is telemetry, the rating self-heals on the next review of that provider), `surveys.recordFromReview` and `waitlist.join` (strict: an unreachable provider is `503 OWNER_PORT_UNAVAILABLE`). Each command call carries a fresh idempotency key reused across its own retries.
- Still not exposed: `partnerEnrolment.create` (takes the caller's transaction delegates, like PROVIDER_REGISTRY).
- Stage 2 plan as first written (commands, idempotency key per logical call, default OFF): `catalog.track`, `catalog.updateRating`, `surveys.recordFromReview`, `waitlist.join` (WhatsApp booking), `partnerEnrolment.create` (lead reveal and lead onboarding).
- `catalog.slots(p, typeId, from, to, opts)` takes the Provider row the caller got from `getRow`; Dates and Decimals cross wire-encoded. The provider calls the Clinic from `slots`, so an unreachable Clinic is a provider 5xx, not an empty list.
- `SVC_PROFESSIONAL_CALENDAR` has no handle-method callers in the marketplace (table reads only, through `PROVIDER_OWNED_ACCESS`), so it is not in the handle list.
- Callee setup: `SEPARATION_PORT_SERVICE_HANDLE_PROVIDER_SERVE=true` and `SEPARATION_PORT_SECRET` must be set before the app boots (handlers register at module init).

## Failure and degraded shape
- Provider service unreachable or breaker open: the client throws `503 OWNER_PORT_UNAVAILABLE` (`{ code, port, reason }`). A read handle never answers an empty result for an unreachable peer. Where a consumer already tolerates an absent owner (optional enrichment), the CONSUMER decides to degrade, not the client.
- Owner's own 4xx (not found, conflict, forbidden) is passed through unchanged (`RECORD_NOT_FOUND` 404, 409, `OP_NOT_ALLOWED` 403).
- Unknown key or method: `403 OP_NOT_ALLOWED` (no information about what exists).

## Not in stage 1 (and why)
- `PROVIDER_REGISTRY`: mostly state-changing commands and calls that take the caller's transaction client (`assertEligible(db, ...)`, `linkAccount(db, ...)`). A transaction cannot span two services; it needs the DS-5f non-transaction-bound flow and its own contract (stage 2/3).
- `PRODUCT_PLANS_READ`: the adapter (`ProductPlansClient` in `site-plans`) is itself a signed client of Pharmacy, Lab and Dental, not a read of provider-owned data. The right fix is to move that client into the shared package so the marketplace provides the token itself (stage 1b, separate PR).
