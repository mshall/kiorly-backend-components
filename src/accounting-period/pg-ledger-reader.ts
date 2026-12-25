import type { LedgerRef, LedgerWindow, PayLedgerReader } from './types';
import type { SqlRunner } from './pg-store';

/**
 * Reads the Kiorly Pay ledger (`LedgerTx` and `LedgerEntry`, the append-only double-entry tables of `pay-ledger.ts`) for ONE provider (`LedgerTx.clinicId`) over a half-open
 * window of transaction times. READ ONLY: this file never posts, updates or deletes, and it never touches another provider's rows (the provider id is a bound parameter in
 * every statement). Prisma stores `DateTime` as a UTC timestamp without zone, so the instants are converted `AT TIME ZONE 'UTC'` and the session zone never matters. A transaction is dated by `LedgerTx.createdAt`; `lateTx` are transactions dated inside the window whose ENTRIES were created after the period lock
 * (`LedgerEntry.createdAt`): the only way to date a posting into a closed window is an explicit backdated `createdAt`. Integers are summed in SQL as BIGINT and parsed as safe integers; a value beyond the safe range is refused rather than rounded.
 */
const int = (v: unknown): number => { const x = Number(v ?? 0); if (!Number.isSafeInteger(x)) throw new RangeError('LEDGER_AMOUNT_NOT_SAFE_INTEGER'); return x; };

export class PgPayLedgerReader implements PayLedgerReader {
  constructor(private readonly db: SqlRunner) {}

  async window(ref: LedgerRef, startsAtMs: number, endsAtMs: number, lockedAtMs: number | null): Promise<LedgerWindow> {
    const p = [ref.providerId, startsAtMs, endsAtMs];
    const base = `FROM "LedgerTx" t JOIN "LedgerEntry" e ON e."txId" = t."id" WHERE t."clinicId" = $1 AND t."createdAt" >= (to_timestamp($2::double precision / 1000.0) AT TIME ZONE 'UTC') AND t."createdAt" < (to_timestamp($3::double precision / 1000.0) AT TIME ZONE 'UTC')`;
    const accounts = await this.db.query(`SELECT e."account" AS account, e."currency" AS currency, SUM(e."debitMinor")::text AS debit, SUM(e."creditMinor")::text AS credit, COUNT(*)::text AS n ${base} GROUP BY e."account", e."currency"`, p);
    const tx = await this.db.query(`SELECT COUNT(DISTINCT t."id")::text AS n, MAX(t."id") AS max_id ${base}`, p);
    const unbalanced = await this.db.query(`SELECT t."id" AS id, e."currency" AS currency, (SUM(e."debitMinor") - SUM(e."creditMinor"))::text AS diff ${base} GROUP BY t."id", e."currency" HAVING SUM(e."debitMinor") <> SUM(e."creditMinor")`, p);
    const mixed = await this.db.query(`SELECT t."id" AS id ${base} GROUP BY t."id" HAVING COUNT(DISTINCT e."currency") > 1`, p);
    const late = lockedAtMs === null ? { rows: [] as Array<Record<string, unknown>> } : await this.db.query(`SELECT t."id" AS id, e."currency" AS currency, SUM(e."debitMinor")::text AS value ${base} AND e."createdAt" > (to_timestamp($4::double precision / 1000.0) AT TIME ZONE 'UTC') GROUP BY t."id", e."currency"`, [...p, lockedAtMs]);
    return {
      accounts: accounts.rows.map((r) => ({ account: r.account as string, currency: r.currency as string, debitMinor: int(r.debit), creditMinor: int(r.credit), entryCount: int(r.n) })),
      txCount: int(tx.rows[0]?.n), maxTxId: (tx.rows[0]?.max_id as string) ?? null,
      unbalancedTx: unbalanced.rows.map((r) => ({ txId: r.id as string, currency: r.currency as string, differenceMinor: int(r.diff) })),
      mixedCurrencyTx: mixed.rows.map((r) => r.id as string),
      lateTx: late.rows.map((r) => ({ txId: r.id as string, currency: r.currency as string, valueMinor: int(r.value) })),
    };
  }
}
