# Kiorly Pay recovery and holds posting layer (U2)

Design: Clinic `_docs/architecture-hardening/KIORLY_PAY_RECOVERY_AND_HOLDS_DESIGN.md` (unit U2). Pure rules live in `@kiorly/pay-contract` 2.3.0 (`./recovery`, `./holds`); this layer turns an accepted decision into balanced, idempotent `LedgerTx` rows.

## Use
```ts
import { RecoveryLedgerService, inRecoveryTransaction } from '@kiorly/platform/pay/recovery/recovery-public';
const svc = new RecoveryLedgerService({ policy });          // policy: PayPolicyPort (U3 supplies the validated source)
await inRecoveryTransaction(prisma, (tx) => svc.fundRefundAfterPayout(tx, { claimId, providerId, input }), outbox);
```
Every method takes a `RecoveryLedgerTx` that is already inside ONE database transaction; the caller owns commit and rollback. Methods return a status (`POSTED`, `REPLAY`, `INACTIVE`, `NOT_ELIGIBLE`, `REFUSED`, ...) and throw `RecoveryLedgerError` (a stable `code`) when the ledger itself would be violated; a throw rolls the whole transaction back, events included.

## Rules it enforces
- One balanced transaction per step, key from the U1 key functions; the same key with different content is `KEY_CONFLICT`; the same key and content is `REPLAY`.
- Integer minor units, one currency per transaction, one provider per transaction, amounts at most 2147483647 (the ledger column is 32 bit).
- Flow allowlist (`FLOWS`): hold effects only reach PAYABLE, PROVIDER_RECEIVABLE or LEGAL_DISPOSITION; nothing goes to a platform revenue account except the commission reversal of a refund.
- A provider account (payable, reserve, hold, in transit, receivable, disposition) never goes negative; the receivable is debit-normal.
- Posted rows are never changed; a correction is `reverse(originalKey)` under `reversal:<key>`.
- Payout claims and hold placement take the same advisory lock per provider and currency.
- INACTIVE while any parameter the operation needs is not validated for the country (fail closed).

## Database
No table is added. The proposed guard `migrations/20271231500000_pay_recovery_guards.sql` is for the Pay schema owner. Tests: `npm run test:pay-db` with `PAY_TEST_ADMIN_URL` pointing at a disposable PostgreSQL.
