import { createServer, type Server } from 'node:http';
import { Logger } from '@nestjs/common';
import { ApiError } from '../common/errors';
import { PROVIDER_OWNED_ACCESS } from '../common/ports/owner-reads.port';
import { HttpPortTransport } from './http-port-transport';
import { MemoryPortStateStore } from './port-state-store';
import { PortRegistry } from './port-registry';
import { PortServerController } from './port-server';
import { OwnerPortHandlers } from './owner-port-handlers';
import { OwnerPortRemote, ownerAccessCompensationRunner, remoteAccess } from './owner-port-clients';
import { OWNER_ACCESS_FLOW, OwnerAccessFlow, runOwnerAccessTx } from './owner-access-flow';
import { OwnerAccessOutbox, OWNER_ACCESS_INTENT_MAX_ATTEMPTS, type OwnerAccessIntentPrisma, type OwnerAccessIntentRow } from './owner-access-outbox';
import { OwnerClientsModule } from './owner-clients.module';
import { encodeWire } from './port-wire-codec';
import type { PortName } from './port-contract';

const SECRET = 'owner-access-outbox-pair-secret-0123456789abcdef-xyz';
const SERVED = ['OWNER_READ_PROVIDER', 'OWNER_WRITE_PROVIDER'];

type Row = Record<string, unknown>;
const stores: Record<string, Map<string, Row>> = { labOrder: new Map(), registryFacility: new Map(), kiorlyPatientLink: new Map(), patientAddress: new Map() };
const generated: Record<string, number> = {};
const ownedCalls: Array<{ delegate: string; op: string; args: Record<string, unknown> }> = [];
const failures: Array<{ delegate: string; op: string; predicate?: (args: Record<string, unknown>) => boolean; error: unknown }> = [];
const callLog: Array<{ port: PortName; op: string; input: Record<string, unknown>; key?: string }> = [];
let events: string[] = [];

const maybeFail = (delegate: string, op: string, args: Record<string, unknown>) => {
  const i = failures.findIndex((f) => f.delegate === delegate && f.op === op && (!f.predicate || f.predicate(args)));
  if (i >= 0) { const [f] = failures.splice(i, 1); throw f.error; }
};
const matches = (row: Row, where: Record<string, unknown> | undefined): boolean => Object.entries(where ?? {}).every(([k, v]) => {
  if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
    const o = v as Record<string, unknown>;
    if ('in' in o) return (o.in as unknown[]).includes(row[k]);
    if ('not' in o) return row[k] !== o.not;
    return false;
  }
  return row[k] === v;
});
const applyData = (row: Row, data: Record<string, unknown>) => {
  for (const [k, v] of Object.entries(data ?? {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && 'increment' in (v as Record<string, unknown>)) row[k] = ((row[k] as number) ?? 0) + ((v as Record<string, number>).increment);
    else row[k] = v;
  }
};

/** The owner's in-process binding behind the access port; it only sees what a test seeds. */
const ownerDelegate = (name: string) => ({
  findMany: async (args: Record<string, unknown> = {}) => { ownedCalls.push({ delegate: name, op: 'findMany', args }); maybeFail(name, 'findMany', args); return [...stores[name].values()].filter((r) => matches(r, args.where as never)).map((r) => ({ ...r })); },
  findFirst: async (args: Record<string, unknown> = {}) => (await (ownerDelegate(name) as unknown as { findMany: (a: unknown) => Promise<Row[]> }).findMany(args))[0] ?? null,
  findUnique: async (args: Record<string, unknown> = {}) => {
    ownedCalls.push({ delegate: name, op: 'findUnique', args }); maybeFail(name, 'findUnique', args);
    const where = (args.where ?? {}) as Record<string, unknown>;
    for (const row of stores[name].values()) if (matches(row, where)) return { ...row };
    return null;
  },
  count: async (args: Record<string, unknown> = {}) => { ownedCalls.push({ delegate: name, op: 'count', args }); return stores[name].size; },
  create: async (args: Record<string, unknown>) => {
    ownedCalls.push({ delegate: name, op: 'create', args }); maybeFail(name, 'create', args);
    const data = { ...(args.data as Row) }; const id = String(data.id ?? `gen-${++generated[name]}`);
    if (stores[name].has(id)) throw Object.assign(new Error('unique'), { code: 'P2002' });
    stores[name].set(id, { ...data, id }); return { ...stores[name].get(id)! };
  },
  update: async (args: Record<string, unknown>) => {
    ownedCalls.push({ delegate: name, op: 'update', args }); maybeFail(name, 'update', args);
    const where = (args.where ?? {}) as { id?: string }; const row = stores[name].get(String(where.id));
    if (!row) throw Object.assign(new Error('record not found'), { code: 'P2025' });
    applyData(row, (args.data ?? {}) as Row); return { ...row };
  },
  updateMany: async (args: Record<string, unknown>) => {
    ownedCalls.push({ delegate: name, op: 'updateMany', args }); maybeFail(name, 'updateMany', args);
    let count = 0;
    for (const row of stores[name].values()) if (matches(row, args.where as never)) { applyData(row, (args.data ?? {}) as Row); count++; }
    return { count };
  },
  delete: async (args: Record<string, unknown>) => {
    ownedCalls.push({ delegate: name, op: 'delete', args }); maybeFail(name, 'delete', args);
    const where = (args.where ?? {}) as { id?: string }; const id = String(where.id); const row = stores[name].get(id);
    if (!row) throw Object.assign(new Error('record not found'), { code: 'P2025' });
    stores[name].delete(id); return { ...row };
  },
  deleteMany: async (args: Record<string, unknown>) => {
    ownedCalls.push({ delegate: name, op: 'deleteMany', args }); maybeFail(name, 'deleteMany', args);
    let count = 0;
    for (const [id, row] of [...stores[name].entries()]) if (matches(row, args.where as never)) { stores[name].delete(id); count++; }
    return { count };
  },
});

const accessBinding = {
  labOrder: () => ownerDelegate('labOrder'),
  registryFacility: () => ownerDelegate('registryFacility'),
  kiorlyPatientLink: () => ownerDelegate('kiorlyPatientLink'),
  patientAddress: () => ownerDelegate('patientAddress'),
};

const env = (baseUrl: string, over: Record<string, string> = {}) => ({ SEPARATION_PEER_PROVIDER_URL: baseUrl, SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_CALLER: 'marketplace', ...over });
const seed = (delegate: string, id: string, row: Row) => stores[delegate].set(id, { id, ...row });
const reset = () => {
  for (const s of Object.values(stores)) s.clear();
  for (const k of Object.keys(generated)) delete generated[k];
  ownedCalls.length = 0; failures.length = 0; callLog.length = 0; events = [];
};
const warnOf = () => (Logger.prototype.warn as unknown as jest.Mock).mock.calls.map((c: unknown[]) => c.map(String).join(' '));
const errorOf = () => (Logger.prototype.error as unknown as jest.Mock).mock.calls.map((c: unknown[]) => c.map(String).join(' '));

// ── in-memory stand-in for the OwnerAccessIntent table (JSON columns are deep-cloned like the database returns them) ──────────────────────────────

const jsonClone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

const matchesIntentWhere = (row: Record<string, unknown>, where: Record<string, unknown> = {}): boolean => Object.entries(where).every(([k, v]) => {
  if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
    const o = v as Record<string, unknown>;
    if ('in' in o) return (o.in as unknown[]).includes(row[k]);
    if ('lte' in o) return (row[k] as Date).getTime() <= (o.lte as Date).getTime();
    return false;
  }
  return row[k] === v;
});

