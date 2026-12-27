/**
 * P12-02-6: `OutboxCancelledError` completes a row as DEAD with its reason and burns no failed attempt, in both delivery paths.
 * Synthetic rows only; no database. Red-first: the error class does not exist on the base.
 */
import { OutboxService } from './outbox.service';
import { NonRetryableOutboxError, OutboxCancelledError } from './outbox-retry-policy';

const row = (over: Record<string, unknown> = {}) => ({ id: 'e1', type: 'comms.inbound_relay', aggregateType: 'MessageLog', aggregateId: 'ml1', target: 'PRODUCT:marketplace', payload: {}, attempts: 0, ...over });

function mkOff() {
  const rows: any[] = [row()];
  const updates: any[] = [];
  const prisma: any = {
    outboxEvent: {
      findMany: jest.fn(async () => rows.filter((r) => ['PENDING', 'FAILED'].includes(r.status ?? 'PENDING'))),
      update: jest.fn(async ({ where, data }: any) => { updates.push({ where, data }); const r = rows.find((x) => x.id === where.id); Object.assign(r, data); return r; }),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    $queryRawUnsafe: jest.fn(async () => []),
  };
  return { prisma, rows, updates };
}

describe('OutboxService: cancel is a completion, not a failed attempt (claim mode off)', () => {
  const saved = process.env.OUTBOX_CLAIM_MODE;
  beforeEach(() => { delete process.env.OUTBOX_CLAIM_MODE; });
  afterEach(() => { if (saved === undefined) delete process.env.OUTBOX_CLAIM_MODE; else process.env.OUTBOX_CLAIM_MODE = saved; });

  it('OutboxCancelledError: DEAD with the reason, attempts stays 0, no backoff; counted as dead', async () => {
    const t = mkOff();
    const svc = new OutboxService(t.prisma);
    svc.register('comms.inbound_relay', async () => { throw new OutboxCancelledError('ROUTER_CLAIMED'); });
    await expect(svc.processBatch()).resolves.toMatchObject({ processed: 1, sent: 0, failed: 0, dead: 1 });
    expect(t.updates).toHaveLength(1);
    expect(t.updates[0].data).toMatchObject({ status: 'DEAD', lastError: 'ROUTER_CLAIMED', attempts: 0 });
    expect(Math.abs((t.updates[0].data.nextAttemptAt as Date).getTime() - Date.now())).toBeLessThan(2_000);
  });

  it('a normal failure still increments attempts and backs off; NonRetryableOutboxError still ends DEAD at once', async () => {
    const t = mkOff();
    const svc = new OutboxService(t.prisma);
    svc.register('comms.inbound_relay', async () => { throw new Error('temporary'); });
    await expect(svc.processBatch()).resolves.toMatchObject({ failed: 1, dead: 0 });
    expect(t.updates[0].data).toMatchObject({ status: 'FAILED', attempts: 1 });
    const t2 = mkOff();
    const svc2 = new OutboxService(t2.prisma);
    svc2.register('comms.inbound_relay', async () => { throw new NonRetryableOutboxError('NEVER'); });
    await expect(svc2.processBatch()).resolves.toMatchObject({ dead: 1 });
    expect(t2.updates[0].data).toMatchObject({ status: 'DEAD', lastError: 'NEVER', attempts: 1 });
  });
});

describe('OutboxService: cancel in the lease path (deliverClaimed)', () => {
  it('completes DEAD with ROUTER_CLAIMED, zero backoff, and decrements the attempt the claim incremented', async () => {
    const t = mkOff();
    const rawCalls: any[] = [];
    t.prisma.$queryRawUnsafe = jest.fn(async (sql: string, ...args: any[]) => { rawCalls.push({ sql, args }); return [{ id: 'e1' }]; });
    const svc = new OutboxService(t.prisma);
    svc.register('comms.inbound_relay', async () => { throw new OutboxCancelledError('ROUTER_CLAIMED'); });
    const outcome = await (svc as any).deliverClaimed({ ...row({ attempts: 1 }), attempts: 1 }, 'tok_1');
    expect(outcome).toBe('dead');
    expect(rawCalls).toHaveLength(1);
    expect(rawCalls[0].sql).toContain('UPDATE "OutboxEvent"');
    expect(rawCalls[0].args).toEqual(['e1', 'tok_1', 'DEAD', 'ROUTER_CLAIMED', 0]);
    const dec = (t.prisma.outboxEvent.updateMany as jest.Mock).mock.calls.map((c: any[]) => c[0]);
    expect(dec).toHaveLength(1);
    expect(dec[0]).toMatchObject({ where: { id: 'e1', status: 'DEAD', lastError: 'ROUTER_CLAIMED' }, data: { attempts: { decrement: 1 } } });
  });
});
