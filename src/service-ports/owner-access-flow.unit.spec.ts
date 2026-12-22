import { createServer, type Server } from 'node:http';
import { Logger } from '@nestjs/common';
import { ApiError } from '../common/errors';
import { PROVIDER_OWNED_ACCESS, buildAccess } from '../common/ports/owner-reads.port';
import { HttpPortTransport } from './http-port-transport';
import { MemoryPortStateStore } from './port-state-store';
import { PortRegistry } from './port-registry';
import { PortServerController } from './port-server';
import { OwnerPortHandlers } from './owner-port-handlers';
import { OwnerPortRemote, remoteAccess } from './owner-port-clients';
import { OWNER_ACCESS_FLOW, OwnerAccessFlow, runOwnerAccessTx } from './owner-access-flow';
import { OwnerClientsModule } from './owner-clients.module';
import { encodeWire } from './port-wire-codec';
import type { PortName } from './port-contract';

const SECRET = 'owner-access-flow-pair-secret-0123456789abcdef-xyz';
const SERVED = ['OWNER_READ_PROVIDER', 'OWNER_WRITE_PROVIDER'];

type Row = Record<string, unknown>;
const stores: Record<string, Map<string, Row>> = { labOrder: new Map(), registryFacility: new Map(), registryBranch: new Map(), patientAddress: new Map() };
const ownedCalls: Array<{ delegate: string; op: string; args: Record<string, unknown> }> = [];
const failures: Array<{ delegate: string; op: string; predicate?: (args: Record<string, unknown>) => boolean; error: unknown }> = [];
const callLog: Array<{ port: PortName; op: string; input: Record<string, unknown>; key?: string }> = [];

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

/** The owner's in-process binding behind the access port (same shape as buildAccess(providerPrisma, ACCESS_OPS)): it only sees what a test seeds. */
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
    const data = { ...(args.data as Row) }; const id = String(data.id ?? `gen-${stores[name].size + 1}`);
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
});

const accessBinding = {
  labOrder: () => ownerDelegate('labOrder'),
  registryFacility: () => ownerDelegate('registryFacility'),
  registryBranch: () => ownerDelegate('registryBranch'),
  patientAddress: () => ownerDelegate('patientAddress'),
};

const env = (baseUrl: string, over: Record<string, string> = {}) => ({ SEPARATION_PEER_PROVIDER_URL: baseUrl, SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_CALLER: 'marketplace', ...over });
const seed = (delegate: string, id: string, row: Row) => stores[delegate].set(id, { id, ...row });
const reset = () => {
  for (const s of Object.values(stores)) s.clear();
  ownedCalls.length = 0; failures.length = 0; callLog.length = 0;
};
const warnOf = () => (Logger.prototype.warn as unknown as jest.Mock).mock.calls.map((c: unknown[]) => c.map(String).join(' '));
const errorOf = () => (Logger.prototype.error as unknown as jest.Mock).mock.calls.map((c: unknown[]) => c.map(String).join(' '));