function freshIntents() {
  const rows = new Map<string, OwnerAccessIntentRow>();
  let idSeq = 0;
  const clone = (r: OwnerAccessIntentRow): OwnerAccessIntentRow => ({
    ...r, compensations: jsonClone(r.compensations), uncompensated: jsonClone(r.uncompensated),
    nextAttemptAt: new Date(r.nextAttemptAt), resolveAfter: new Date(r.resolveAfter), createdAt: new Date(r.createdAt), updatedAt: new Date(r.updatedAt),
    committedAt: r.committedAt ? new Date(r.committedAt) : null, compensatedAt: r.compensatedAt ? new Date(r.compensatedAt) : null,
  });
  const ownerAccessIntent = {
    create: async ({ data }: { data: Record<string, unknown> }): Promise<OwnerAccessIntentRow> => {
      events.push('intent.recorded');
      if ([...rows.values()].some((r) => r.intentKey === data.intentKey)) throw Object.assign(new Error('unique intentKey'), { code: 'P2002' });
      const at = new Date();
      const row: OwnerAccessIntentRow = {
        id: `intent-${++idSeq}`, intentKey: String(data.intentKey), flowId: String(data.flowId), seq: Number(data.seq), zone: String(data.zone),
        delegate: String(data.delegate), op: String(data.op), status: String(data.status ?? 'PENDING'),
        compensations: jsonClone(data.compensations ?? []), uncompensated: jsonClone(data.uncompensated ?? []),
        attempts: 0, nextAttemptAt: (data.nextAttemptAt as Date | undefined) ?? (data.resolveAfter as Date), resolveAfter: data.resolveAfter as Date,
        lastError: null, createdAt: at, updatedAt: at, committedAt: null, compensatedAt: null,
      };
      rows.set(row.id, row);
      return clone(row);
    },
    update: async ({ where, data }: { where: { id?: string; intentKey?: string }; data: Record<string, unknown> }) => {
      const row = [...rows.values()].find((r) => (where.id !== undefined && r.id === where.id) || (where.intentKey !== undefined && r.intentKey === where.intentKey));
      if (!row) throw new Error('intent not found');
      const next = { ...data };
      if ('compensations' in next) next.compensations = jsonClone(next.compensations);
      if ('uncompensated' in next) next.uncompensated = jsonClone(next.uncompensated);
      Object.assign(row, next, { updatedAt: new Date() });
      return clone(row);
    },
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const hit = [...rows.values()].filter((r) => matchesIntentWhere(r as unknown as Record<string, unknown>, where));
      for (const row of hit) Object.assign(row, jsonClone(data), { updatedAt: new Date() });
      return { count: hit.length };
    },
    findMany: async ({ where, orderBy, take }: { where?: Record<string, unknown>; orderBy?: Array<Record<string, 'asc' | 'desc'>>; take?: number } = {}): Promise<OwnerAccessIntentRow[]> => {
      let out = [...rows.values()].filter((r) => matchesIntentWhere(r as unknown as Record<string, unknown>, where));
      for (const spec of [...(orderBy ?? [])].reverse()) {
        const [key, dir] = Object.entries(spec)[0] as [keyof OwnerAccessIntentRow, 'asc' | 'desc'];
        out = [...out].sort((a, b) => {
          const av = a[key]; const bv = b[key];
          const cmp = av instanceof Date && bv instanceof Date ? av.getTime() - bv.getTime() : (av as number | string) < (bv as number | string) ? -1 : (av as number | string) > (bv as number | string) ? 1 : 0;
          return dir === 'desc' ? -cmp : cmp;
        });
      }
      if (take !== undefined) out = out.slice(0, take);
      return out.map(clone);
    },
  };
  const prisma: OwnerAccessIntentPrisma = { ownerAccessIntent };
  return { rows, prisma };
}

