# Sync contract server kit (`@kiorly/platform/sync-contract`, 0.12.0, KUXF CAP-04)

Server half of the revision and idempotency contract v1 that the client package `@kiorly/sync` 0.1.0 follows. Status: BUILT and FIXTURE_TESTED (in-memory adapter, fakes, concurrency harness). No database, no migration, no deployment, no real data. No service implements it yet: until one does, a client must not turn background replay on against it.

## What the kit does
| Piece | Rule |
|---|---|
| Headers | `Idempotency-Key` (16 to 200 characters of `A-Za-z0-9._~:=+-/`, ONE value), `X-Kiorly-Base-Revision` (1 to 200 printable characters, one value), `X-Kiorly-Sync-Contract` (`1`). A repeated or malformed header is refused (400), never merged. |
| Key scope | `(tenantId, principalId, key)`, never global. The caller derives tenant and principal from the authenticated session, never from the request body. |
| Fingerprint | sha256 of method, path (query sorted) and canonical JSON body. Only the hash is stored or compared. The base revision is NOT part of it. |
| Duplicate | Same scope, key and fingerprint: the stored result is returned with `X-Kiorly-Idempotent-Replay: true` and the write does not run, even if the record moved on since. The replay path does not lock or read the record. |
| Reused key | Same key, another fingerprint: 409 `{code: "IDEMPOTENCY_KEY_REUSED"}` (the client rejects it for a person and never retries). |
| Revision | The record is read UNDER A WRITE LOCK in the same transaction. Equal strings apply; a different base is 409 with the envelope (`REVISION_MISMATCH`); a deleted record is `RESOURCE_GONE`; a finalised one `ALREADY_FINAL` whatever the base; an existing record with no base is 428 (a clinical edit always, a non-clinical one unless it opts out with `revisionPolicy: 'optional-non-clinical'`). The product's write must ALSO be conditional on `expectedRevision`; a lost conditional write is returned as a conflict, never an overwrite. |
| Stored | Only an APPLIED write (2xx) is stored. Conflicts, refusals and invalid requests roll the transaction back, so nothing is recorded and a later attempt is evaluated afresh. |
| TTL | Default 90 days. Allowed 30 days (the client parks older operations) to 366 days; anything else throws at construction. An expired record is treated as absent; `purgeExpired(nowMs, limit)` is the retention job. |
| Online-only | An endpoint declared `onlineOnly` (class E: payments, dispensing, prescription sign or send, clinical orders, identity changes, result approval or release) refuses a request carrying the replay marker with 403 `ONLINE_ONLY_ENDPOINT` before it touches any store. A product's own typed refusal (`outcome: 'refused'`, a 4xx other than 401, 408, 409, 412, 425, 428, 429) passes through unchanged and is never stored. |
| Errors and logs | Answers carry `{code}` only (the conflict envelope carries codes, revisions, field NAMES and the optional `serverState` you supplied). Observations (`onOutcome`) carry an outcome enumeration, a replay flag, a code, a 16-hex digest of the scoped key and the clinical flag: no key, body, scope id, resource id or revision. Nothing is logged by the kit. |

## HTTP answers (what `classifyHttpResponse` makes of them)
| Outcome | Status and headers | Client reads |
|---|---|---|
| applied | stored 2xx, `X-Kiorly-Revision`, `X-Kiorly-Idempotent-Replay: true` on a replay | applied |
| conflict | 409, body = envelope `kiorly.sync.conflict/1` | conflict (parked for a person) |
| key reused | 409 `{code: IDEMPOTENCY_KEY_REUSED}` | rejected |
| in flight (a store that cannot block) | 503 + `Retry-After: 1` | retry (never a 409, which would park) |
| base required | 428 `PRECONDITION_REQUIRED` | rejected |
| refused, online-only | the typed 4xx, `{code}` | rejected |
| invalid request | 400 `{code}` | rejected |

## The three ports a product provides (all inside ONE transaction)
```ts
const uow: SyncUnitOfWork<MyTx> = { run: (fn) => prisma.$transaction((t) => fn(makeTx(t))) }; // commit on resolve, rollback on throw, rethrow the SAME error
// MyTx extends SyncTransaction: { idempotency: IdempotencyStore, lockResource(ref): Promise<{revision, final?, state?} | null>, ...the product's own handle }
const writer = createSyncWriter({ unitOfWork: uow });
const out = await writer.apply({ scope: { tenantId, principalId }, headers: req.headers, method: req.method, path: req.originalUrl, body: req.body,
  resource: { type: 'encounter', id }, clinical: true }, async ({ tx, expectedRevision }) => {
    const row = await tx.updateEncounterIfRevision(id, expectedRevision, patch);       // UPDATE ... WHERE id = $1 AND revision = $2
    return row ? { outcome: 'applied', revision: row.revision, body: row.publicView }
               : { outcome: 'conflict', code: 'REVISION_MISMATCH' };
  });
const http = toHttpResponse(out);                                                      // status, headers, body for your framework
```
Rules: the idempotency record, the revision read and the write are one transaction (that is what makes concurrent duplicates safe and what makes a crash before commit leave nothing); the write is conditional on the revision; the unexpected error from your callback is rethrown unchanged (answer 5xx, never put the body in the error); the framework adapter (reading headers, writing the response) stays in each service.

## Recommended table shape (a TEMPLATE; this entry applies no migration)
```sql
CREATE TABLE sync_idempotency (
  tenant_id text NOT NULL, principal_id text NOT NULL, idem_key text NOT NULL,
  fingerprint text NOT NULL, status text NOT NULL CHECK (status IN ('pending','done')),
  result jsonb, expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, principal_id, idem_key));
CREATE INDEX sync_idempotency_expiry ON sync_idempotency (expires_at);
```
- `begin`: `INSERT ... ON CONFLICT DO NOTHING`. Inserted: `new`. Not inserted: select the row `FOR UPDATE` (this BLOCKS behind the first transaction until it commits or rolls back); expired: overwrite and `new`; other fingerprint: `reused`; `done`: `replay` with `result`; `pending` visible to you (no blocking available): `in_flight`.
- `complete`: `UPDATE ... SET status='done', result=$1`. `purgeExpired`: `DELETE ... WHERE expires_at <= $1` in small batches. `result` can hold PHI: the table gets the same protection and retention rules as the record it mirrors.
- `lockResource`: `SELECT revision, final ... FOR UPDATE`.

## Crash analysis
| Crash point | What survives | Next delivery of the same key |
|---|---|---|
| after the write, before the result is recorded | nothing (one transaction, rolled back) | applied once, `replayed: false` |
| during commit | nothing | applied once |
| after commit, before the response reaches the client | the write AND the result | the original result, `replayed: true`, no second write |
A design with the write and the record in DIFFERENT transactions has a window where the write exists without its record: do not build one.

## What the kit deliberately does not do
No framework adapter, no database client, no migration, no flag (the kill switch `kuxf.sync` lives on the client), no user-visible text (the answers are machine codes; wording is the app's, in ar, en, fr and es), no retention scheduler, no cross-instance lock beyond what your database gives. Adoption by a service, the retention job and the real transaction are UNVERIFIED until a service does them against a real database.
