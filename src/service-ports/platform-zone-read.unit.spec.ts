import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ZoneReads } from '../prisma/zone-reads';
import { PORT_DEFS } from '../common/ports/port-definitions';
import { isPortRemote, isPortServed } from '../common/ports/port-config';
import { OWNED_DELEGATES, ACCESS_OPS, PLATFORM_ZONE_READ_ALLOW, ZONE_READ_OPS, ZONE_READ_OWNER, isZoneReadOpAllowed } from './owner-port-catalogue';
import { OwnerClientsModule } from './owner-clients.module';
import { OwnerPortHandlers } from './owner-port-handlers';
import { PortRegistry } from './port-registry';
import type { OwnerPortRemote } from './owner-port-clients';
import { remoteZoneReader } from './owner-port-clients';
import type { PortName } from './port-contract';

/**
 * AH-C2 P12-09 (W776): the PLATFORM owner zone for ZoneReads, additive and read only. FIXTURE_TESTED: no database, no network, no data.
 * Acceptance: a model outside the allow-list is refused; an unknown owner answers a typed 503, never an empty read; the existing zones keep every read op.
 */
const ALL_OPS = [...ZONE_READ_OPS];
const ctx = { port: 'owner-read-platform' as PortName, op: 'zoneRead', remote: true };

describe('PLATFORM owner zone: catalogue', () => {
  it('PatientProfile is owned by PLATFORM, consistent with model-databases.json', () => {
    expect(ZONE_READ_OWNER.PatientProfile).toBe('PLATFORM');
    const shipped = JSON.parse(readFileSync(join(process.cwd(), 'src/model-databases.json'), 'utf8')) as Record<string, string>;
    expect(shipped.PatientProfile).toBe('PLATFORM');
  });
  it('every PLATFORM model has an explicit allow-list: only known read ops, no wildcard, no duplicates, no write', () => {
    const platformModels = Object.entries(ZONE_READ_OWNER).filter(([, z]) => z === 'PLATFORM').map(([m]) => m);
    expect(platformModels).toContain('PatientProfile');
    for (const m of platformModels) {
      const allow = (PLATFORM_ZONE_READ_ALLOW as Record<string, readonly string[] | undefined>)[m];
      expect(allow?.length ?? 0).toBeGreaterThan(0);
      expect(new Set(allow).size).toBe(allow!.length);
      for (const op of allow!) { expect(op).not.toContain('*'); expect(ALL_OPS as string[]).toContain(op); }
    }
  });
  it('PatientProfile allows exactly the four reads the Marketplace needs and refuses the rest', () => {
    for (const op of ['findUnique', 'findFirst', 'findMany', 'count']) expect(isZoneReadOpAllowed('PatientProfile', op)).toBe(true);
    for (const op of ['aggregate', 'groupBy', 'findFirstOrThrow', 'findUniqueOrThrow', 'create', 'update', 'delete', 'deleteMany', '*', '']) expect(isZoneReadOpAllowed('PatientProfile', op)).toBe(false);
  });
  it('a model without an owner is refused for every op (fail closed); a PLATFORM model without an entry would allow nothing', () => {
    for (const op of ALL_OPS) { expect(isZoneReadOpAllowed('NoSuchModel', op)).toBe(false); expect(isZoneReadOpAllowed('', op)).toBe(false); }
    for (const n of ['toString', '__proto__', 'constructor', 'hasOwnProperty']) expect(isZoneReadOpAllowed(n, 'findMany')).toBe(false); // an Object.prototype name is not a model
  });
  it('every PROVIDER and MARKETPLACE model keeps the whole read set (unchanged behaviour)', () => {
    const others = Object.entries(ZONE_READ_OWNER).filter(([, z]) => z !== 'PLATFORM');
    expect(others.length).toBeGreaterThan(40);
    for (const [m] of others) for (const op of ALL_OPS) expect(isZoneReadOpAllowed(m, op)).toBe(true);
    expect(ZONE_READ_OWNER.Provider).toBe('PROVIDER');
    expect(ZONE_READ_OWNER.GrowthCampaign).toBe('MARKETPLACE');
  });
  it('PLATFORM owns no delegates and no access ops', () => {
    expect(OWNED_DELEGATES.PLATFORM).toEqual([]);
    expect(ACCESS_OPS.PLATFORM).toEqual({});
  });
});

