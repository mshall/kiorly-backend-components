/**
 * Q-715 slice 2 (AH-C2-P12-19-AUDIT-DEAD, ruling 20261230T0127Z): audit events are NEVER DEAD. Every outbox writer marks an audit row
 * `QUARANTINED` instead of `DEAD` at the attempt cap / on a non-retryable or cancelled failure; retryable failures retry with the audit policy's
 * capped jitter backoff. Seal/drain count QUARANTINED inside the dead bucket; ops replay resets QUARANTINED; every DEAD count/list includes it.
 * Non-audit types keep their exact previous behaviour. Synthetic data only; no DB, no network.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { OutboxService } from './outbox.service';
import { NonRetryableOutboxError, OutboxCancelledError } from './outbox-retry-policy';
import { AUDIT_OUTBOX_TYPE, OUTBOX_DEAD_STATUSES } from './outbox-audit-delivery';
import { expireExhaustedOutboxLeases } from './outbox-claim';
import { auditPendingBefore, drainVerdict } from '../audit-outbox/audit-drain-watermark';
import { auditDrainState } from './audit-chain/audit-chain-drain';

const ENV_KEYS = ['OUTBOX_CLAIM_MODE', 'OUTBOX_MAX_ATTEMPTS', 'OUTBOX_JITTER'];
const saved: Record<string, string | undefined> = {};
beforeEach(() => { for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; } });
afterEach(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

const row = (type: string, attempts: number, over: Record<string, unknown> = {}) => ({ id: `r-${type}`, type, aggregateType: 'X', aggregateId: 'a', target: 'DB:PLATFORM', payload: {}, attempts, status: 'PENDING', nextAttemptAt: new Date(0), ...over });

function mkOff(row0: Record<string, unknown>) {
  const rows: any[] = [row0];
  const updates: any[] = [];
  const prisma: any = {
    outboxEvent: {
      findMany: jest.fn(async () => rows.filter((r) => ['PENDING', 'FAILED'].includes(r.status ?? 'PENDING'))),
      update: jest.fn(async ({ where, data }: any) => { updates.push({ where, data }); const r = rows.find((x) => x.id === where.id); Object.assign(r, data); return r; }),
      updateMany: jest.fn(async () => ({ count: 1 })),
      findUnique: jest.fn(async ({ where }: any) => rows.find((x) => x.id === where.id) ?? null),
      findUniqueOrThrow: jest.fn(async ({ where }: any) => { const r = rows.find((x) => x.id === where.id); if (!r) throw new Error('not found'); return r; }),
      count: jest.fn(async () => 0),
      findFirst: jest.fn(async () => null),
    },
    $queryRawUnsafe: jest.fn(async () => []),
  };
  return { prisma, rows, updates };
}

function mkLease(claimed: Array<Record<string, unknown>>, exhausted: Array<Record<string, unknown>> = []) {
  const failed: Array<{ id: string; status: string; error: string; backoffMs: number }> = [];
  const sent: string[] = [];
  const sqls: Array<{ sql: string; params: unknown[] }> = [];
  const prisma: any = {
    outboxEvent: { updateMany: jest.fn(async () => ({ count: 1 })), update: jest.fn(async () => ({})), count: jest.fn(async () => 0), findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []), findUnique: jest.fn(async () => null), findUniqueOrThrow: jest.fn(async () => null) },
    $queryRawUnsafe: async (sql: string, ...params: unknown[]) => {
      sqls.push({ sql, params });
      if (/information_schema/.test(sql)) return [{ column_name: 'claimedBy' }, { column_name: 'claimToken' }, { column_name: 'leaseExpiresAt' }];
      if (/SET status = CASE/.test(sql)) return exhausted;
      if (/WITH (due|c) AS/.test(sql)) return claimed.map((r) => ({ ...r, attempts: Number(r.attempts) + 1 }));
      if (/SET status = \$3/.test(sql)) { failed.push({ id: String(params[0]), status: String(params[2]), error: String(params[3]), backoffMs: Number(params[4]) }); return [{ id: String(params[0]) }]; }
      if (/SET status = 'SENT'/.test(sql)) { sent.push(String(params[0])); return [{ id: String(params[0]) }]; }
      if (/leaseExpiresAt" = now\(\)/.test(sql)) return [];
      return [];
    },
  };
  return { prisma, failed, sent, sqls };
}

const nearestMs = (d: Date, now: number) => Math.abs(d.getTime() - now);

describe('Q-715 slice 2: OutboxService claim-mode-off — audit events never DEAD', () => {
  it('audit retryable failure below the cap: FAILED with backoff, counted failed (never DEAD)', async () => {
    const t = mkOff(row(AUDIT_OUTBOX_TYPE, 0));
    const svc = new OutboxService(t.prisma);
    svc.register(AUDIT_OUTBOX_TYPE, async () => { throw new Error('down'); });
    const before = Date.now();
    await expect(svc.processBatch()).resolves.toEqual({ processed: 1, sent: 0, failed: 1, dead: 0 });
    expect(t.updates).toHaveLength(1);
    expect(t.updates[0].data).toMatchObject({ status: 'FAILED', attempts: 1, lastError: 'down' });
    expect((t.updates[0].data.nextAttemptAt as Date).getTime()).toBeGreaterThanOrEqual(before);
    expect(JSON.stringify(t.updates)).not.toContain('DEAD');
  });

  it('audit at the attempt cap (8): QUARANTINED, attempts 8, counted dead, no backoff — never DEAD', async () => {
    const t = mkOff(row(AUDIT_OUTBOX_TYPE, 7));
    const svc = new OutboxService(t.prisma);
    svc.register(AUDIT_OUTBOX_TYPE, async () => { throw new Error('down'); });
    const before = Date.now();
    await expect(svc.processBatch()).resolves.toEqual({ processed: 1, sent: 0, failed: 0, dead: 1 });
    expect(t.updates[0].data).toMatchObject({ status: 'QUARANTINED', attempts: 8, lastError: 'down' });
    expect(nearestMs(t.updates[0].data.nextAttemptAt as Date, before)).toBeLessThan(2_000);
    expect(t.updates[0].data.status).not.toBe('DEAD');
  });

  it('audit non-retryable and cancelled failures quarantine at once (attempts 1), never DEAD', async () => {
    for (const err of [new NonRetryableOutboxError('NOPE'), new OutboxCancelledError('STOP')]) {
      const t = mkOff(row(AUDIT_OUTBOX_TYPE, 0));
      const svc = new OutboxService(t.prisma);
      svc.register(AUDIT_OUTBOX_TYPE, async () => { throw err; });
      await expect(svc.processBatch()).resolves.toEqual({ processed: 1, sent: 0, failed: 0, dead: 1 });
      expect(t.updates[0].data).toMatchObject({ status: 'QUARANTINED', attempts: 1 });
      expect(t.updates[0].data.status).not.toBe('DEAD');
    }
  });

  it('non-audit types keep the exact previous rule: plain failure below cap FAILED, at cap / non-retryable / cancelled DEAD', async () => {
    const plain = mkOff(row('order.created', 0));
    const s1 = new OutboxService(plain.prisma); s1.register('order.created', async () => { throw new Error('down'); });
    await expect(s1.processBatch()).resolves.toEqual({ processed: 1, sent: 0, failed: 1, dead: 0 });
    expect(plain.updates[0].data).toMatchObject({ status: 'FAILED', attempts: 1 });

    const cap = mkOff(row('order.created', 7));
    const s2 = new OutboxService(cap.prisma); s2.register('order.created', async () => { throw new Error('down'); });
    await expect(s2.processBatch()).resolves.toEqual({ processed: 1, sent: 0, failed: 0, dead: 1 });
    expect(cap.updates[0].data).toMatchObject({ status: 'DEAD', attempts: 8 });

    const nr = mkOff(row('order.created', 0));
    const s3 = new OutboxService(nr.prisma); s3.register('order.created', async () => { throw new NonRetryableOutboxError('NOPE'); });
    await expect(s3.processBatch()).resolves.toEqual({ processed: 1, sent: 0, failed: 0, dead: 1 });
    expect(nr.updates[0].data).toMatchObject({ status: 'DEAD', attempts: 1 });
  });
});

describe('Q-715 slice 2: OutboxService lease mode — audit events never DEAD', () => {
  it('audit retryable failure: fenced completion writes FAILED with the audit backoff; counted failed', async () => {
    process.env.OUTBOX_CLAIM_MODE = 'lease';
    const t = mkLease([row(AUDIT_OUTBOX_TYPE, 0)]);
    const svc = new OutboxService(t.prisma);
    svc.register(AUDIT_OUTBOX_TYPE, async () => { throw new Error('down'); });
    await expect(svc.processBatch()).resolves.toMatchObject({ processed: 1, sent: 0, failed: 1, dead: 0 });
    expect(t.failed).toHaveLength(1);
    expect(t.failed[0]).toMatchObject({ status: 'FAILED', error: 'down' });
    expect(t.failed[0]!.backoffMs).toBeGreaterThan(0);
    expect(t.failed.every((f) => f.status !== 'DEAD')).toBe(true);
  });

  it('audit at the cap (claim turns 7 → 8): QUARANTINED with zero backoff, counted dead, no attempt decrement', async () => {
    process.env.OUTBOX_CLAIM_MODE = 'lease';
    const t = mkLease([row(AUDIT_OUTBOX_TYPE, 7)]);
    const svc = new OutboxService(t.prisma);
    svc.register(AUDIT_OUTBOX_TYPE, async () => { throw new Error('down'); });
    await expect(svc.processBatch()).resolves.toMatchObject({ processed: 1, sent: 0, failed: 0, dead: 1 });
    expect(t.failed[0]).toMatchObject({ status: 'QUARANTINED', error: 'down', backoffMs: 0 });
    expect(t.prisma.outboxEvent.updateMany).not.toHaveBeenCalled();
  });

  it('audit non-retryable at attempt 1: QUARANTINED (not DEAD); non-audit at cap: DEAD (unchanged)', async () => {
    process.env.OUTBOX_CLAIM_MODE = 'lease';
    const a = mkLease([row(AUDIT_OUTBOX_TYPE, 0)]);
    const sa = new OutboxService(a.prisma); sa.register(AUDIT_OUTBOX_TYPE, async () => { throw new NonRetryableOutboxError('NOPE'); });
    await expect(sa.processBatch()).resolves.toMatchObject({ dead: 1, failed: 0 });
    expect(a.failed[0]).toMatchObject({ status: 'QUARANTINED', backoffMs: 0 });

    const g = mkLease([row('order.created', 7)]);
    const sg = new OutboxService(g.prisma); sg.register('order.created', async () => { throw new Error('down'); });
    await expect(sg.processBatch()).resolves.toMatchObject({ dead: 1, failed: 0 });
    expect(g.failed[0]).toMatchObject({ status: 'DEAD' });
    expect(g.failed[0]!.backoffMs).toBeGreaterThan(0);
  });

  it('exhausted lease at the attempt cap: the expiry statement quarantines audit rows and keeps DEAD for other types', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const client = { $queryRawUnsafe: async (sql: string, ...params: unknown[]) => { calls.push({ sql, params }); return []; } };
    await expireExhaustedOutboxLeases(client as never, 8);
    expect(calls[0]!.params).toEqual([8]); // no extra bound parameters: the audit type is the shared literal
    const sql = calls[0]!.sql.replace(/\s+/g, ' ');
    expect(sql).toContain(`CASE WHEN type = '${AUDIT_OUTBOX_TYPE}' THEN 'QUARANTINED' ELSE 'DEAD' END`);
    expect(sql).toContain("status IN ('PENDING','FAILED')");
    // generic expiry statement behaviour (params with per-type caps) is unchanged
    const capped = { $queryRawUnsafe: async (sql: string, ...params: unknown[]) => { calls.push({ sql, params }); return []; } };
    await expireExhaustedOutboxLeases(capped as never, { fallback: 8, byType: { a: 18 } }, 'all', ['a', 'b']);
    expect(calls[1]!.params).toEqual([8, ['a'], ['18'], ['a', 'b']]);
    expect(calls[1]!.sql.replace(/\s+/g, ' ')).toContain(`CASE WHEN type = '${AUDIT_OUTBOX_TYPE}' THEN 'QUARANTINED' ELSE 'DEAD' END`);
  });

  it('the lease batch counts an expired audit row as dead/quarantined without claiming it', async () => {
    process.env.OUTBOX_CLAIM_MODE = 'lease';
    const t = mkLease([], [{ id: 'exp-audit', type: AUDIT_OUTBOX_TYPE, attempts: 8 }]);
    const svc = new OutboxService(t.prisma);
    await expect(svc.processBatch()).resolves.toEqual({ processed: 0, sent: 0, failed: 0, dead: 1 });
    expect(t.sqls.some((s) => /SET status = CASE/.test(s.sql))).toBe(true);
  });
});

describe('Q-715 slice 2: visibility — QUARANTINED is visible wherever DEAD is counted or listed', () => {
  it('OutboxService.list: status DEAD includes QUARANTINED; QUARANTINED exact; other statuses unchanged', async () => {
    const args: any[] = [];
    const prisma: any = { outboxEvent: { findMany: jest.fn(async (a: any) => { args.push(a); return []; }) } };
    const svc = new OutboxService(prisma);
    await svc.list({ status: 'DEAD' });
    expect(args[0]).toEqual({ where: { status: { in: ['DEAD', 'QUARANTINED'] } }, orderBy: { createdAt: 'desc' }, take: 50 });
    await svc.list({ status: 'QUARANTINED' });
    expect(args[1].where).toEqual({ status: 'QUARANTINED' });
    await svc.list({ status: 'FAILED', type: AUDIT_OUTBOX_TYPE });
    expect(args[2].where).toEqual({ status: 'FAILED', type: AUDIT_OUTBOX_TYPE });
    await svc.list({});
    expect(args[3].where).toEqual({});
  });

  it('OutboxService.stats: the dead count includes QUARANTINED (one count, no invisible rows)', async () => {
    const wheres: any[] = [];
    const prisma: any = {
      outboxEvent: {
        count: jest.fn(async (a: any) => { wheres.push(a.where); if (JSON.stringify(a.where).includes('QUARANTINED')) return 7; if (a.where.status === 'PENDING') return 2; if (a.where.status === 'FAILED') return 1; return 0; }),
        findFirst: jest.fn(async () => null),
      },
      $queryRawUnsafe: jest.fn(async () => []),
    };
    const svc = new OutboxService(prisma);
    const s = await svc.stats();
    expect(s).toMatchObject({ pending: 2, failed: 1, dead: 7 });
    expect(wheres).toContainEqual({ status: { in: [...OUTBOX_DEAD_STATUSES].sort() } });
  });

  it('OutboxService.replay resets a QUARANTINED row to PENDING and delivers it (ops replay includes quarantined)', async () => {
    const t = mkOff(row(AUDIT_OUTBOX_TYPE, 8, { status: 'QUARANTINED' }));
    const svc = new OutboxService(t.prisma);
    svc.register(AUDIT_OUTBOX_TYPE, async () => undefined);
    const r = await svc.replay('r-' + AUDIT_OUTBOX_TYPE);
    expect(r).toEqual({ ok: true, status: 'SENT' });
    expect(t.updates[0].data).toMatchObject({ status: 'PENDING', attempts: 0 });
  });

  it('ops outbox readers and the DTO include QUARANTINED (source guard: no DEAD-only outbox query left)', () => {
    const api = resolve(__dirname, '..');
    const readers = ['ops/ops-queue-board.service.ts', 'ops/internal-dashboards.service.ts', 'ops/executive-dashboard.service.ts', 'enterprise-ops/enterprise-ops.service.ts'];
    for (const f of readers) {
      const text = readFileSync(resolve(api, f), 'utf8');
      const lines = text.split('\n');
      expect(lines.filter((l) => /outboxEvent/.test(l) && /status:\s*'DEAD'/.test(l))).toEqual([]);
      expect(text).toMatch(/QUARANTINED|OUTBOX_DEAD_STATUSES/);
    }
    const dto = readFileSync(resolve(api, 'ops/ops.dto.ts'), 'utf8');
    expect(dto).toMatch(/enum: \['PENDING', 'SENT', 'FAILED', 'DEAD', 'QUARANTINED'\]/);
  });
});

describe('Q-715 slice 2: drain/seal — QUARANTINED is counted in the dead bucket and blocks a complete day seal', () => {
  it('auditPendingBefore counts QUARANTINED as dead and a non-zero pending refuses the seal', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const client = { $queryRawUnsafe: async (sql: string, ...params: unknown[]) => { calls.push({ sql, params }); return [{ pending: 2, dead: 1, oldest: null }]; } };
    const st = await auditPendingBefore(client as never, new Date('2027-03-11T00:00:00.000Z'));
    expect(st).toEqual({ pending: 2, dead: 1, oldest: null });
    expect(calls[0]!.sql.replace(/\s+/g, ' ')).toMatch(/status" IN \('DEAD', 'QUARANTINED'\)/);
    expect(drainVerdict(st)).toBe('PENDING_DRAIN');
  });

  it('auditDrainState counts QUARANTINED as dead and keeps the { pending, dead, oldest } shape (no new field)', async () => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const client = { $queryRawUnsafe: async (sql: string, ...params: unknown[]) => { calls.push({ sql, params }); return [{ pending: 1, dead: 1, oldest: '2027-03-10T10:00:00.000Z' }]; } };
    const st = await auditDrainState(client as never);
    expect(st).toEqual({ pending: 1, dead: 1, oldest: '2027-03-10T10:00:00.000Z' });
    expect(Object.keys(st).sort()).toEqual(['dead', 'oldest', 'pending']);
    expect(calls[0]!.sql.replace(/\s+/g, ' ')).toMatch(/status" IN \('DEAD', 'QUARANTINED'\)/);
  });
});
