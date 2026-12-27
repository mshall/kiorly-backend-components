import { OutboxService } from './outbox.service';
import { NonRetryableOutboxError, clearOutboxRetryPoliciesForTest, registerOutboxRetryPolicy } from './outbox-retry-policy';

const ENV_KEYS = ['OUTBOX_CLAIM_MODE', 'OUTBOX_JITTER', 'OUTBOX_MAX_ATTEMPTS', 'OUTBOX_CLAIM_SCOPE'];
const saved: Record<string, string | undefined> = {};
beforeEach(() => { for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; } });
afterEach(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } clearOutboxRetryPoliciesForTest(); });

const row = (type: string, attempts: number) => ({ id: `r-${type}`, type, aggregateType: 'X', aggregateId: 'a', target: 'INTERNAL', payload: {}, attempts });

/** Off mode (the default path): findMany then update. */
function offPrisma(r: ReturnType<typeof row>) {
  const updates: any[] = [];
  const prisma: any = {
    outboxEvent: { findMany: async () => [r], update: async (a: any) => { updates.push(a); return {}; } },
    $queryRawUnsafe: async () => [],
  };
  return { prisma, updates };
}

/** Lease mode: raw SQL routed by statement text; the claim answers with the row at attempts + 1, as the real UPDATE does. */
function leasePrisma(r: ReturnType<typeof row>) {
  const failed: Array<{ dead: boolean; error: string; backoffMs: number }> = [];
  const sent: string[] = [];
  const claims: unknown[][] = [];
  const prisma: any = {
    $queryRawUnsafe: async (sql: string, ...params: unknown[]) => {
      if (/information_schema/.test(sql)) return [{ column_name: 'claimedBy' }, { column_name: 'claimToken' }, { column_name: 'leaseExpiresAt' }];
      if (/UPDATE "OutboxEvent"\s+SET status = 'DEAD'/.test(sql)) return [];
      if (/WITH (due|c) AS/.test(sql)) { claims.push(params); return [{ ...r, attempts: r.attempts + 1 }]; }
      if (/SET status = \$3/.test(sql)) { failed.push({ dead: params[2] === 'DEAD', error: String(params[3]), backoffMs: Number(params[4]) }); return [{ id: r.id }]; }
      if (/SET status = 'SENT'/.test(sql)) { sent.push(String(params[0])); return [{ id: r.id }]; }
      if (/leaseExpiresAt" = now\(\)/.test(sql)) return [];
      return [];
    },
  };
  return { prisma, failed, sent, claims };
}

describe('NonRetryableOutboxError: stale = DEAD at once, in BOTH delivery paths', () => {
  it('off path (deliverOne): DEAD on the first attempt, no further attempt burned, count-only error text', async () => {
    const { prisma, updates } = offPrisma(row('t.stale', 0));
    const svc = new OutboxService(prisma);
    svc.register('t.stale', async () => { throw new NonRetryableOutboxError('DIRECT_SEND_STALE'); });
    const r = await svc.processBatch();
    expect(r).toMatchObject({ processed: 1, dead: 1, failed: 0, sent: 0 });
    expect(updates[0].data).toMatchObject({ status: 'DEAD', attempts: 1, lastError: 'DIRECT_SEND_STALE' });
  });

  it('off path: an ordinary error on attempt 1 is still FAILED and retried (default behaviour unchanged)', async () => {
    const { prisma, updates } = offPrisma(row('t.plain', 0));
    const svc = new OutboxService(prisma);
    svc.register('t.plain', async () => { throw new Error('boom'); });
    expect(await svc.processBatch()).toMatchObject({ failed: 1, dead: 0 });
    expect(updates[0].data.status).toBe('FAILED');
  });

  it('lease path (deliverClaimed): DEAD at once, with the fenced completion marking it DEAD', async () => {
    process.env.OUTBOX_CLAIM_MODE = 'lease';
    const { prisma, failed } = leasePrisma(row('t.stale', 0));
    const svc = new OutboxService(prisma);
    svc.register('t.stale', async () => { throw new NonRetryableOutboxError('DIRECT_SEND_STALE'); });
    const r = await svc.processBatch();
    expect(r).toMatchObject({ processed: 1, dead: 1, failed: 0, sent: 0 });
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ dead: true, error: 'DIRECT_SEND_STALE' });
  });

  it('lease path: an ordinary error on attempt 1 is FAILED with a backoff', async () => {
    process.env.OUTBOX_CLAIM_MODE = 'lease';
    process.env.OUTBOX_JITTER = 'off';
    const { prisma, failed } = leasePrisma(row('t.plain', 0));
    const svc = new OutboxService(prisma);
    svc.register('t.plain', async () => { throw new Error('boom'); });
    expect(await svc.processBatch()).toMatchObject({ failed: 1, dead: 0 });
    expect(failed[0]).toMatchObject({ dead: false, backoffMs: 2000 });
  });

  it('ops replay of a stale row (lease path) ends DEAD again and never loops', async () => {
    process.env.OUTBOX_CLAIM_MODE = 'lease';
    const { prisma, failed } = leasePrisma(row('t.stale', 0));
    prisma.outboxEvent = { findUnique: async () => ({ id: 'r-t.stale' }), findUniqueOrThrow: async () => ({ id: 'r-t.stale', status: 'DEAD' }) };
    const svc = new OutboxService(prisma);
    svc.register('t.stale', async () => { throw new NonRetryableOutboxError('DIRECT_SEND_STALE'); });
    await svc.replay('r-t.stale');
    expect(failed[0]).toMatchObject({ dead: true });
  });
});

