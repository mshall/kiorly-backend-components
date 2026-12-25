import type { AuditRow, ClosedFigures, CloseRun, ExceptionRow, PayPeriodStore, PeriodKind, PeriodTx, ReopenRow, StoredPeriod } from './types';

/**
 * PostgreSQL `PayPeriodStore` over a minimal SQL port (works with `pg`, with a Prisma `$queryRawUnsafe` wrapper, or any runner). The tables are in
 * `docs/accounting-period/pay-period-tables.proposal.sql` (a proposal: the Pay schema owner applies it).
 *
 * The lock: `pg_advisory_xact_lock(hashtextextended('period:<ledgerId>', 0))` taken FIRST inside the transaction, so every transition and every guarded posting on one
 * ledger is serialised, and everything read afterwards sees the state after any writer that held the lock before. With `join` the lock is taken inside the CALLER's transaction
 * and held until the caller commits (the guard then covers the posting itself, A-5).
 */
export interface SqlRunner { query(sql: string, params?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }> }
export interface SqlTx extends SqlRunner { commit(): Promise<void>; rollback(): Promise<void> }
export interface SqlConnector { begin(): Promise<SqlTx> }

const n = (v: unknown): number => (v === null || v === undefined ? (v as never) : Number(v));
const nn = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const json = (v: unknown): string => JSON.stringify(v);

export class PgPayPeriodStore implements PayPeriodStore {
  constructor(private readonly db: SqlConnector) {}