describe('PLATFORM owner zone: port', () => {
  it('there is exactly one platform port, read only, callee SHARED, with the zoneRead op and nothing else', () => {
    const names = Object.keys(PORT_DEFS).filter((n) => n.endsWith('-platform'));
    expect(names).toEqual(['owner-read-platform']);
    const def = PORT_DEFS['owner-read-platform' as PortName];
    expect(def.callee).toBe('SHARED');
    expect(Object.keys(def.ops)).toEqual(['zoneRead']);
    expect(def.ops.zoneRead.mutating).toBe(false);
  });
  it('is OFF by default in both directions', () => {
    expect(isPortRemote('owner-read-platform' as PortName, {})).toBe(false);
    expect(isPortServed('owner-read-platform' as PortName, {})).toBe(false);
    expect(isPortRemote('owner-read-platform' as PortName, { SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE: 'true' })).toBe(true);
  });
});

describe('PLATFORM owner zone: caller side', () => {
  const recorder = () => { const calls: Array<{ port: string; op: string; input: any }> = []; return { calls, remote: { call: async (port: string, op: string, input: unknown) => { calls.push({ port, op, input }); return { id: 'p1' }; } } as unknown as OwnerPortRemote }; };
  it('an allowed read goes to owner-read-platform, a refused op fails with 403 and never reaches the wire', async () => {
    const { calls, remote } = recorder();
    const r = remoteZoneReader(remote, 'PatientProfile') as unknown as Record<string, (a?: unknown) => Promise<unknown>>;
    await expect(r.findUnique({ where: { id: 'p1' } })).resolves.toEqual({ id: 'p1' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ port: 'owner-read-platform', op: 'zoneRead', input: { model: 'PatientProfile', op: 'findUnique' } });
    for (const op of ['aggregate', 'groupBy', 'findFirstOrThrow', 'findUniqueOrThrow']) await expect(r[op]({})).rejects.toMatchObject({ status: 403, code: 'OP_NOT_ALLOWED' });
    expect(calls).toHaveLength(1);
  });
  it('a PROVIDER model reader is unchanged: every op reaches its own port', async () => {
    const { calls, remote } = recorder();
    const r = remoteZoneReader(remote, 'Provider') as unknown as Record<string, (a?: unknown) => Promise<unknown>>;
    for (const op of ALL_OPS) await r[op]({});
    expect(calls.map((c) => c.port)).toEqual(ALL_OPS.map(() => 'owner-read-provider'));
  });
  it('ZoneReads.of answers the typed 503 when the platform port is not remote, and when the model has no owner; the remote reader only when the flag is on', () => {
    const resolver = (env: Record<string, string>) => {
      const zr = new ZoneReads();
      new OwnerClientsModule(zr, env, recorder().remote).onModuleInit();
      return zr;
    };
    expect(() => resolver({}).of('PatientProfile')).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'ZONE_READ_UNAVAILABLE' }) }));
    expect(() => resolver({}).of('NoSuchModel' as never)).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'ZONE_READ_UNAVAILABLE' }) }));
    expect(() => resolver({ KIORLY_PORT_TRANSPORT: 'http', SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE: 'true' }).of('NoSuchModel' as never)).toThrow(expect.objectContaining({ response: expect.objectContaining({ code: 'ZONE_READ_UNAVAILABLE' }) }));
    expect(typeof resolver({ SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE: 'true' }).of('PatientProfile').findUnique).toBe('function');
  });
  it('a local reader always wins over the remote one', () => {
    const zr = new ZoneReads();
    const local = { findUnique: async () => ({ id: 'local' }) } as never;
    zr.provide('PatientProfile', local);
    new OwnerClientsModule(zr, { SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE: 'true' }, recorder().remote).onModuleInit();
    expect(zr.of('PatientProfile')).toBe(local);
  });
});