describe('the per-type cap is honoured by both delivery paths (and a mutation to another type turns it red)', () => {
  it('off path: attempt 8 kills a default type but not a type with cap 18', async () => {
    registerOutboxRetryPolicy('t.tier', { attemptCap: 18, backoffCapMs: 300_000 });
    for (const [type, dead] of [['t.default', true], ['t.tier', false]] as const) {
      const { prisma, updates } = offPrisma(row(type, 7)); // this is the 8th attempt
      const svc = new OutboxService(prisma);
      svc.register(type, async () => { throw new Error('down'); });
      await svc.processBatch();
      expect(updates[0].data.status).toBe(dead ? 'DEAD' : 'FAILED');
    }
  });

  it('off path: the retry delay of a tier uses its own backoff cap; a default type stays at 300 s', async () => {
    registerOutboxRetryPolicy('t.tier', { attemptCap: 49, backoffCapMs: 1_800_000 });
    const t0 = Date.now();
    const a = offPrisma(row('t.tier', 11)); // attempt 12: 2^12 s = 4096 s, capped at 1800 s
    const sa = new OutboxService(a.prisma); sa.register('t.tier', async () => { throw new Error('down'); }); await sa.processBatch();
    expect(a.updates[0].data.nextAttemptAt.getTime() - t0).toBeGreaterThanOrEqual(1_800_000 - 50);
    expect(a.updates[0].data.nextAttemptAt.getTime() - t0).toBeLessThan(1_800_000 + 5_000);
    const b = offPrisma(row('t.default', 11));
    const sb = new OutboxService(b.prisma); sb.register('t.default', async () => { throw new Error('down'); }); await sb.processBatch();
    expect(b.updates[0].data.nextAttemptAt.getTime() - t0).toBeLessThan(300_000 + 5_000);
  });

  it('lease path: attempt 8 is DEAD for a default type, FAILED for cap 18', async () => {
    process.env.OUTBOX_CLAIM_MODE = 'lease';
    registerOutboxRetryPolicy('t.tier', { attemptCap: 18, backoffCapMs: 300_000 });
    for (const [type, dead] of [['t.default', true], ['t.tier', false]] as const) {
      const { prisma, failed } = leasePrisma(row(type, 7));
      const svc = new OutboxService(prisma);
      svc.register(type, async () => { throw new Error('down'); });
      await svc.processBatch();
      expect(failed[0]!.dead).toBe(dead);
    }
  });

  it('lease path: the claim carries the per-type caps for the registered types', async () => {
    process.env.OUTBOX_CLAIM_MODE = 'lease';
    registerOutboxRetryPolicy('t.tier', { attemptCap: 18, backoffCapMs: 300_000 });
    const { prisma, claims } = leasePrisma(row('t.tier', 0));
    const svc = new OutboxService(prisma);
    svc.register('t.tier', async () => undefined);
    await svc.processBatch();
    expect(claims[0]).toEqual(expect.arrayContaining([['t.tier'], ['18']]));
  });
});