  async withLedgerLock<T>(tenantId: string, ledgerId: string, fn: (tx: PeriodTx) => Promise<T>, join?: unknown): Promise<T> {
    const own = join === undefined ? await this.db.begin() : null;
    const runner = (own ?? (join as SqlRunner));
    try {
      await runner.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`period:${ledgerId}`]);
      const out = await fn(this.tx(runner, tenantId));
      await own?.commit();
      return out;
    } catch (e) {
      await own?.rollback().catch(() => undefined);
      throw e;
    }
  }

  async readAudit(ledgerId: string): Promise<AuditRow[]> {
    const c = await this.db.begin();
    try { return (await c.query(`SELECT * FROM "PeriodTransition" WHERE "ledgerId"=$1 ORDER BY "seq"`, [ledgerId])).rows.map(toAudit); } finally { await c.rollback(); }
  }

  private tx(r: SqlRunner, tenantId: string): PeriodTx {
    const one = async <R>(sql: string, p: unknown[], map: (row: Record<string, unknown>) => R): Promise<R | null> => { const x = (await r.query(sql, p)).rows[0]; return x ? map(x) : null; };
    const many = async <R>(sql: string, p: unknown[], map: (row: Record<string, unknown>) => R): Promise<R[]> => (await r.query(sql, p)).rows.map(map);
    return {
      getPeriod: (id) => one(`SELECT * FROM "AccountingPeriod" WHERE "id"=$1 AND "tenantId"=$2`, [id, tenantId], toPeriod),
      listPeriods: (ledgerId, kind?: PeriodKind) => many(`SELECT * FROM "AccountingPeriod" WHERE "tenantId"=$1 AND "ledgerId"=$2 AND ($3::text IS NULL OR "kind"=$3) ORDER BY "startsAtMs"`, [tenantId, ledgerId, kind ?? null], toPeriod),
      insertPeriod: async (p) => { await r.query(`INSERT INTO "AccountingPeriod" ("id","tenantId","ledgerId","kind","label","localStart","localEnd","startsAtMs","endsAtMs","timeZone","calendarVersion","parentPeriodId","state","version","reopenCount","priorLockedState","lockedAtMs","preparerId","createdAtMs") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`, [p.id, tenantId, p.ledgerId, p.kind, p.label, p.localStart, p.localEnd, p.startsAtMs, p.endsAtMs, p.timeZone, p.calendarVersion, p.parentPeriodId, p.state, p.version, p.reopenCount, p.priorLockedState, p.lockedAtMs, p.preparerId, p.createdAtMs]); },
      updatePeriod: async (p, expectedVersion) => (await r.query(`UPDATE "AccountingPeriod" SET "state"=$3,"version"=$4,"reopenCount"=$5,"priorLockedState"=$6,"lockedAtMs"=$7,"preparerId"=$8 WHERE "id"=$1 AND "tenantId"=$2 AND "version"=$9 RETURNING "id"`, [p.id, tenantId, p.state, p.version, p.reopenCount, p.priorLockedState, p.lockedAtMs, p.preparerId, expectedVersion])).rows.length === 1,
      lastAudit: (ledgerId) => one(`SELECT * FROM "PeriodTransition" WHERE "tenantId"=$1 AND "ledgerId"=$2 ORDER BY "seq" DESC LIMIT 1`, [tenantId, ledgerId], toAudit),
      appendAudit: async (a) => { await r.query(`INSERT INTO "PeriodTransition" ("id","tenantId","ledgerId","periodId","seq","kind","event","fromState","toState","code","actorId","actorRole","reason","idempotencyKey","fingerprint","version","meta","atMs","hashPrev","hash") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18,$19,$20)`, [a.id, tenantId, a.ledgerId, a.periodId, a.seq, a.kind, a.event, a.fromState, a.toState, a.code, a.actorId, a.actorRole, a.reason, a.idempotencyKey, a.fingerprint, a.version, json(a.meta), a.atMs, a.hashPrev, a.hash]); },
      findAuditByKey: (periodId, key) => one(`SELECT * FROM "PeriodTransition" WHERE "tenantId"=$1 AND "periodId"=$2 AND "idempotencyKey"=$3 AND "kind"='TRANSITION' ORDER BY "seq" DESC LIMIT 1`, [tenantId, periodId, key], toAudit),
      saveCloseRun: async (c) => { await r.query(`INSERT INTO "PeriodCloseRun" ("id","tenantId","periodId","ledgerId","inputFingerprint","checks","totalsByCurrency","canFinalise","preparedBy","preparedAtMs") VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8,$9,$10)`, [c.id, tenantId, c.periodId, c.ledgerId, c.inputFingerprint, json(c.checks), json(c.totalsByCurrency), c.canFinalise, c.preparedBy, c.preparedAtMs]); },
      latestCloseRun: (periodId) => one(`SELECT * FROM "PeriodCloseRun" WHERE "tenantId"=$1 AND "periodId"=$2 ORDER BY "preparedAtMs" DESC, "id" DESC LIMIT 1`, [tenantId, periodId], toRun),
      saveException: async (e) => { await r.query(`INSERT INTO "PeriodException" ("id","tenantId","closeRunId","periodId","check","currency","amountMinor","justification","acceptedBy","acceptedRole","expiresAtMs") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`, [e.id, tenantId, e.closeRunId, e.periodId, e.check, e.currency, e.amountMinor, e.justification, e.acceptedBy, e.acceptedRole, e.expiresAtMs]); },
      listExceptions: (closeRunId) => many(`SELECT * FROM "PeriodException" WHERE "tenantId"=$1 AND "closeRunId"=$2 ORDER BY "id"`, [tenantId, closeRunId], toException),
      saveClosedFigures: async (f) => { await r.query(`INSERT INTO "PeriodClosedFigures" ("periodId","tenantId","closeVersion","fingerprint","figures","atMs") VALUES ($1,$2,$3,$4,$5::jsonb,$6)`, [f.periodId, tenantId, f.closeVersion, f.fingerprint, json(f.figures), f.atMs]); },
      getClosedFigures: (periodId) => one(`SELECT * FROM "PeriodClosedFigures" WHERE "tenantId"=$1 AND "periodId"=$2 ORDER BY "closeVersion" DESC LIMIT 1`, [tenantId, periodId], toFigures),
      insertReopen: async (q) => { await r.query(`INSERT INTO "PeriodReopenRequest" ("id","tenantId","ledgerId","periodId","periodKind","requesterId","reasonCode","reasonText","scope","windowStartMs","windowEndMs","status","approvals","requiredApprovers","priorLockedState","createdAtMs","approvedAtMs") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,$13::jsonb,$14,$15,$16,$17)`, [q.id, tenantId, q.ledgerId, q.periodId, q.periodKind, q.requesterId, q.reasonCode, q.reasonText, json(q.scope), q.windowStartMs, q.windowEndMs, q.status, json(q.approvals), q.requiredApprovers, q.priorLockedState, q.createdAtMs, q.approvedAtMs]); },
      getReopen: (id) => one(`SELECT * FROM "PeriodReopenRequest" WHERE "id"=$1 AND "tenantId"=$2`, [id, tenantId], toReopen),
      updateReopen: async (q) => { await r.query(`UPDATE "PeriodReopenRequest" SET "status"=$3,"approvals"=$4::jsonb,"approvedAtMs"=$5 WHERE "id"=$1 AND "tenantId"=$2`, [q.id, tenantId, q.status, json(q.approvals), q.approvedAtMs]); },
      activeReopenFor: (periodId) => one(`SELECT * FROM "PeriodReopenRequest" WHERE "tenantId"=$1 AND "periodId"=$2 AND "status" IN ('PENDING','APPROVED') ORDER BY "createdAtMs" DESC, "id" DESC LIMIT 1`, [tenantId, periodId], toReopen),
    };
  }
}

