import { CrossDbEvents, consumeOnce, decodeTargets, encodeTargets, processXdbOutbox } from './cross-db-events';
import { DataClients, SplitClient } from '../../prisma/data-split/data-clients';
import { resolveDataSplit } from '../../prisma/data-split/data-split-config';
import { ReplicaService, REPLICA_EVENT } from './replica';
import { MODEL_DATABASE } from '../../common/consumer-inputs';
import path from 'node:path';
import { configureConsumerInputs } from '../../common/consumer-inputs';
configureConsumerInputs(path.join(__dirname, '..', '..', '..', 'test-fixtures', 'consumer-inputs'));

/** In-memory stand-in for one database: the three tables the transport uses, with rollback on a throwing transaction. */
class FakeDb {
  inbox = new Map<string, any>();
  replica = new Map<string, any>();
  outbox: any[] = [];
  inboxEvent = {
    createMany: async ({ data, skipDuplicates }: any) => {
      let count = 0;
      for (const d of data) { const k = `${d.consumer}|${d.eventId}`; if (this.inbox.has(k)) { if (!skipDuplicates) throw new Error('dup'); continue; } this.inbox.set(k, { ...d, status: 'RECEIVED' }); count++; }
      return { count };
    },
    update: async ({ where, data }: any) => { const k = `${where.consumer_eventId.consumer}|${where.consumer_eventId.eventId}`; Object.assign(this.inbox.get(k), data); },
  };
  replicaRecord = {
    createMany: async ({ data }: any) => { let count = 0; for (const d of data) { const k = `${d.model}|${d.recordId}`; if (!this.replica.has(k)) { this.replica.set(k, { ...d }); count++; } } return { count }; },
    updateMany: async ({ where, data }: any) => { const r = this.replica.get(`${where.model}|${where.recordId}`); if (r && r.version < where.version.lt) { Object.assign(r, data); return { count: 1 }; } return { count: 0 }; },
    findUnique: async ({ where }: any) => this.replica.get(`${where.model_recordId.model}|${where.model_recordId.recordId}`) ?? null,
  };
  outboxEvent = {
    create: async ({ data }: any) => { this.outbox.push({ id: `ev${this.outbox.length + 1}`, status: 'PENDING', attempts: 0, nextAttemptAt: new Date(0), ...data }); return this.outbox[this.outbox.length - 1]; },
    findMany: async ({ where }: any) => this.outbox.filter((r) => where.status.in.includes(r.status) && String(r.target).startsWith(where.target.startsWith)),
    update: async ({ where, data }: any) => { Object.assign(this.outbox.find((r) => r.id === where.id), data); },
  };
  async $transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const snap = [new Map(this.inbox), new Map([...this.replica].map(([k, v]) => [k, { ...v }])), [...this.outbox]] as const;
    try { return await fn(this); } catch (e) { this.inbox = snap[0]; this.replica = snap[1]; this.outbox = snap[2] as any[]; throw e; }
  }
  async $connect() { /* fake */ }
  async $disconnect() { /* fake */ }
}

const fakeOutbox = () => {
  const handlers = new Map<string, (row: any) => Promise<void>>();
  return { handlers, register: (t: string, h: any) => handlers.set(t, h), enqueue: async (c: any, e: any) => c.outboxEvent.create({ data: { type: e.type, aggregateType: e.aggregateType, aggregateId: e.aggregateId, payload: e.payload, target: e.target, dedupeKey: e.dedupeKey } }) };
};
const clientsOf = (dbs: Record<string, FakeDb>) => ({ client: (d: string) => dbs[d] }) as unknown as DataClients;

describe('data split switch (resolveDataSplit)', () => {
  const base = 'postgresql://u:p@h:5432/one';
  it('default: all three names resolve to DATABASE_URL and DATABASE_URL_* are ignored with a warning', () => {
    const c = resolveDataSplit({ DATABASE_URL: base, DATABASE_URL_PROVIDER: 'postgresql://x/y' } as never);
    expect(c.enabled).toBe(false);
    expect(Object.values(c.urls)).toEqual([base, base, base]);
    expect(c.distinct).toBe(false);
    expect(c.warnings[0]).toMatch(/ignored/);
  });
  it('enabled needs all three URLs (no partial flip)', () => {
    expect(() => resolveDataSplit({ DATABASE_URL: base, DATA_SPLIT_ENABLED: 'true', DATABASE_URL_PROVIDER: 'postgresql://x/y' } as never)).toThrow(/DATABASE_URL_MARKETPLACE, DATABASE_URL_PLATFORM/);
  });
  it('enabled with one URL three times is not distinct (code-path rehearsal); three URLs are distinct', () => {
    const env = (m: string, p: string, l: string) => ({ DATA_SPLIT_ENABLED: 'true', DATABASE_URL_MARKETPLACE: m, DATABASE_URL_PROVIDER: p, DATABASE_URL_PLATFORM: l }) as never;
    expect(resolveDataSplit(env(base, base, base)).distinct).toBe(false);
    expect(resolveDataSplit(env('postgresql://a/m', 'postgresql://a/p', 'postgresql://a/l')).distinct).toBe(true);
  });
});

