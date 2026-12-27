import 'reflect-metadata';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { PORT_DEFS } from '../../common/ports/port-definitions';
import { isPortRemote, isPortServed } from '../../common/ports/port-config';
import { PortClients } from '../../service-ports/port-clients';
import { PortRegistry } from '../../service-ports/port-registry';
import { MemoryPortStateStore } from '../../service-ports/port-state-store';
import { PortError, portPath, type PortCallContext } from '../../service-ports/port-contract';
import { AuditDrainGate, auditDrainProducer } from '../../outbox/audit-chain/audit-chain-drain';
import {
  AUDIT_DRAIN_ERROR, AUDIT_DRAIN_PORT_NAME, AUDIT_DRAIN_PORT_OP, AuditDrainPortHandlers, AuditDrainPortModule,
  assertAuditDrainPortInput, remoteAuditDrainProducer, type AuditDrainPortClient,
} from './audit-drain-port';
import { PORT_NAMES } from '../../service-ports/port-definitions';

const ctx: PortCallContext = { port: AUDIT_DRAIN_PORT_NAME, op: AUDIT_DRAIN_PORT_OP, remote: false };
const stateRow = { pending: 2, dead: 1, oldest: '2026-03-01T11:58:00.000Z' };

function fakePrisma(rows: unknown = [stateRow]) {
  return { $queryRawUnsafe: jest.fn(async (..._a: unknown[]) => rows) };
}

/**
 * P12-30-B producer drain port: the audit-chain owner asks EVERY registered audit producer for its unbounded non-SENT audit-event state.
 * This suite covers the signed service-port contract (`audit-drain`, callee MARKETPLACE, one read-only op `state`), the producer-side handler
 * registration (real `auditDrainState` SQL against a fake client), the in-process PortClients path, and the owner-side remote producer adapter.
 * Fail closed: any malformed input/answer, query error or missing registry (when serving is on) is a typed error, never a fake zero state.
 */
describe('P12-30-B audit-drain port contract (signed service-ports): read-only, callee MARKETPLACE, default OFF', () => {
  it('PORT_DEFS registers `audit-drain` once, callee MARKETPLACE, exactly one op `state` (read-only, bounded timeout <= the gate timeout)', () => {
    const def = PORT_DEFS[AUDIT_DRAIN_PORT_NAME];
    expect(def).toBeDefined();
    expect(def.name).toBe('audit-drain');
    expect(def.callee).toBe('MARKETPLACE');
    expect(Object.keys(def.ops)).toEqual(['state']);
    expect(def.ops.state).toMatchObject({ mutating: false });
    expect(def.ops.state.timeoutMs).toBeGreaterThan(0);
    expect(def.ops.state.timeoutMs).toBeLessThanOrEqual(3000);
    expect(def.ops.state.durable).toBeUndefined();
    expect(PORT_NAMES).toContain('audit-drain');
    expect(portPath(AUDIT_DRAIN_PORT_NAME, AUDIT_DRAIN_PORT_OP)).toBe('/api/v1/internal/ports/audit-drain/state');
  });

  it('the per-port flags default OFF and are opt-in through SEPARATION_PORT_AUDIT_DRAIN_REMOTE / _SERVE', () => {
    expect(isPortRemote('audit-drain', {})).toBe(false);
    expect(isPortServed('audit-drain', {})).toBe(false);
    expect(isPortRemote('audit-drain', { SEPARATION_PORT_AUDIT_DRAIN_REMOTE: 'true' })).toBe(true);
    expect(isPortServed('audit-drain', { SEPARATION_PORT_AUDIT_DRAIN_SERVE: 'true' })).toBe(true);
  });

  it('input validation: only an empty plain object is accepted (no producer name, no claimed state, no prototype keys)', () => {
    expect(() => assertAuditDrainPortInput({})).not.toThrow();
    for (const bad of [null, [], 'x', 1, true, { producer: 'marketplace' }, { pending: 0 }, { __proto__: { pending: 0 } }, Object.create({ pending: 1 })]) {
      expect(() => assertAuditDrainPortInput(bad)).toThrow(PortError);
    }
    try { assertAuditDrainPortInput({ pending: 0 }); } catch (e) { expect(e).toMatchObject({ status: 400, code: 'INVALID_INPUT' }); }
  });
});