/** Local transaction stand-in: the commit marker (COMMITTED updateMany) is staged and applied only when the local body commits, like a real transaction. */
function transactionPrisma(intents: ReturnType<typeof freshIntents>, mode: { failCommit?: boolean } = {}) {
  const staged: Array<() => void> = [];
  const prisma = {
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      const tx = {
        ownerAccessIntent: {
          updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
            const hit = [...intents.rows.values()].filter((r) => matchesIntentWhere(r as unknown as Record<string, unknown>, where));
            staged.push(() => { for (const row of hit) Object.assign(row, data, { updatedAt: new Date() }); });
            return { count: hit.length };
          },
        },
      };
      const result = await fn(tx);
      if (mode.failCommit) throw new Error('simulated commit failure');
      for (const apply of staged) apply();
      return result;
    }),
  };
  return { prisma, staged };
}

describe('DS-5f durable owner-access intent outbox: intents survive a crash, the drain compensates idempotently with the recorded keys', () => {
  let server: Server; let baseUrl: string; let access: Record<string, (db?: unknown) => Record<string, (args?: unknown) => Promise<unknown>>>;
  let raw: OwnerPortRemote; let spyRemote: OwnerPortRemote; let intents: ReturnType<typeof freshIntents>;
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const k of ['SEPARATION_PORT_SECRET', ...SERVED.map((n) => `SEPARATION_PORT_${n}_SERVE`)]) saved[k] = process.env[k];
    process.env.SEPARATION_PORT_SECRET = SECRET;
    for (const n of SERVED) process.env[`SEPARATION_PORT_${n}_SERVE`] = 'true';
    const bindings = new Map<unknown, unknown>([[PROVIDER_OWNED_ACCESS, accessBinding]]);
    const registry = new PortRegistry();
    new OwnerPortHandlers(registry, { get: (t: unknown) => bindings.get(t) } as never).onModuleInit();
    const ctl = new PortServerController(registry, new MemoryPortStateStore());
    server = createServer((rq, rs) => {
      const chunks: Buffer[] = []; rq.on('data', (c) => chunks.push(c)); rq.on('end', async () => {
        const [port, op] = (rq.url ?? '').replace('/api/v1/internal/ports/', '').split('/');
        const raw0 = Buffer.concat(chunks);
        const res = { status(n: number) { rs.statusCode = n; return res; }, json(b: unknown) { rs.setHeader('content-type', 'application/json'); rs.end(JSON.stringify(b)); }, setHeader: (k: string, v: string) => rs.setHeader(k, v) };
        await ctl.handle(port, op, { rawBody: raw0, headers: rq.headers, body: raw0.length ? JSON.parse(raw0.toString()) : {} }, res);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  afterAll(async () => { await new Promise((r) => server.close(r)); for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  beforeEach(() => {
    reset();
    intents = freshIntents();
    jest.restoreAllMocks();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    raw = new OwnerPortRemote(new HttpPortTransport({ env: env(baseUrl), retries: 0, sleep: async () => undefined }));
    spyRemote = {
      call: (port: PortName, op: string, input: unknown, key?: string) => {
        callLog.push({ port, op, input: input as Record<string, unknown>, key });
        events.push(`remote.${op}`);
        return raw.call(port, op, input, key);
      },
    } as unknown as OwnerPortRemote;
    access = remoteAccess(spyRemote, 'PROVIDER') as unknown as typeof access;
  });
  afterEach(() => jest.restoreAllMocks());

  const makeFlow = (graceMs = 0) => new OwnerAccessFlow(new OwnerAccessOutbox(intents.prisma, ownerAccessCompensationRunner(spyRemote), graceMs));
  const makeOutbox = (graceMs = 0) => new OwnerAccessOutbox(intents.prisma, ownerAccessCompensationRunner(spyRemote), graceMs);

  it('records the intent and its compensation plan BEFORE the remote write; a local commit marks it COMMITTED and never compensates', async () => {
    seed('labOrder', 'lo1', { status: 'ISSUED', supersededBy: null, version: 1 });
    const { prisma } = transactionPrisma(intents);
    const result = await runOwnerAccessTx(makeFlow(), prisma as never, async (t) => access.labOrder(t).update({ where: { id: 'lo1' }, data: { status: 'SUPERSEDED', supersededBy: 'v2' } }) as Promise<Row>);
    expect(result.status).toBe('SUPERSEDED');
    const rows = [...intents.rows.values()];
    expect(rows).toHaveLength(1);
    const r = rows[0];
    expect(r).toMatchObject({ zone: 'PROVIDER', delegate: 'labOrder', op: 'update', status: 'COMMITTED', attempts: 0, seq: 1 });
    expect(r.intentKey).toBe(`owner-intent:${r.flowId}:1:labOrder.update`);
    expect(r.committedAt).toBeInstanceOf(Date);
    expect(r.compensations).toEqual([{ label: 'PROVIDER.labOrder.update row lo1', zone: 'PROVIDER', delegate: 'labOrder', op: 'update', args: { where: { id: 'lo1' }, data: { status: 'ISSUED', supersededBy: null } }, key: `comp:${r.intentKey}:0` }]);
    expect(r.uncompensated).toEqual([]);
    expect(stores.labOrder.get('lo1')).toMatchObject({ status: 'SUPERSEDED', supersededBy: 'v2' });
    const writes = callLog.filter((c) => c.op === 'accessWrite');
    expect(writes).toHaveLength(1);
    expect(writes[0].key).toBe(r.intentKey);
    expect(callLog.some((c) => c.key?.startsWith('comp:'))).toBe(false);
    expect(events.indexOf('intent.recorded')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('intent.recorded')).toBeLessThan(events.indexOf('remote.accessWrite')); // durable BEFORE the remote write
    expect(warnOf().join('\n')).not.toContain('compensation');
  });

  it('local rollback compensates the persisted rows in reverse, marks them COMPENSATED and logs each applied inverse', async () => {
    seed('labOrder', 'lo1', { status: 'ISSUED', supersededBy: null });
    seed('labOrder', 'lo2', { status: 'ISSUED', supersededBy: null });
    const { prisma } = transactionPrisma(intents);
    await expect(runOwnerAccessTx(makeFlow(), prisma as never, async (t) => {
      await access.labOrder(t).update({ where: { id: 'lo1' }, data: { status: 'SUPERSEDED', supersededBy: 'v2' } });
      await access.labOrder(t).update({ where: { id: 'lo2' }, data: { status: 'CANCELLED' } });
      throw new Error('second step failed');
    })).rejects.toThrow('second step failed');
    expect(stores.labOrder.get('lo1')).toMatchObject({ status: 'ISSUED', supersededBy: null });
    expect(stores.labOrder.get('lo2')).toMatchObject({ status: 'ISSUED' });
    const rows = [...intents.rows.values()].sort((a, b) => a.seq - b.seq);
    expect(rows.map((r) => [r.seq, r.status, r.attempts])).toEqual([[1, 'COMPENSATED', 1], [2, 'COMPENSATED', 1]]);
    expect(rows.every((r) => r.compensatedAt instanceof Date)).toBe(true);
    const comps = callLog.filter((c) => c.op === 'accessWrite' && c.key?.startsWith('comp:'));
    expect(comps).toHaveLength(2);
    expect(comps[0].key).toBe(`comp:${rows[1].intentKey}:0`); // reverse write order: lo2's inverse first
    expect(comps[1].key).toBe(`comp:${rows[0].intentKey}:0`);
    expect(comps.map((c) => ((c.input.args as { where: { id: string } }).where.id))).toEqual(['lo2', 'lo1']);
    const warned = warnOf().join('\n');
    expect(warned).toContain('owner-access compensation applied: PROVIDER.labOrder.update row lo2');
    expect(warned).toContain('owner-access flow rolled back: compensated 2, failed 0, dead 0, unavailable 0');
  });

  it('an updateMany rollback restores every snapshotted row from the durable plan (updateMany inverse, one recorded key per row)', async () => {
    seed('registryFacility', 'f1', { organizationId: 'org1', nameEn: 'A' });
    seed('registryFacility', 'f2', { organizationId: 'org1', nameEn: 'B' });
    seed('registryFacility', 'f3', { organizationId: 'org2', nameEn: 'C' });
    const { prisma } = transactionPrisma(intents);
    await expect(runOwnerAccessTx(makeFlow(), prisma as never, async (t) => {
      const r = await access.registryFacility(t).updateMany({ where: { organizationId: 'org1' }, data: { organizationId: 'org2' } }) as { count: number };
      expect(r.count).toBe(2);
      throw new Error('local failure after updateMany');
    })).rejects.toThrow('local failure after updateMany');
    expect(stores.registryFacility.get('f1')!.organizationId).toBe('org1');
    expect(stores.registryFacility.get('f2')!.organizationId).toBe('org1');
    expect(stores.registryFacility.get('f3')!.organizationId).toBe('org2');
    const row = [...intents.rows.values()][0];
    expect(row.status).toBe('COMPENSATED');
    const steps = row.compensations as Array<{ zone: string; delegate: string; op: string; args: { where: { id: string }; data: Record<string, unknown> }; key: string }>;
    expect(steps).toHaveLength(2);
    expect(steps.every((s) => s.op === 'updateMany' && s.args.data.organizationId === 'org1')).toBe(true);
    expect(steps.map((s) => s.args.where.id)).toEqual(['f1', 'f2']);
    expect(steps.map((s) => s.key)).toEqual([`comp:${row.intentKey}:0`, `comp:${row.intentKey}:1`]);
    const comps = callLog.filter((c) => c.op === 'accessWrite' && c.key?.startsWith('comp:'));
    expect(comps.map((c) => c.key)).toEqual([`comp:${row.intentKey}:1`, `comp:${row.intentKey}:0`]); // reversed step order
  });

  it('a create with no port-level inverse is still recorded durably; rollback logs "no port-level compensation" and marks the row COMPENSATED', async () => {
    const { prisma } = transactionPrisma(intents);
    await expect(runOwnerAccessTx(makeFlow(), prisma as never, async (t) => {
      await access.labOrder(t).create({ data: { id: 'lo-new', status: 'ISSUED' } });
      throw new Error('local audit failed');
    })).rejects.toThrow('local audit failed');
    expect(stores.labOrder.has('lo-new')).toBe(true);
    const row = [...intents.rows.values()][0];
    expect(row).toMatchObject({ op: 'create', delegate: 'labOrder', status: 'COMPENSATED', attempts: 1 });
    expect(row.compensations).toEqual([]);
    expect(row.uncompensated).toEqual(['PROVIDER.labOrder.create (delete/deleteMany is not allowed for the inverse)']);
    expect(callLog.filter((c) => c.key?.startsWith('comp:'))).toHaveLength(0);
    expect(warnOf().join('\n')).toContain('no port-level compensation and stays applied after rollback: PROVIDER.labOrder.create');
    expect(events.indexOf('intent.recorded')).toBeLessThan(events.indexOf('remote.accessWrite'));
  });

  it('a failing compensation is logged, leaves the intent FAILED with backoff, and the drain retries it with the SAME key and then stops', async () => {
    seed('labOrder', 'lo1', { status: 'ISSUED', supersededBy: null });
    failures.push({ delegate: 'labOrder', op: 'update', predicate: (a) => (a.data as Row | undefined)?.status === 'ISSUED', error: new Error('owner restore down') });
    const { prisma } = transactionPrisma(intents);
    await expect(runOwnerAccessTx(makeFlow(), prisma as never, async (t) => {
      await access.labOrder(t).update({ where: { id: 'lo1' }, data: { status: 'SUPERSEDED', supersededBy: 'x' } });
      throw new Error('original failure');
    })).rejects.toThrow('original failure');
    const row = [...intents.rows.values()][0];
    expect(row.status).toBe('FAILED');
    expect(row.attempts).toBe(1);
    expect(row.lastError).toContain('PORT_5XX'); // the peer's internal message is never leaked across the port (same as the in-memory path)
    expect(row.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
    expect(stores.labOrder.get('lo1')!.status).toBe('SUPERSEDED');
    expect(errorOf().join('\n')).toContain('owner-access compensation failed: PROVIDER.labOrder.update row lo1');
    expect(warnOf().join('\n')).toContain('owner-access flow rolled back: compensated 0, failed 1, dead 0, unavailable 0');

    const outbox = makeOutbox();
    expect(await outbox.drain(50, new Date())).toEqual({ processed: 0, compensated: 0, failed: 0, dead: 0 }); // backoff has not elapsed
    expect(await outbox.drain(50, new Date(Date.now() + 10 * 60_000))).toEqual({ processed: 1, compensated: 1, failed: 0, dead: 0 });
    expect(stores.labOrder.get('lo1')).toMatchObject({ status: 'ISSUED', supersededBy: null });
    const comps = callLog.filter((c) => c.op === 'accessWrite' && c.key?.startsWith('comp:'));
    expect(comps.map((c) => c.key)).toEqual([`comp:${row.intentKey}:0`, `comp:${row.intentKey}:0`]); // retry reuses the recorded key
    expect(row.status).toBe('COMPENSATED');
    expect(row.attempts).toBe(2);
    expect(row.lastError).toBeNull();
    const callsAfter = callLog.length;
    expect(await outbox.drain(50, new Date(Date.now() + 20 * 60_000))).toEqual({ processed: 0, compensated: 0, failed: 0, dead: 0 });
    expect(callLog.length).toBe(callsAfter); // draining again is a no-op, no second remote write
  });

  it('after a crash between the remote write and the local rollback (commit lost, in-process compensation lost) a restarted worker drains the persisted intent and restores the row', async () => {
    const originalIssuedAt = new Date('2026-12-01T10:00:00.000Z');
    seed('labOrder', 'lo1', { status: 'ISSUED', supersededBy: null, issuedAt: originalIssuedAt });
    const { prisma } = transactionPrisma(intents, { failCommit: true });
    const crashingOutbox = makeOutbox();
    const pass = jest.spyOn(crashingOutbox, 'compensateFlow').mockRejectedValueOnce(new Error('process died during rollback'));
    await expect(runOwnerAccessTx(new OwnerAccessFlow(crashingOutbox), prisma as never, async (t) => {
      await access.labOrder(t).update({ where: { id: 'lo1' }, data: { status: 'SUPERSEDED', supersededBy: 'v2', issuedAt: new Date('2026-12-19T10:00:00.000Z') } });
      return 'local body ok';
    })).rejects.toThrow('simulated commit failure');
    expect(pass).toHaveBeenCalledTimes(1);
    const row = [...intents.rows.values()][0];
    expect(row.status).toBe('PENDING'); // the local commit marker rolled back with the transaction
    expect(stores.labOrder.get('lo1')!.status).toBe('SUPERSEDED'); // remote write applied, no compensation ran (crash)

    const restarted = makeOutbox(); // brand-new instance: empty memory, same local DB + owner
    expect(await restarted.drain(50, new Date(Date.now() + 1_000))).toEqual({ processed: 1, compensated: 1, failed: 0, dead: 0 });
    expect(stores.labOrder.get('lo1')).toMatchObject({ status: 'ISSUED', supersededBy: null });
    expect((stores.labOrder.get('lo1')!.issuedAt as Date).toISOString()).toBe(originalIssuedAt.toISOString()); // tagged Date survived the JSON column
    const comps = callLog.filter((c) => c.op === 'accessWrite' && c.key?.startsWith('comp:'));
    expect(comps).toHaveLength(1);
    expect(comps[0].key).toBe(`comp:${row.intentKey}:0`);
    expect(row.status).toBe('COMPENSATED');
    expect(callLog.filter((c) => c.op === 'accessWrite' && c.key?.startsWith('owner-intent:')).length).toBe(1); // the original remote write was never replayed by the drain
    expect(errorOf().join('\n')).toContain('owner-access durable compensation pass failed');
  });

  it('a compensation delivered twice (crash after the owner applied it, before the row was marked) replays the same key: the owner does not execute it twice', async () => {
    seed('kiorlyPatientLink', 'l1', { sub: 's1', clinicId: 'c1', kiorlyPatientId: 'p1', status: 'LINKED' });
    const { prisma } = transactionPrisma(intents);
    await expect(runOwnerAccessTx(makeFlow(), prisma as never, async (t) => {
      await access.kiorlyPatientLink(t).deleteMany({ where: { sub: 's1' } });
      expect(stores.kiorlyPatientLink.has('l1')).toBe(false); // the remote deleteMany applied before the local rollback
      throw new Error('local failure after deleteMany');
    })).rejects.toThrow('local failure after deleteMany');
    expect(stores.kiorlyPatientLink.get('l1')).toMatchObject({ sub: 's1', status: 'LINKED' }); // inverse create restored the row
    const row = [...intents.rows.values()][0];
    expect(row.status).toBe('COMPENSATED');
    expect(ownedCalls.filter((c) => c.delegate === 'kiorlyPatientLink' && c.op === 'create')).toHaveLength(1);

    // simulate a crash AFTER the owner applied the compensation create but BEFORE the row was marked COMPENSATED
    row.status = 'PENDING'; row.attempts = 0; row.compensatedAt = null; row.resolveAfter = new Date(Date.now() - 1_000);
    const outbox = makeOutbox();
    expect(await outbox.drain(50, new Date())).toEqual({ processed: 1, compensated: 1, failed: 0, dead: 0 });
    expect(row.status).toBe('COMPENSATED');
    expect(ownedCalls.filter((c) => c.delegate === 'kiorlyPatientLink' && c.op === 'create')).toHaveLength(1); // replay: the owner handler did NOT run again
    const comps = callLog.filter((c) => c.op === 'accessWrite' && c.key?.startsWith('comp:'));
    expect(comps.map((c) => c.key)).toEqual([`comp:${row.intentKey}:0`, `comp:${row.intentKey}:0`]);
    expect(stores.kiorlyPatientLink.get('l1')).toMatchObject({ sub: 's1', status: 'LINKED' });
  });

  it('fail closed: when the durable intent cannot be recorded, the remote write is not attempted and the error propagates', async () => {
    seed('labOrder', 'lo1', { status: 'ISSUED', supersededBy: null });
    const { prisma } = transactionPrisma(intents);
    intents.prisma.ownerAccessIntent.create = jest.fn(async () => { throw new Error('intent table unavailable'); });
    await expect(runOwnerAccessTx(makeFlow(), prisma as never, async (t) => access.labOrder(t).update({ where: { id: 'lo1' }, data: { status: 'CANCELLED' } }))).rejects.toThrow('intent table unavailable');
    expect(callLog.filter((c) => c.op === 'accessWrite')).toHaveLength(0);
    expect(callLog.some((c) => c.key?.startsWith('comp:'))).toBe(false);
    expect(stores.labOrder.get('lo1')!.status).toBe('ISSUED');
    expect(intents.rows.size).toBe(0);
  });

  it('a second remote write rejected by the owner (409) compensates the first durable write and rethrows the typed ApiError 409; the failed create needs no inverse', async () => {
    seed('labOrder', 'lo1', { status: 'ISSUED', supersededBy: null });
    failures.push({ delegate: 'labOrder', op: 'create', error: Object.assign(new Error('unique'), { code: 'P2002' }) });
    const { prisma } = transactionPrisma(intents);
    const e = await runOwnerAccessTx(makeFlow(), prisma as never, async (t) => {
      await access.labOrder(t).update({ where: { id: 'lo1' }, data: { status: 'SUPERSEDED', supersededBy: 'x' } });
      return access.labOrder(t).create({ data: { id: 'lo2', status: 'ISSUED' } });
    }).catch((x) => x as Error);
    expect(e).toBeInstanceOf(ApiError); expect((e as ApiError).getStatus()).toBe(409);
    expect(stores.labOrder.get('lo1')).toMatchObject({ status: 'ISSUED', supersededBy: null });
    expect(stores.labOrder.has('lo2')).toBe(false);
    const rows = [...intents.rows.values()].sort((a, b) => a.seq - b.seq);
    expect(rows.map((r) => [r.seq, r.op, r.status])).toEqual([[1, 'update', 'COMPENSATED'], [2, 'create', 'COMPENSATED']]);
    expect(rows[1].compensations).toEqual([]);
    expect((rows[1].uncompensated as string[])[0]).toContain('delete/deleteMany is not allowed for the inverse');
    const comps = callLog.filter((c) => c.op === 'accessWrite' && c.key?.startsWith('comp:'));
    expect(comps).toHaveLength(1);
    expect(comps[0].key).toBe(`comp:${rows[0].intentKey}:0`);
  });

  it('a compensation that keeps failing is DEAD after the attempt cap, logged, and no longer drained', async () => {
    seed('labOrder', 'lo1', { status: 'ISSUED', supersededBy: null });
    const restoreDown = { delegate: 'labOrder', op: 'update', predicate: (a: Record<string, unknown>) => (a.data as Row | undefined)?.status === 'ISSUED', error: new Error('owner restore down') };
    failures.push(restoreDown);
    const { prisma } = transactionPrisma(intents);
    await expect(runOwnerAccessTx(makeFlow(), prisma as never, async (t) => {
      await access.labOrder(t).update({ where: { id: 'lo1' }, data: { status: 'SUPERSEDED', supersededBy: 'x' } });
      throw new Error('original');
    })).rejects.toThrow('original');
    const row = [...intents.rows.values()][0];
    expect(row.status).toBe('FAILED');
    row.attempts = OWNER_ACCESS_INTENT_MAX_ATTEMPTS - 1;
    row.nextAttemptAt = new Date(Date.now() - 1_000);
    failures.push(restoreDown); // the next attempt fails too
    const outbox = makeOutbox();
    expect(await outbox.drain(50, new Date(Date.now() + 10 * 60_000))).toEqual({ processed: 1, compensated: 0, failed: 0, dead: 1 });
    expect(row.status).toBe('DEAD');
    expect(row.attempts).toBe(OWNER_ACCESS_INTENT_MAX_ATTEMPTS);
    expect(errorOf().join('\n')).toContain(`DEAD after ${OWNER_ACCESS_INTENT_MAX_ATTEMPTS} compensation attempts`);
    expect(await outbox.drain(50, new Date(Date.now() + 60 * 60_000))).toEqual({ processed: 0, compensated: 0, failed: 0, dead: 0 });
  });

  it('an inverse that is already satisfied is treated as applied, not as a failure (create of an existing row / delete of a missing row)', async () => {
    seed('kiorlyPatientLink', 'l1', { sub: 's1', clinicId: 'c1', kiorlyPatientId: 'p1', status: 'LINKED' });
    const past = new Date(Date.now() - 1_000);
    const base = { flowId: 'flow-x', zone: 'PROVIDER', delegate: 'kiorlyPatientLink', status: 'PENDING', uncompensated: [], resolveAfter: past };
    await intents.prisma.ownerAccessIntent.create({ data: { ...base, seq: 1, intentKey: 'owner-intent:flow-x:1:kiorlyPatientLink.delete', op: 'delete', compensations: [{ label: 'PROVIDER.kiorlyPatientLink.delete row l1', zone: 'PROVIDER', delegate: 'kiorlyPatientLink', op: 'create', args: encodeWire({ data: { id: 'l1', sub: 's1', clinicId: 'c1', kiorlyPatientId: 'p1', status: 'LINKED' } }), key: 'comp:owner-intent:flow-x:1:kiorlyPatientLink.delete:0' }] } });
    await intents.prisma.ownerAccessIntent.create({ data: { ...base, seq: 2, intentKey: 'owner-intent:flow-x:2:kiorlyPatientLink.create', op: 'create', compensations: [{ label: 'PROVIDER.kiorlyPatientLink.create row gone', zone: 'PROVIDER', delegate: 'kiorlyPatientLink', op: 'delete', args: encodeWire({ where: { id: 'gone' } }), key: 'comp:owner-intent:flow-x:2:kiorlyPatientLink.create:0' }] } });
    const outbox = makeOutbox();
    expect(await outbox.drain(50, new Date())).toEqual({ processed: 2, compensated: 2, failed: 0, dead: 0 });
    const rows = [...intents.rows.values()];
    expect(rows.every((r) => r.status === 'COMPENSATED' && r.attempts === 1 && r.lastError === null)).toBe(true);
    expect(stores.kiorlyPatientLink.has('l1')).toBe(true);
    expect(warnOf().join('\n')).toContain('already satisfied: PROVIDER.kiorlyPatientLink.delete row l1');
    expect(warnOf().join('\n')).toContain('already satisfied: PROVIDER.kiorlyPatientLink.create row gone');
  });

  it('flag OFF path: without the outbox the original in-memory compensation runs and the intent table is never touched', async () => {
    seed('labOrder', 'lo1', { status: 'ISSUED', supersededBy: null });
    let touched = false;
    const prisma = {
      get ownerAccessIntent() { touched = true; throw new Error('durable store must not be touched without the outbox'); },
      $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn({ id: 'local-tx' })),
    };
    await expect(runOwnerAccessTx(new OwnerAccessFlow(), prisma as never, async (t) => {
      await access.labOrder(t).update({ where: { id: 'lo1' }, data: { status: 'SUPERSEDED', supersededBy: 'x' } });
      throw new Error('local failure');
    })).rejects.toThrow('local failure');
    expect(touched).toBe(false);
    expect(stores.labOrder.get('lo1')).toMatchObject({ status: 'ISSUED', supersededBy: null });
    expect(callLog.filter((c) => c.key?.startsWith('comp:'))).toHaveLength(1);
    expect(warnOf().join('\n')).toContain('owner-access compensation applied');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction.mock.calls[0]).toHaveLength(1);
  });

  it('OwnerClientsModule.register binds and exports the durable outbox with the flow (the module itself is added only when a port is remote)', () => {
    const dm = OwnerClientsModule.register({ SEPARATION_PEER_PROVIDER_URL: 'http://provider.test', SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_OWNER_READ_PROVIDER_REMOTE: 'true' });
    const providers = (dm.providers ?? []) as Array<{ provide?: unknown }>;
    expect(providers.some((p) => p.provide === OwnerAccessOutbox)).toBe(true);
    expect(providers.some((p) => p.provide === OWNER_ACCESS_FLOW)).toBe(true);
    expect((dm.exports as unknown[]).includes(OwnerAccessOutbox)).toBe(true);
    expect((dm.exports as unknown[]).includes(OWNER_ACCESS_FLOW)).toBe(true);
  });
});