describe('DataClients', () => {
  const main = { tag: 'main' } as never;
  it('SINGLE mode: every database name is the PrismaService instance', () => {
    const c = new DataClients(main, resolveDataSplit({ DATABASE_URL: 'postgresql://u:p@h/one' } as never));
    expect(c.mode).toBe('SINGLE');
    expect(c.marketplace).toBe(main); expect(c.provider).toBe(main); expect(c.platform).toBe(main);
  });
  it('SPLIT mode: three separate clients, models route to their owner, kernel tables need an explicit database', () => {
    const made: string[] = [];
    const loader = (db: string) => { made.push(db); return { tag: db, $connect: async () => undefined, $disconnect: async () => undefined } as unknown as SplitClient; };
    const cfg = resolveDataSplit({ DATA_SPLIT_ENABLED: 'true', DATABASE_URL_MARKETPLACE: 'postgresql://a/m', DATABASE_URL_PROVIDER: 'postgresql://a/p', DATABASE_URL_PLATFORM: 'postgresql://a/l' } as never);
    const c = new DataClients(main, cfg, loader as never);
    expect(c.mode).toBe('SPLIT');
    expect(made.sort()).toEqual(['MARKETPLACE', 'PLATFORM', 'PROVIDER']);
    expect((c.forModel('PaymentIntent') as any).tag).toBe('PLATFORM');
    expect((c.forModel('BookingIntent') as any).tag).toBe('PROVIDER');
    expect((c.forModel('Review') as any).tag).toBe('MARKETPLACE');
    expect(() => c.forModel('OutboxEvent')).toThrow(/replicated kernel/);
    expect(() => c.forModel('NoSuchModel')).toThrow(/not in the table-database map/);
  });
  it('the consumer-provided map places every Pay ledger table in PLATFORM', () => {
    for (const m of ['PaymentIntent', 'LedgerTx', 'LedgerEntry', 'Payout', 'Refund']) expect(MODEL_DATABASE[m]).toBe('PLATFORM');
  });
});

describe('cross-database events: outbox to inbox, idempotent', () => {
  const setup = () => {
    const dbs = { MARKETPLACE: new FakeDb(), PROVIDER: new FakeDb(), PLATFORM: new FakeDb() };
    const outbox = fakeOutbox();
    const events = new CrossDbEvents(outbox as never, clientsOf(dbs));
    return { dbs, outbox, events };
  };

  it('target encoding round trips and is order independent', () => {
    expect(encodeTargets(['PROVIDER', 'MARKETPLACE', 'PROVIDER'])).toBe('DB:MARKETPLACE,PROVIDER');
    expect(decodeTargets('DB:MARKETPLACE,PROVIDER')).toEqual(['MARKETPLACE', 'PROVIDER']);
    expect(decodeTargets('INTERNAL')).toEqual([]);
  });

  it('publish writes the outbox row into the WRITING database and validates the type and targets', async () => {
    const { dbs, events } = setup();
    await events.publish(dbs.PROVIDER as never, { type: 'xdb.thing.changed', aggregateType: 'Thing', aggregateId: 't1', data: { a: 1 }, sourceDb: 'PROVIDER', targets: ['MARKETPLACE'] });
    expect(dbs.PROVIDER.outbox).toHaveLength(1);
    expect(dbs.MARKETPLACE.outbox).toHaveLength(0);
    expect(dbs.PROVIDER.outbox[0].target).toBe('DB:MARKETPLACE');
    expect(() => events.publish(dbs.PROVIDER as never, { type: 'thing.changed', aggregateType: 'T', aggregateId: '1', data: {}, sourceDb: 'PROVIDER', targets: ['MARKETPLACE'] })).toThrow(/xdb\./);
    expect(() => events.publish(dbs.PROVIDER as never, { type: 'xdb.x', aggregateType: 'T', aggregateId: '1', data: {}, sourceDb: 'PROVIDER', targets: ['PROVIDER'] })).toThrow(/own database/);
  });

  it('delivers once to the target database even when the outbox redelivers', async () => {
    const { dbs, outbox, events } = setup();
    const seen: unknown[] = [];
    events.subscribe({ type: 'xdb.thing.changed', consumer: 'c1', db: 'MARKETPLACE', handler: async (_tx, ev) => { seen.push(ev.data); } });
    await events.publish(dbs.PROVIDER as never, { type: 'xdb.thing.changed', aggregateType: 'Thing', aggregateId: 't1', data: { a: 1 }, sourceDb: 'PROVIDER', targets: ['MARKETPLACE'] });
    const row = dbs.PROVIDER.outbox[0];
    const dispatch = outbox.handlers.get('xdb.thing.changed')!;
    await dispatch(row); await dispatch(row); await dispatch(row);
    expect(seen).toEqual([{ a: 1 }]);
    expect(dbs.MARKETPLACE.inbox.size).toBe(1);
    expect([...dbs.MARKETPLACE.inbox.values()][0].status).toBe('PROCESSED');
    expect(dbs.PROVIDER.inbox.size).toBe(0);
  });

  it('a throwing handler rolls the inbox row back, so the retry applies it', async () => {
    const { dbs, outbox, events } = setup();
    let fail = true; const seen: unknown[] = [];
    events.subscribe({ type: 'xdb.thing.changed', consumer: 'c1', db: 'PLATFORM', handler: async (_tx, ev) => { if (fail) throw new Error('boom'); seen.push(ev.data); } });
    await events.publish(dbs.PROVIDER as never, { type: 'xdb.thing.changed', aggregateType: 'Thing', aggregateId: 't2', data: { n: 2 }, sourceDb: 'PROVIDER', targets: ['PLATFORM'] });
    const dispatch = outbox.handlers.get('xdb.thing.changed')!;
    await expect(dispatch(dbs.PROVIDER.outbox[0])).rejects.toThrow(/boom/);
    expect(dbs.PLATFORM.inbox.size).toBe(0);
    fail = false;
    await dispatch(dbs.PROVIDER.outbox[0]);
    expect(seen).toEqual([{ n: 2 }]);
  });

  it('a target database with no subscriber fails loudly instead of dropping the event', async () => {
    const { dbs, outbox, events } = setup();
    events.subscribe({ type: 'xdb.thing.changed', consumer: 'c1', db: 'MARKETPLACE', handler: async () => undefined });
    await events.publish(dbs.PROVIDER as never, { type: 'xdb.thing.changed', aggregateType: 'Thing', aggregateId: 't3', data: {}, sourceDb: 'PROVIDER', targets: ['MARKETPLACE', 'PLATFORM'] });
    await expect(outbox.handlers.get('xdb.thing.changed')!(dbs.PROVIDER.outbox[0])).rejects.toThrow(/no subscriber for xdb\.thing\.changed on PLATFORM/);
    expect(dbs.MARKETPLACE.inbox.size).toBe(1); // the healthy target is already applied and will not be applied twice on retry
  });

  it('consumeOnce reports DUPLICATE for a repeated event id', async () => {
    const db = new FakeDb(); let n = 0;
    const input = { consumer: 'c', eventId: 'e1', sourceDb: 'PROVIDER' as const, type: 'xdb.t', data: {} };
    expect(await consumeOnce(db as never, input, async () => { n++; })).toBe('APPLIED');
    expect(await consumeOnce(db as never, input, async () => { n++; })).toBe('DUPLICATE');
    expect(n).toBe(1);
  });
});