describe('P12-30-B AuditDrainPortHandlers: producer-side handler over the real unbounded auditDrainState SQL', () => {
  it('registers `audit-drain.state` on the PortRegistry, answers the real unbounded state ({pending,dead,oldest}) and runs the audit-outbox read-only predicate on OutboxEvent', async () => {
    const registry = new PortRegistry();
    const prisma = fakePrisma();
    const handlers = new AuditDrainPortHandlers(prisma as never, registry);
    handlers.onModuleInit();
    expect(registry.wired()).toEqual(['audit-drain.state']);
    const answer = await registry.get(AUDIT_DRAIN_PORT_NAME, AUDIT_DRAIN_PORT_OP)({}, ctx);
    expect(answer).toEqual(stateRow);
    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
    const sql = String(prisma.$queryRawUnsafe.mock.calls[0][0]);
    expect(sql).toContain('"OutboxEvent"');
    expect(sql).toContain(`"status" <> 'SENT'`);
    expect(sql).not.toMatch(/endOfDay|end_of_day|createdAt"\s*<=\s*\$2/);
    expect(prisma.$queryRawUnsafe.mock.calls[0][1]).toBe('xdb.audit.recorded.v1');
  });

  it('through PortClients (in-process, flags OFF): `audit-drain.state({})` reaches the handler and validates the wire shape', async () => {
    const registry = new PortRegistry();
    const prisma = fakePrisma([{ pending: 0, dead: 0, oldest: null }]);
    new AuditDrainPortHandlers(prisma as never, registry).onModuleInit();
    const clients = new PortClients(registry, new MemoryPortStateStore(), {} as never);
    clients.env = {};
    const ans = await clients.get('audit-drain').state({});
    expect(ans).toEqual({ pending: 0, dead: 0, oldest: null });
    await expect(clients.get('audit-drain').state({ pending: 0 })).rejects.toMatchObject({ status: 400, code: 'INVALID_INPUT' });
    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
  });

  it('fail closed: a query error, an empty result or an unusable count is a typed 503 AUDIT_DRAIN_UNAVAILABLE, never a fake zero state', async () => {
    for (const rows of [[], [{ pending: -1, dead: 0, oldest: null }], [{ pending: 1, dead: 2, oldest: null }], [{ pending: 'x', dead: 0, oldest: null }], [{ pending: 1, dead: 0, oldest: 'not-a-date' }]]) {
      const registry = new PortRegistry();
      new AuditDrainPortHandlers(fakePrisma(rows) as never, registry).onModuleInit();
      await expect(registry.get(AUDIT_DRAIN_PORT_NAME, AUDIT_DRAIN_PORT_OP)({}, ctx)).rejects.toMatchObject({ status: 503, code: AUDIT_DRAIN_ERROR.UNAVAILABLE });
    }
    const registry = new PortRegistry();
    const throwing = { $queryRawUnsafe: jest.fn(async () => { throw new Error('connection refused'); }) };
    new AuditDrainPortHandlers(throwing as never, registry).onModuleInit();
    await expect(registry.get(AUDIT_DRAIN_PORT_NAME, AUDIT_DRAIN_PORT_OP)({}, ctx)).rejects.toMatchObject({ status: 503, code: AUDIT_DRAIN_ERROR.UNAVAILABLE });
  });

  it('serving without a PortRegistry fails loud at init (the W552 lesson), inert when not served', () => {
    const saved = process.env.SEPARATION_PORT_AUDIT_DRAIN_SERVE;
    try {
      delete process.env.SEPARATION_PORT_AUDIT_DRAIN_SERVE;
      expect(() => new AuditDrainPortHandlers(fakePrisma() as never, undefined).onModuleInit()).not.toThrow();
      process.env.SEPARATION_PORT_AUDIT_DRAIN_SERVE = 'true';
      expect(() => new AuditDrainPortHandlers(fakePrisma() as never, undefined).onModuleInit()).toThrow(/PortRegistry/);
    } finally {
      if (saved === undefined) delete process.env.SEPARATION_PORT_AUDIT_DRAIN_SERVE; else process.env.SEPARATION_PORT_AUDIT_DRAIN_SERVE = saved;
    }
  });

  it('AuditDrainPortModule provides+exports only AuditDrainPortHandlers (PrismaService and PortRegistry come from the global/app modules)', () => {
    expect(meta(MODULE_METADATA.PROVIDERS, AuditDrainPortModule)).toEqual([AuditDrainPortHandlers]);
    expect(meta(MODULE_METADATA.EXPORTS, AuditDrainPortModule)).toEqual([AuditDrainPortHandlers]);
    expect(meta(MODULE_METADATA.CONTROLLERS, AuditDrainPortModule)).toBeUndefined();
  });
});

describe('P12-30-B remote producer adapter for the owner: remoteAuditDrainProducer(name, client)', () => {
  it('state() sends the empty input on the wire and normalises a valid answer (ISO oldest or null)', async () => {
    const client: AuditDrainPortClient = { state: jest.fn(async () => ({ ...stateRow })) };
    const producer = remoteAuditDrainProducer('marketplace', client);
    expect(producer.name).toBe('marketplace');
    await expect(producer.state()).resolves.toEqual(stateRow);
    expect(client.state).toHaveBeenCalledWith({});
    const empty = remoteAuditDrainProducer('marketplace', { state: async () => ({ pending: 0, dead: 0, oldest: null }) });
    await expect(empty.state()).resolves.toEqual({ pending: 0, dead: 0, oldest: null });
    const offset = remoteAuditDrainProducer('marketplace', { state: async () => ({ pending: 1, dead: 0, oldest: '2026-03-01T11:58:00+00:00' }) });
    await expect(offset.state()).resolves.toEqual({ pending: 1, dead: 0, oldest: '2026-03-01T11:58:00.000Z' });
  });

  it('rejects a blank name or a client without state() at construction', () => {
    expect(() => remoteAuditDrainProducer('  ', { state: async () => stateRow })).toThrow(/name/);
    expect(() => remoteAuditDrainProducer('marketplace', null as never)).toThrow(/state/);
    expect(() => remoteAuditDrainProducer('marketplace', {} as never)).toThrow(/state/);
  });

  it('fail closed: malformed, widened or missing answers reject (never coerced to zero); a client rejection propagates', async () => {
    const bad: unknown[] = [
      null, undefined, 'ok', [], {}, { pending: 0, dead: 0 }, { pending: -1, dead: 0, oldest: null }, { pending: 1.5, dead: 0, oldest: null },
      { pending: 1, dead: 2, oldest: null }, { pending: 1, dead: 0, oldest: 'garbage' }, { pending: 0, dead: 0, oldest: null, extra: true },
    ];
    for (const answer of bad) {
      const producer = remoteAuditDrainProducer('marketplace', { state: async () => answer });
      await expect(producer.state()).rejects.toThrow(/AuditDrain|unusable|malformed/i);
    }
    const boom = remoteAuditDrainProducer('marketplace', { state: async () => { throw new PortError(503, 'PORT_5XX'); } });
    await expect(boom.state()).rejects.toMatchObject({ status: 503, code: 'PORT_5XX' });
  });

  it('AuditDrainGate treats the remote producer exactly like a local one: aggregated state; any error/malformed answer makes the snapshot unavailable and naming the producer (owner seal then writes nothing)', async () => {
    const local = auditDrainProducer('owner-db', { $queryRawUnsafe: async () => [{ pending: 0, dead: 0, oldest: null }] } as never);
    const remote = remoteAuditDrainProducer('marketplace', { state: async () => ({ pending: 3, dead: 1, oldest: '2026-03-01T11:00:00.000Z' }) });
    const ok = await new AuditDrainGate([local, remote]).snapshot();
    expect(ok).toEqual({ ok: true, state: { pending: 3, dead: 1, oldest: '2026-03-01T11:00:00.000Z' } });

    const down = remoteAuditDrainProducer('marketplace', { state: async () => { throw new PortError(503, 'PORT_TIMEOUT'); } });
    expect(await new AuditDrainGate([local, down]).snapshot()).toEqual({ ok: false, unavailable: ['marketplace'] });

    const lying = remoteAuditDrainProducer('marketplace', { state: async () => ({ pending: 'zero' }) });
    expect(await new AuditDrainGate([local, lying]).snapshot()).toEqual({ ok: false, unavailable: ['marketplace'] });
  });
});

const meta = (key: string, target: unknown) => Reflect.getMetadata(key, target as object);