describe('PLATFORM owner zone: owner side handler', () => {
  const saved: Record<string, string | undefined> = {};
  const KEYS = ['SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE', 'SEPARATION_PORT_OWNER_READ_PROVIDER_SERVE'];
  beforeAll(() => { for (const k of KEYS) saved[k] = process.env[k]; });
  afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const build = (serve: boolean, readers: Record<string, unknown> = {}) => {
    if (serve) process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE = 'true'; else delete process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE;
    delete process.env.SEPARATION_PORT_OWNER_READ_PROVIDER_SERVE;
    const zr = new ZoneReads();
    for (const [m, r] of Object.entries(readers)) zr.provide(m as never, r as never);
    const registry = new PortRegistry();
    new OwnerPortHandlers(registry, { get: () => null } as never, zr).onModuleInit();
    return registry;
  };
  const call = (registry: PortRegistry, input: unknown) => Promise.resolve(registry.get('owner-read-platform' as PortName, 'zoneRead')(input, ctx));

  it('serves nothing when the serve flag is off (default)', () => {
    expect(build(false).wired().filter((k) => k.includes('platform'))).toEqual([]);
  });
  it('registers ONLY zoneRead for the platform port: no ownedRead, accessRead, write or handle', () => {
    expect(build(true).wired().filter((k) => k.includes('platform'))).toEqual(['owner-read-platform.zoneRead']);
  });
  it('answers an allowed read from the local reader and refuses every other operation, model and shape', async () => {
    const seen: unknown[] = [];
    const registry = build(true, { PatientProfile: { findUnique: async (a: unknown) => { seen.push(a); return { id: 'p1' }; }, aggregate: async () => { throw new Error('must not run'); } }, Provider: { findMany: async () => { throw new Error('must not run'); } } });
    await expect(call(registry, { model: 'PatientProfile', op: 'findUnique', args: undefined })).resolves.toBeDefined();
    expect(seen).toHaveLength(1);
    for (const op of ['aggregate', 'groupBy', 'findFirstOrThrow', 'delete']) await expect(call(registry, { model: 'PatientProfile', op })).rejects.toMatchObject({ status: 403, code: 'OP_NOT_ALLOWED' });
    await expect(call(registry, { model: 'PatientProfile', op: '' })).rejects.toMatchObject({ status: 400 }); // an empty op never reaches a reader
    await expect(call(registry, { model: 'Provider', op: 'findMany' })).rejects.toMatchObject({ status: 403, code: 'OP_NOT_ALLOWED' }); // another zone's model is not read through this port
    await expect(call(registry, { model: 'NoSuchModel', op: 'findMany' })).rejects.toMatchObject({ status: 403 });
    await expect(call(registry, {})).rejects.toBeDefined();
    expect(seen).toHaveLength(1);
  });
  /**
   * KNOWN GAP (reviewer W787 finding F1, condition C1): the owner handler forwards `args` VERBATIM to the local reader. This test PINS that
   * behaviour so P12-10 has a regression anchor. When P12-10 adds a select allow-list, no include, a take cap, a where allow-list, owner-verified
   * tenant scoping and a non-empty allowedCallers, this test MUST be changed to assert the narrowing. Until then the serve flag
   * SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE MUST stay OFF in every environment.
   */
  it('KNOWN GAP (P12-10): args reach the local reader unchanged (include, select, unbounded take, arbitrary where); serve flag must stay OFF until narrowed', async () => {
    const seen: unknown[] = [];
    const registry = build(true, { PatientProfile: { findMany: async (a: unknown) => { seen.push(a); return []; } } });
    const args = { include: { anything: true }, select: { anyScalar: true }, take: 100000000, where: { arbitrary: { contains: 'x' } } };
    await call(registry, { model: 'PatientProfile', op: 'findMany', args });
    expect(seen).toEqual([args]);
    expect(isPortServed('owner-read-platform' as PortName, {})).toBe(false); // the default stays OFF
  });
  it('fails closed with a typed 503 (never an empty answer) when the owner has no local reader', async () => {
    const registry = build(true);
    await expect(call(registry, { model: 'PatientProfile', op: 'findMany', args: undefined })).rejects.toMatchObject({ status: 503, code: 'ZONE_READ_UNAVAILABLE' });
  });
});