describe('cross-database outbox pass', () => {
  it('delivers only cross-database rows, marks them SENT, and retries a failing row with backoff then DEAD', async () => {
    const db = new FakeDb();
    await db.outboxEvent.create({ data: { type: 'xdb.a', aggregateType: 'A', aggregateId: '1', payload: {}, target: 'DB:PLATFORM' } });
    await db.outboxEvent.create({ data: { type: 'order.created', aggregateType: 'O', aggregateId: '2', payload: {}, target: 'INTERNAL' } });
    const delivered: string[] = [];
    expect(await processXdbOutbox(db as never, async (r) => { delivered.push(r.id); })).toMatchObject({ processed: 1, sent: 1 });
    expect(delivered).toEqual(['ev1']);
    expect(db.outbox[0].status).toBe('SENT');
    expect(db.outbox[1].status).toBe('PENDING'); // in-database rows stay with the existing OutboxService
    await db.outboxEvent.create({ data: { type: 'xdb.a', aggregateType: 'A', aggregateId: '3', payload: {}, target: 'DB:PLATFORM' } });
    for (let i = 0; i < 8; i++) { db.outbox[2].nextAttemptAt = new Date(0); await processXdbOutbox(db as never, async () => { throw new Error('down'); }); }
    expect(db.outbox[2]).toMatchObject({ status: 'DEAD', attempts: 8, lastError: 'down' });
  });
});

describe('read replica (event-fed ReplicaRecord)', () => {
  it('applies in order, ignores older versions, and hides deleted records', async () => {
    const dbs = { MARKETPLACE: new FakeDb(), PROVIDER: new FakeDb(), PLATFORM: new FakeDb() };
    const outbox = fakeOutbox();
    const events = new CrossDbEvents(outbox as never, clientsOf(dbs));
    const replica = new ReplicaService(events);
    replica.onModuleInit();
    const send = async (version: number, data: any, deleted = false) => {
      await replica.publishChange(dbs.PROVIDER as never, 'PROVIDER', ['MARKETPLACE'], { model: 'Provider', recordId: 'p1', version, data, deleted });
      await outbox.handlers.get(REPLICA_EVENT)!(dbs.PROVIDER.outbox[dbs.PROVIDER.outbox.length - 1]);
    };
    await send(10, { name: 'A' });
    await send(30, { name: 'C' });
    await send(20, { name: 'B' }); // late, older: ignored
    expect(await replica.get(dbs.MARKETPLACE as never, 'Provider', 'p1')).toEqual({ data: { name: 'C' }, version: 30 });
    await send(40, null, true);
    expect(await replica.get(dbs.MARKETPLACE as never, 'Provider', 'p1')).toBeNull();
    expect(dbs.PROVIDER.replica.size).toBe(0); // the owner keeps no replica of its own table
  });
});