describe('DS-5f owner access flow: tx-bound owner port calls are non-transaction-bound (idempotent intent + compensation)', () => {
  let server: Server; let baseUrl: string; let access: Record<string, (db?: unknown) => Record<string, (args?: unknown) => Promise<unknown>>>;
  let raw: OwnerPortRemote;
  const saved: Record<string, string | undefined> = {};
  const flow = new OwnerAccessFlow();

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
    jest.restoreAllMocks();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    raw = new OwnerPortRemote(new HttpPortTransport({ env: env(baseUrl), retries: 0, sleep: async () => undefined }));
    const spyRemote = { call: (port: PortName, op: string, input: unknown, key?: string) => { callLog.push({ port, op, input: input as Record<string, unknown>, key }); return raw.call(port, op, input, key); } } as unknown as OwnerPortRemote;
    access = remoteAccess(spyRemote, 'PROVIDER') as unknown as typeof access;
  });
  afterEach(() => jest.restoreAllMocks());

  /** A tiny Prisma-like interactive transaction: one scope object per attempt, local rollback is the rejection the flow catches. */
  const fakePrisma = () => {
    const tx = { id: 'local-tx' };
    return { tx, prisma: { $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)) } };
  };

  it('accepts a caller transaction for reads and writes: no TX_NOT_SUPPORTED_REMOTE 501, one intent key per write, no compensation on success', async () => {
    seed('labOrder', 'lo1', { status: 'ISSUED', supersededBy: null, version: 1 });
    const { tx, prisma } = fakePrisma();
    const out = await runOwnerAccessTx(flow, prisma as never, async (t) => {
      const before = await access.labOrder(t).findUnique({ where: { id: 'lo1' } }) as Row;
      const row = await access.labOrder(t).update({ where: { id: 'lo1' }, data: { status: 'CANCELLED', cancelReason: 'patient' } }) as Row;
      return { before, row };
    });
    expect(out.before.status).toBe('ISSUED'); // the read ran on the owner binding through the read port
    expect(out.row.status).toBe('CANCELLED');
    expect(stores.labOrder.get('lo1')).toMatchObject({ status: 'CANCELLED', cancelReason: 'patient' });
    expect(tx).toBeDefined();
    const writes = callLog.filter((c) => c.op === 'accessWrite');
    expect(writes).toHaveLength(1);
    expect(writes[0].key).toMatch(/^owner-intent:/);
    expect(writes[0].key).toContain('labOrder.update');
    expect(callLog.some((c) => c.key?.startsWith('comp:'))).toBe(false);
    expect(warnOf().join('\n')).not.toContain('compensation');
  });

  it('idempotent replay: the logical write keeps ONE key and a retry with that key replays the stored answer without a second execution', async () => {
    seed('labOrder', 'lo1', { status: 'ISSUED', supersededBy: null });
    const { prisma } = fakePrisma();
    const result = await runOwnerAccessTx(flow, prisma as never, async (t) => access.labOrder(t).update({ where: { id: 'lo1' }, data: { status: 'SUPERSEDED', supersededBy: 'v2' } }));
    const write = callLog.find((c) => c.op === 'accessWrite')!;
    expect(write.key).toMatch(/^owner-intent:/);
    const updatesBefore = ownedCalls.filter((c) => c.delegate === 'labOrder' && c.op === 'update').length;
    expect(updatesBefore).toBe(1);
    // what HttpPortTransport does when an answer is lost: the same signed call with the same key and body
    const replayed = await raw.call(write.port, 'accessWrite', write.input, write.key);
    expect(replayed).toEqual(result);
    expect(ownedCalls.filter((c) => c.delegate === 'labOrder' && c.op === 'update')).toHaveLength(1); // the owner replayed; nothing executed twice
    // distinct logical writes of one transaction get distinct keys
    seed('labOrder', 'lo2', { status: 'ISSUED', supersededBy: null });
    callLog.length = 0;
    const { prisma: p2 } = fakePrisma();
    await runOwnerAccessTx(flow, p2 as never, async (t) => {
      await access.labOrder(t).update({ where: { id: 'lo1' }, data: { status: 'CANCELLED' } });
      await access.labOrder(t).update({ where: { id: 'lo2' }, data: { status: 'CANCELLED' } });
    });
    const keys = callLog.filter((c) => c.op === 'accessWrite').map((c) => c.key);
    expect(keys).toHaveLength(2); expect(keys[0]).not.toBe(keys[1]);
  });

  it('compensation on a partial failure: a write followed by a failing local step is restored in reverse, best-effort and logged', async () => {
    seed('labOrder', 'lo1', { status: 'ISSUED', supersededBy: null, reason: null });
    const args = { where: { id: 'lo1' }, data: { status: 'SUPERSEDED', supersededBy: 'v2:9' } };
    const { prisma } = fakePrisma();
    await expect(runOwnerAccessTx(flow, prisma as never, async (t) => {
      await access.labOrder(t).update(args);
      expect(stores.labOrder.get('lo1')).toMatchObject({ status: 'SUPERSEDED', supersededBy: 'v2:9' });
      throw new Error('second step failed');
    })).rejects.toThrow('second step failed');
    expect(stores.labOrder.get('lo1')).toMatchObject({ status: 'ISSUED', supersededBy: null }); // the inverse restored only the named fields
    const comp = callLog.find((c) => c.op === 'accessWrite' && c.key?.startsWith('comp:'))!;
    expect(comp).toBeDefined();
    expect(comp.key).toMatch(/^comp:owner-intent:/);
    expect(comp.input).toMatchObject({ delegate: 'labOrder', op: 'update', args: { where: { id: 'lo1' }, data: { status: 'ISSUED', supersededBy: null } } });
    const warned = warnOf().join('\n');
    expect(warned).toContain('owner-access compensation applied'); expect(warned).toContain('rolled back');
  });

  it('compensation when the SECOND remote write fails: updateMany rows are restored, the original typed error is rethrown', async () => {
    seed('registryFacility', 'f1', { organizationId: 'org1', nameEn: 'A' });
    seed('registryFacility', 'f2', { organizationId: 'org1', nameEn: 'B' });
    seed('registryFacility', 'f3', { organizationId: 'org2', nameEn: 'C' });
    const { prisma } = fakePrisma();
    const e = await runOwnerAccessTx(flow, prisma as never, async (t) => {
      const r = await access.registryFacility(t).updateMany({ where: { organizationId: 'org1' }, data: { organizationId: 'org2' } }) as { count: number };
      expect(r.count).toBe(2);
      throw new Error('audit write failed after the remote write');
    }).catch((x) => x as Error);
    expect(e).toBeInstanceOf(Error); expect(e.message).toBe('audit write failed after the remote write');
    expect(stores.registryFacility.get('f1')!.organizationId).toBe('org1');
    expect(stores.registryFacility.get('f2')!.organizationId).toBe('org1');
    expect(stores.registryFacility.get('f3')!.organizationId).toBe('org2');
    const comps = callLog.filter((c) => c.op === 'accessWrite' && c.key?.startsWith('comp:'));
    expect(comps).toHaveLength(2);
    expect(comps.every((c) => (c.input as { op: string }).op === 'updateMany')).toBe(true); // registryFacility allows updateMany only
    expect(comps.map((c) => (c.input as { args: { where: { id: string } } }).args.where.id).sort()).toEqual(['f1', 'f2']);
  });

  it('a second remote step failing (409 from the owner) triggers the compensation of the first write and rethrows the typed ApiError 409', async () => {
    seed('labOrder', 'lo1', { status: 'ISSUED', supersededBy: null });
    failures.push({ delegate: 'labOrder', op: 'create', error: Object.assign(new Error('unique'), { code: 'P2002' }) });
    const { prisma } = fakePrisma();
    const e = await runOwnerAccessTx(flow, prisma as never, async (t) => {
      await access.labOrder(t).update({ where: { id: 'lo1' }, data: { status: 'SUPERSEDED', supersededBy: 'x' } });
      return access.labOrder(t).create({ data: { id: 'lo2', status: 'ISSUED' } });
    }).catch((x) => x as Error);
    expect(e).toBeInstanceOf(ApiError); expect((e as ApiError).getStatus()).toBe(409);
    expect(stores.labOrder.get('lo1')).toMatchObject({ status: 'ISSUED', supersededBy: null });
    expect(stores.labOrder.has('lo2')).toBe(false);
    expect(callLog.filter((c) => c.op === 'accessWrite' && c.key?.startsWith('comp:'))).toHaveLength(1);
  });

  it('a compensation call that fails is logged and never hides the original error (best-effort)', async () => {
    seed('labOrder', 'lo1', { status: 'ISSUED', supersededBy: null });
    failures.push({ delegate: 'labOrder', op: 'update', predicate: (a) => (a.data as Row | undefined)?.status === 'ISSUED', error: new Error('owner restore down') });
    const { prisma } = fakePrisma();
    await expect(runOwnerAccessTx(flow, prisma as never, async (t) => {
      await access.labOrder(t).update({ where: { id: 'lo1' }, data: { status: 'SUPERSEDED', supersededBy: 'x' } });
      throw new Error('original failure');
    })).rejects.toThrow('original failure');
    expect(stores.labOrder.get('lo1')!.status).toBe('SUPERSEDED'); // restore failed: stays applied, logged
    expect(errorOf().join('\n')).toContain('owner-access compensation failed');
    expect(errorOf().join('\n')).toContain('PORT_5XX'); // the peer's internal message is never leaked across the port; the failed attempt is logged
  });

  it('a created row has no inverse on the current access allow-list: rollback logs "no port-level compensation" and keeps the original error', async () => {
    const { prisma } = fakePrisma();
    await expect(runOwnerAccessTx(flow, prisma as never, async (t) => {
      await access.labOrder(t).create({ data: { id: 'lo-new', status: 'ISSUED' } });
      throw new Error('local audit failed');
    })).rejects.toThrow('local audit failed');
    expect(stores.labOrder.has('lo-new')).toBe(true); // documented limitation, logged (no delete op in ACCESS_OPS for labOrder)
    expect(warnOf().join('\n')).toContain('no port-level compensation');
    expect(callLog.filter((c) => c.op === 'accessWrite' && c.key?.startsWith('comp:'))).toHaveLength(0);
  });

  it('a tx-bound write outside any flow scope still runs as an idempotent intent (never 501) and logs that no compensation is available', async () => {
    seed('labOrder', 'lo1', { status: 'ISSUED', supersededBy: null });
    const row = await access.labOrder({ id: 'untracked-tx' }).update({ where: { id: 'lo1' }, data: { status: 'CANCELLED' } }) as Row;
    expect(row.status).toBe('CANCELLED');
    const write = callLog.find((c) => c.op === 'accessWrite')!;
    expect(write.key).toMatch(/^access:/);
    expect(warnOf().join('\n')).toContain('without compensation');
  });

  it('flag OFF: without the flow the call site keeps its own prisma.$transaction and the local access binding runs on the caller transaction', async () => {
    const localUpdate = jest.fn(async () => ({ id: 'lo1', status: 'CANCELLED' }));
    const tx = { labOrder: { update: localUpdate } };
    const prisma = { $transaction: jest.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)) };
    const local = buildAccess({} as never, { labOrder: ['findMany', 'findUnique', 'create', 'update'] as const });
    const result = await runOwnerAccessTx(undefined, prisma as never, async (t) => local.labOrder(t as never).update({ where: { id: 'lo1' }, data: { status: 'CANCELLED' } } as never));
    expect(result).toEqual({ id: 'lo1', status: 'CANCELLED' });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction.mock.calls[0]).toHaveLength(1); // exactly the original one-argument call
    expect(localUpdate).toHaveBeenCalledWith({ where: { id: 'lo1' }, data: { status: 'CANCELLED' } });
    expect(callLog).toHaveLength(0); // no HTTP client involved
    expect(warnOf().join('\n')).not.toContain('owner-access');
  });

  it('OwnerClientsModule binds the flow token for the remote deployment only (the module itself is added by the service entry point when a port is remote)', () => {
    const dm = OwnerClientsModule.register({ SEPARATION_PEER_PROVIDER_URL: 'http://provider.test', SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_OWNER_READ_PROVIDER_REMOTE: 'true' });
    const providers = (dm.providers ?? []) as Array<{ provide?: unknown }>;
    expect(providers.some((p) => p.provide === OWNER_ACCESS_FLOW)).toBe(true);
    expect((dm.exports as unknown[]).includes(OWNER_ACCESS_FLOW)).toBe(true);
  });
});
