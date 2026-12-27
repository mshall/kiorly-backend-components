# PayOwnerPort (0.32.0, W544, AH-C2 F1 lift)

Decision D-FIN: Kiorly Pay is the platform-wide single ledger owner. After the AH-C2 database split a service whose OWN database does not own the ledger (the Provider) must never write money state locally (the Provider's database guard `kiorly.pay_ledger_guard=deny` refuses it with 503 `PAY_LEDGER_NOT_OWNED_HERE`). This port is how such a service gets its deposits, refunds, releases, captures, holds, payout requests and pay links done: it asks the owner.

All money in this repository is MOCK (no PSP, no real funds). No legal or country value is defined here: operation stays inactive until the owner's policy registry validates it.

## The interface (`src/common/ports/pay-owner-port.ts`)

| Operation | Owner side | Key (built with `payOwnerKey.*`) |
|---|---|---|
| `createIntent` DEPOSIT / ORDER | `PayService.createDepositIntent` / `createOrderIntent` | `deposit:<booking>:<hash of amounts>`, `order-intent:<purpose>:<orderRef>:<hash>` |
| `refund` (by payment or by booking) | `refund` / `refundOrder` / `refundForBooking` | `refund:<booking>:<reason>`, `refund-order:<payment>:<reason>`, the caller's key for an amount refund |
| `release` (by booking or order payment) | `releaseForBooking` / `releaseOrder` | `release:<booking>:<kind>`, `release-order:<payment>:<fee>` |
| `capture` | `captureOnConfirmation` | `capture:<booking>` |
| `hold` | `holdForReview` | `hold:<booking>:<reason>` |
| `requestPayout` | the owner's payout run, answered for the calling tenant only | `payout-request:<tenant>:<currency>:<day>` |
| `createPayLink` | `createPayLink` | `pay-link:<token>` |
| `getIntent` (read) | `getIntent` / `intentForBooking`, tenant filtered | none |
| `getPaymentTenant` (read, F4) | `getIntent(paymentId)` on the ledger DB; returns `{ tenantRef, bookingId }` only or `null` | none |

`getPaymentTenant` exception (Option A for F4 `tenantOfPayment`): requires `product` and `paymentId` only (no `tenantRef`, no `idempotencyKey`). `tenantRef` is always derived server-side from the row's `clinicId` (a spoofed `tenantRef` in the query is ignored). `product` is caller envelope scope (`SAFE_ID`) and is not matched against `PaymentIntent.product` (null on legacy rows); protection is the signed-port HMAC and caller allow-list plus payment id. `null` only for a genuinely missing payment; on local invalid `clinicId` or read failure and on remote malformed/missing-result 200 envelope or non-validation error (including 404 `PORT_NOT_SERVED`/`PORT_UNKNOWN_OP` and other non-400-validation/non-401/403 responses) it fails closed with 503 `PAY_OWNER_UNAVAILABLE`; only 400 `PAY_OWNER_BAD_INPUT`/`PAY_OWNER_CARD_DATA_REFUSED` and 401/403 refusals keep their status.

Rules of every command, enforced by `assertPayOwnerCommand` on the caller and again on the owner: `product` and `tenantRef` required; `idempotencyKey` (8 to 120 safe characters) required for a state change; integer minor units, ISO currency; no card data (card field names, Luhn-valid 13 to 19 digit strings) at any depth. The owner answers a payment of another tenant exactly like a missing one (404 `PAY_OWNER_NOT_FOUND`); the same key with another body is 409 `IDEMPOTENCY_KEY_REUSED`; the header key must equal the command key.

## LOCAL, REMOTE and the route

- `LocalPayOwnerPort` (default): the in-process PayService behind the port. Behaviour unchanged for every service that owns the ledger.
- `RemotePayOwnerPort`: one signed call per operation through `HttpPortTransport` (port `pay-owner`, callee SHARED: `SEPARATION_PEER_SHARED_URL`, `SEPARATION_PORT_SECRET`, `SEPARATION_PORT_CALLER`). It holds no state and writes nothing locally. Timeout, network, 5xx, 429, open circuit or an unconfigured peer: 503 `PAY_OWNER_UNAVAILABLE` with `retrySameKey: true` (the outcome is unknown; retry with the SAME key, never a new one). A definitive 4xx keeps its status and code and is not retried.
- `PAY_OWNER_PORT_REMOTE=true` (default unset = LOCAL; any other value is a boot error; REMOTE without the owner URL and a 32+ character secret refuses to boot). `PayOwnerPortModule.register({ route: { product, tenantOfBooking, tenantOfPayment } })` then installs the route on the service's PayService instance. `tenantOf*` resolve the owner-side tenant (clinic, or `ph:` / `lab:` partner) from the service's own data; an unplaceable booking or payment is a 404, never a guess.
- Routed methods: `createDepositIntent`, `createOrderIntent` (PHARMACY, LAB), `refund`, `refundOrder`, `refundForBooking`, `releaseForBooking`, `releaseOrder`, `captureOnConfirmation`, `holdForReview`, `intentForBooking`, `getIntent`. Denied with 503 `PAY_OWNER_ROUTE_NOT_AVAILABLE` (served by the owner): `DENIED_METHODS`. A caller transaction does not cross services: a routed refund or release takes effect at the owner when called, keyed, so the caller's retry converges.

## What the owner service must implement (the single Pay owner, not built here)

1. Mount `PayOwnerPortModule.register({})` (LOCAL) on the service that owns the ledger, with `ServicePortsModule`, and set `SEPARATION_PORT_PAY_OWNER_SERVE=true`, `SEPARATION_PORT_SECRET`, `SEPARATION_PORT_ALLOWED_CALLERS` (the callers that may reach money).
2. A durable port state store (`KvPortStateStore` is the default) so a key replays across restarts and instances.
3. A tenant-scoped payout run `PayService.runPayouts({ clinicId })` (the port answers only the caller's payouts of the owner-wide run).
4. PSP webhooks, review decisions, dispute intake, settlement imports and the fake checkout live on the owner only (they are DENIED on the routed service).
5. Bind `product` to the signed caller name if tenants must be provable per caller (today the owner trusts the caller for `tenantRef` and isolates tenants from each other's ids).
6. Policy gates (country policy, route gate, inactive-until-validated activation) stay inside PayService on the owner.

## Rollback
Unset `PAY_OWNER_PORT_REMOTE`: the route is not installed (restart). No schema, no migration, no data change.