const toPeriod = (x: Record<string, unknown>): StoredPeriod => ({ id: x.id as string, tenantId: x.tenantId as string, ledgerId: x.ledgerId as string, kind: x.kind as StoredPeriod['kind'], label: x.label as string, localStart: x.localStart as string, localEnd: x.localEnd as string, startsAtMs: n(x.startsAtMs), endsAtMs: n(x.endsAtMs), timeZone: x.timeZone as string, calendarVersion: nn(x.calendarVersion), parentPeriodId: (x.parentPeriodId as string) ?? null, state: x.state as StoredPeriod['state'], version: n(x.version), reopenCount: n(x.reopenCount), priorLockedState: (x.priorLockedState as StoredPeriod['priorLockedState']) ?? null, lockedAtMs: nn(x.lockedAtMs), preparerId: (x.preparerId as string) ?? null, createdAtMs: n(x.createdAtMs) });
const toAudit = (x: Record<string, unknown>): AuditRow => ({ id: x.id as string, tenantId: x.tenantId as string, ledgerId: x.ledgerId as string, periodId: (x.periodId as string) ?? null, seq: n(x.seq), kind: x.kind as AuditRow['kind'], event: (x.event as string) ?? null, fromState: (x.fromState as AuditRow['fromState']) ?? null, toState: (x.toState as AuditRow['toState']) ?? null, code: (x.code as string) ?? null, actorId: x.actorId as string, actorRole: (x.actorRole as AuditRow['actorRole']) ?? null, reason: (x.reason as string) ?? null, idempotencyKey: (x.idempotencyKey as string) ?? null, fingerprint: (x.fingerprint as string) ?? null, version: nn(x.version), meta: (x.meta as Record<string, unknown>) ?? {}, atMs: n(x.atMs), hashPrev: x.hashPrev as string, hash: x.hash as string });
const toRun = (x: Record<string, unknown>): CloseRun => ({ id: x.id as string, periodId: x.periodId as string, ledgerId: x.ledgerId as string, inputFingerprint: x.inputFingerprint as string, checks: x.checks, totalsByCurrency: x.totalsByCurrency as CloseRun['totalsByCurrency'], canFinalise: x.canFinalise as boolean, preparedBy: x.preparedBy as string, preparedAtMs: n(x.preparedAtMs) });
const toException = (x: Record<string, unknown>): ExceptionRow => ({ id: x.id as string, closeRunId: x.closeRunId as string, periodId: x.periodId as string, check: x.check as ExceptionRow['check'], currency: x.currency as string, amountMinor: n(x.amountMinor), justification: x.justification as string, acceptedBy: x.acceptedBy as string, acceptedRole: x.acceptedRole as ExceptionRow['acceptedRole'], expiresAtMs: n(x.expiresAtMs) });
const toFigures = (x: Record<string, unknown>): ClosedFigures => ({ periodId: x.periodId as string, closeVersion: n(x.closeVersion), fingerprint: x.fingerprint as string, figures: x.figures as ClosedFigures['figures'], atMs: n(x.atMs) });
const toReopen = (x: Record<string, unknown>): ReopenRow => ({ id: x.id as string, tenantId: x.tenantId as string, ledgerId: x.ledgerId as string, periodId: x.periodId as string, periodKind: x.periodKind as ReopenRow['periodKind'], requesterId: x.requesterId as string, reasonCode: x.reasonCode as string, reasonText: x.reasonText as string, scope: x.scope as ReopenRow['scope'], windowStartMs: n(x.windowStartMs), windowEndMs: n(x.windowEndMs), status: x.status as ReopenRow['status'], approvals: x.approvals as string[], requiredApprovers: n(x.requiredApprovers) as 1 | 2, priorLockedState: x.priorLockedState as ReopenRow['priorLockedState'], createdAtMs: n(x.createdAtMs), approvedAtMs: nn(x.approvedAtMs) });
