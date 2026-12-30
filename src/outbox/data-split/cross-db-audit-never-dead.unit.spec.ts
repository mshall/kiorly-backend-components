/**
 * Q-715 slice 2 (ruling 20261230T0127Z, missed path): BOTH cross-database relay passes (`processXdbOutbox` claim-off and lease) write
 * DEAD themselves. An audit event (`xdb.audit.recorded.v1`) must never become DEAD there either: retryable failures retry with the audit
 * policy's backoff, and the cap / a non-retryable or cancelled failure marks the row QUARANTINED. Non-audit xdb types keep DEAD.
 * Synthetic rows only; no database. Red-first on the slice-1 base.
 */
import { processXdbOutbox } from './cross-db-events';
import { NonRetryableOutboxError, OutboxCancelledError } from '../outbox-retry-policy';
import { AUDIT_OUTBOX_TYPE } from '../outbox-audit-delivery';

const ENV_KEYS = ['OUTBOX_CLAIM_MODE', 'OUTBOX_MAX_ATTEMPTS', 'OUTBOX_JITTER', 'OUTBOX_CLAIM_SCOPE'];
const saved: Record<string, string | undefined> = {};
beforeEach(() => { for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; } });
afterEach(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

const xrow = (type: string, attempts: number, over: Record<string, unknown> = {}) => ({ id: `x-${type}`, type, aggregateType: 'X', aggregateId: 'a', target: 'DB:PLATFORM', payload: { sourceDb: 'MARKETPLACE', targets: ['PLATFORM'], data: {} }, attempts, status: 'PENDING', nextAttemptAt: new Date(0), lastError: null, ...over });

/** Claim-off client: only the two OutboxEvent methods the findMany-then-run pass uses. */
function offClient(rows: any[]) {
  const updates: any[] = [];
  const client: any = {
    outboxEvent: {
      findMany: async ({ where }: any) => rows.filter((r) => ['PENDING', 'FAILED'].includes(r.status) && r.target.startsWith('DB:') && r.nextAttemptAt <= where.nextAttemptAt.lte),
      update: async ({ where, data }: any) => { updates.push({ where, data }); Object.assign(rows.find((r) => r.id === where.id), data); return {}; },
    },
    $queryRawUnsafe: async () => [],
  };
  return { client, rows, updates };
}

/** Lease client: raw SQL routed by statement shape, mirroring the other lease unit tests. */
function leaseClient(claimed: any[], exhausted: any[] = []) {
  const failed: Array<{ id: string; status: string; error: string; backoffMs: number }> = [];
  const sqls: Array<{ sql: string; params: unknown[] }> = [];
  const client: any = {
    $queryRawUnsafe: async (sql: string, ...params: unknown[]) => {
      sqls.push({ sql, params });
      if (/information_schema/.test(sql)) return [{ column_name: 'claimedBy' }, { column_name: 'claimToken' }, { column_name: 'leaseExpiresAt' }];
      if (/SET status = CASE/.test(sql)) return exhausted;
      if (/WITH (due|c) AS/.test(sql)) return claimed.map((r) => ({ ...r, attempts: Number(r.attempts) + 1 }));
      if (/SET status = \$3/.test(sql)) { failed.push({ id: String(params[0]), status: String(params[2]), error: String(params[3]), backoffMs: Number(params[4]) }); return [{ id: String(params[0]) }]; }
      if (/SET status = 'SENT'/.test(sql)) return [{ id: String(params[0]) }];
      if (/leaseExpiresAt" = now\(\)/.test(sql)) return [];
      return [];
    },
  };
  return { client, failed, sqls };
}

describe('Q-715 slice 2: xdb relay claim-off pass — audit events never DEAD', () => {
  it('audit row: seven FAILED retries with backoff, then QUARANTINED at the cap; never DEAD', async () => {
    const rows = [xrow(AUDIT_OUTBOX_TYPE, 0)];
    const { client } = offClient(rows);
    const deliver = async () => { throw new Error('down'); };
    for (let i = 1; i <= 7; i++) {
      rows[0]!.nextAttemptAt = new Date(0);
      await expect(processXdbOutbox(client as never, deliver)).resolves.toMatchObject({ processed: 1, sent: 0, failed: 1, dead: 0 });
      expect(rows[0]).toMatchObject({ status: 'FAILED', attempts: i, lastError: 'down' });
      expect(rows[0]!.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() - 1_000);
    }
    rows[0]!.nextAttemptAt = new Date(0);
    await expect(processXdbOutbox(client as never, deliver)).resolves.toMatchObject({ processed: 1, sent: 0, failed: 0, dead: 1 });
    expect(rows[0]).toMatchObject({ status: 'QUARANTINED', attempts: 8, lastError: 'down' });
    expect(rows[0]!.status).not.toBe('DEAD');
  });

  it('audit non-retryable and cancelled failures quarantine at attempt 1; generic xdb types still DEAD at the cap', async () => {
    for (const err of [new NonRetryableOutboxError('NOPE'), new OutboxCancelledError('STOP')]) {
      const rows = [xrow(AUDIT_OUTBOX_TYPE, 0)];
      const { client } = offClient(rows);
      await expect(processXdbOutbox(client as never, async () => { throw err; })).resolves.toMatchObject({ failed: 0, dead: 1 });
      expect(rows[0]).toMatchObject({ status: 'QUARANTINED', attempts: 1 });
    }
    const generic = [xrow('xdb.thing.changed', 7)];
    const g = offClient(generic);
    await expect(processXdbOutbox(g.client as never, async () => { throw new Error('down'); })).resolves.toMatchObject({ failed: 0, dead: 1 });
    expect(generic[0]).toMatchObject({ status: 'DEAD', attempts: 8 });
  });

  it('a delivered audit row is SENT and never quarantined', async () => {
    const rows = [xrow(AUDIT_OUTBOX_TYPE, 0)];
    const { client } = offClient(rows);
    await expect(processXdbOutbox(client as never, async () => undefined)).resolves.toMatchObject({ processed: 1, sent: 1, failed: 0, dead: 0 });
    expect(rows[0]).toMatchObject({ status: 'SENT', lastError: null });
  });
});

describe('Q-715 slice 2: xdb relay lease pass — audit events never DEAD', () => {
  it('audit retryable failure: fenced completion writes FAILED with the audit backoff', async () => {
    process.env.OUTBOX_CLAIM_MODE = 'lease';
    const t = leaseClient([xrow(AUDIT_OUTBOX_TYPE, 0)]);
    await expect(processXdbOutbox(t.client as never, async () => { throw new Error('down'); })).resolves.toMatchObject({ processed: 1, sent: 0, failed: 1, dead: 0 });
    expect(t.failed[0]).toMatchObject({ status: 'FAILED', error: 'down' });
    expect(t.failed[0]!.backoffMs).toBeGreaterThan(0);
  });

  it('audit at the cap (claim turns 7 → 8): QUARANTINED with zero backoff, counted dead', async () => {
    process.env.OUTBOX_CLAIM_MODE = 'lease';
    const t = leaseClient([xrow(AUDIT_OUTBOX_TYPE, 7)]);
    await expect(processXdbOutbox(t.client as never, async () => { throw new Error('down'); })).resolves.toMatchObject({ processed: 1, sent: 0, failed: 0, dead: 1 });
    expect(t.failed[0]).toMatchObject({ status: 'QUARANTINED', error: 'down', backoffMs: 0 });
    expect(t.failed.every((f) => f.status !== 'DEAD')).toBe(true);
  });

  it('audit non-retryable / cancelled at attempt 1: QUARANTINED; generic xdb row at cap: DEAD (unchanged)', async () => {
    process.env.OUTBOX_CLAIM_MODE = 'lease';
    const a = leaseClient([xrow(AUDIT_OUTBOX_TYPE, 0)]);
    await expect(processXdbOutbox(a.client as never, async () => { throw new NonRetryableOutboxError('NOPE'); })).resolves.toMatchObject({ dead: 1, failed: 0 });
    expect(a.failed[0]).toMatchObject({ status: 'QUARANTINED', backoffMs: 0 });

    const c = leaseClient([xrow(AUDIT_OUTBOX_TYPE, 0)]);
    await expect(processXdbOutbox(c.client as never, async () => { throw new OutboxCancelledError('STOP'); })).resolves.toMatchObject({ dead: 1, failed: 0 });
    expect(c.failed[0]).toMatchObject({ status: 'QUARANTINED', backoffMs: 0 });

    const g = leaseClient([xrow('xdb.thing.changed', 7)]);
    await expect(processXdbOutbox(g.client as never, async () => { throw new Error('down'); })).resolves.toMatchObject({ dead: 1, failed: 0 });
    expect(g.failed[0]).toMatchObject({ status: 'DEAD' });
    expect(g.failed[0]!.backoffMs).toBeGreaterThan(0);
  });

  it('expired lease at the attempt cap: the expiry statement quarantines audit rows; an exhausted audit row counts dead', async () => {
    process.env.OUTBOX_CLAIM_MODE = 'lease';
    const t = leaseClient([], [{ id: 'exp-audit', type: AUDIT_OUTBOX_TYPE, attempts: 8 }]);
    await expect(processXdbOutbox(t.client as never, async () => undefined)).resolves.toMatchObject({ processed: 0, sent: 0, failed: 0, dead: 1 });
    const expire = t.sqls.find((s) => /SET status = CASE/.test(s.sql));
    expect(expire).toBeDefined();
    expect(expire!.sql.replace(/\s+/g, ' ')).toContain(`CASE WHEN type = '${AUDIT_OUTBOX_TYPE}' THEN 'QUARANTINED' ELSE 'DEAD' END`);
  });
});
