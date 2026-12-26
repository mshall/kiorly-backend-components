import { ZoneReads } from '../prisma/zone-reads';
import { PrismaService } from '../prisma/prisma.service';
import { createLocalScopedZoneReader, registerLocalPlatformScopedReaders, PlatformScopedLocalReadsAdapter } from './platform-model-reader';
import { revokeOffboardingRelationships } from './offboarding-relationship-store';
import { PLATFORM_ZONE_READ_POLICY } from './platform-zone-read-policy';
import { remoteZoneReader, OwnerPortRemote } from './owner-port-clients';
import { OwnerPortHandlers } from './owner-port-handlers';
import { SharedPortHandlers } from './shared-port-handlers';
import { PortRegistry } from './port-registry';
import { PortError, PortUnavailableError } from './port-contract';
import { PORT_DEFS } from '../common/ports/port-definitions';
import { PortClients } from './port-clients';
import { MemoryPortStateStore } from './port-state-store';
import { validateOffboardingRevokeInput } from './offboarding-revoke-contract';

const ROW = {
  id: 'rel1', type: 'OWNS', sourceKind: 'ACCOUNT', sourceId: 'sub-1', targetKind: 'ORGANIZATION', targetId: 'org-1',
  branchId: null, allBranches: false, permissions: [], restrictions: null, status: 'ACTIVE',
  validFrom: new Date('2026-01-01T00:00:00.000Z'), validTo: new Date('2027-01-01T00:00:00.000Z'), evidenceRef: 'ev-1',
};

describe('P12-13b BC companion: scoped IdentityRelationship zoneRead wiring (red first)', () => {
  it('policy + catalogue: IdentityRelationship registered PLATFORM, findMany-only allow-list, scoped policy 14 columns', () => {
    expect(PLATFORM_ZONE_READ_POLICY.IdentityRelationship.scoped).toBeDefined();
    const { ZONE_READ_OWNER, PLATFORM_ZONE_READ_ALLOW, isZoneReadOpAllowed } = require('../common/ports/owner-port-catalogue');
    expect(ZONE_READ_OWNER.IdentityRelationship).toBe('PLATFORM');
    expect(PLATFORM_ZONE_READ_ALLOW.IdentityRelationship).toEqual(['findMany']);
    expect(isZoneReadOpAllowed('IdentityRelationship', 'findMany')).toBe(true);
    expect(isZoneReadOpAllowed('IdentityRelationship', 'count')).toBe(false);
    expect(isZoneReadOpAllowed('IdentityRelationship', 'findUnique')).toBe(false);
  });

  it('remoteZoneReader: findMany forwards scope on wire; other ops refused locally with 0 HTTP calls; PatientProfile payload unchanged', async () => {
    const remote = { call: jest.fn(async () => [ROW]) };
    const r: any = remoteZoneReader(remote as never, 'IdentityRelationship');
    await r.findMany({ where: { sourceId: 'sub-1' } }, { kind: 'ENTITY_SET', ids: ['sub-1'] });
    expect(remote.call).toHaveBeenCalledTimes(1);
    const [port, op, input] = remote.call.mock.calls[0] as any;
    expect(port).toBe('owner-read-platform');
    expect(op).toBe('zoneRead');
    expect(input.model).toBe('IdentityRelationship');
    expect(input.scope).toEqual({ kind: 'ENTITY_SET', ids: ['sub-1'] });
    await expect(r.count({})).rejects.toMatchObject({ status: 403, code: 'OP_NOT_ALLOWED' });
    expect(remote.call).toHaveBeenCalledTimes(1);

    const ppRemote = { call: jest.fn(async () => []) };
    await (remoteZoneReader(ppRemote as never, 'PatientProfile') as any).findMany({ where: { sub: 's1' } });
    const ppInput = (ppRemote.call.mock.calls[0] as any)[2];
    expect(Object.keys(ppInput).sort()).toEqual(['args', 'model', 'op']);
  });

  it('server zoneRead scoped branch: enforces ENTITY_SET, runs enforceEntitySetScope then projectPlatformRow (extra columns dropped), decodes Dates over codec', async () => {
    const prevServe = process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE;
    process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE = 'true';
    try {
      const fullRow = { ...ROW, reason: 'internal reason', requestedBy: 'reviewer-sub', createdAt: new Date() };
      const findMany = jest.fn(async (_args?: Record<string, unknown>) => [fullRow]);
      const fakePrisma = { identityRelationship: { findMany } } as unknown as PrismaService;
      const registry = new PortRegistry();
      new OwnerPortHandlers(registry, { get: () => fakePrisma } as never, new ZoneReads()).onModuleInit();
      const transport = { call: async (_def: unknown, _op: string, input: unknown) => (registry.get('owner-read-platform', 'zoneRead') as any)(input) };
      const remote = new OwnerPortRemote(transport as never);
      const reader: any = remoteZoneReader(remote, 'IdentityRelationship');
      const out = await reader.findMany({ where: { sourceKind: 'ACCOUNT', sourceId: 'sub-1', status: 'ACTIVE' }, select: { type: true, validTo: true } }, { kind: 'ENTITY_SET', ids: ['sub-1'] });
      expect(out).toHaveLength(1);
      expect(Object.keys(out[0]).sort()).toEqual(['type', 'validTo']);
      expect(out[0].validTo).toBeInstanceOf(Date);
      expect((findMany.mock.calls[0]?.[0] as Record<string, unknown>).select).toEqual({ type: true, validTo: true, sourceId: true, targetId: true });

      // default select (omitted) = 14 columns only, never reason/requestedBy/createdAt
      const def = await reader.findMany({ where: { sourceKind: 'ACCOUNT', sourceId: 'sub-1' } }, { kind: 'ENTITY_SET', ids: ['sub-1'] });
      expect(Object.keys(def[0]).sort()).toHaveLength(14);
      expect(def[0].reason).toBeUndefined();
      expect(def[0].requestedBy).toBeUndefined();

      // row outside scope refuses whole response with 403 TENANT_SCOPE_MISMATCH
      findMany.mockResolvedValueOnce([{ ...fullRow, sourceId: 'sub-2', targetId: 'other-org' }]);
      await expect(reader.findMany({ where: { sourceKind: 'ACCOUNT' } }, { kind: 'ENTITY_SET', ids: ['sub-1'] })).rejects.toMatchObject({ status: 403, code: 'TENANT_SCOPE_MISMATCH' });

      // missing scope refused 400 INVALID_INPUT
      await expect(reader.findMany({ where: { sourceKind: 'ACCOUNT' } })).rejects.toMatchObject({ status: 400, code: 'INVALID_INPUT' });
      // non-allow-listed op refused with 0 reader calls
      const callsBefore = findMany.mock.calls.length;
      await expect(reader.findFirst({ where: { sourceId: 'sub-1' } })).rejects.toMatchObject({ status: 403, code: 'OP_NOT_ALLOWED' });
      expect(findMany.mock.calls.length).toBe(callsBefore);
    } finally {
      if (prevServe === undefined) delete process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE; else process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE = prevServe;
    }
  });

  it('registerLocalPlatformScopedReaders and PlatformScopedLocalReadsAdapter register local reader ONLY when owner-read-platform is NOT remote (kills guard-removal mutant)', async () => {
    const fakePrisma = { identityRelationship: { findMany: async () => [{ ...ROW, reason: 'secret-reason' }] } } as unknown as PrismaService;
    const remoteReads = new ZoneReads();
    registerLocalPlatformScopedReaders(remoteReads, fakePrisma, { SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE: 'true' });
    expect(remoteReads.has('IdentityRelationship')).toBe(false);

    const localReads = new ZoneReads();
    registerLocalPlatformScopedReaders(localReads, fakePrisma, {});
    expect(localReads.has('IdentityRelationship')).toBe(true);
    const okLocal: any = await localReads.of('IdentityRelationship').findMany({ where: { sourceId: 'sub-1' } }, { kind: 'ENTITY_SET', ids: ['sub-1'] });
    expect(okLocal[0].reason).toBeUndefined();
    await expect(localReads.of('IdentityRelationship').findMany({ where: { sourceId: 'sub-1' } }, { kind: 'ENTITY_SET', ids: ['other'] })).rejects.toMatchObject({ status: 403, code: 'TENANT_SCOPE_MISMATCH' });

    const prevRemote = process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE;
    try {
      process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE = 'true';
      const aRemote = new ZoneReads();
      new PlatformScopedLocalReadsAdapter(aRemote, fakePrisma).onModuleInit();
      expect(aRemote.has('IdentityRelationship')).toBe(false);
      delete process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE;
      const aLocal = new ZoneReads();
      new PlatformScopedLocalReadsAdapter(aLocal, fakePrisma).onModuleInit();
      expect(aLocal.has('IdentityRelationship')).toBe(true);
    } finally {
      if (prevRemote === undefined) delete process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE; else process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE = prevRemote;
    }
  });

  it('served scoped branch answers typed 503 OWNER_BINDING_UNAVAILABLE when PrismaService binding is missing (moduleRef.get throws)', async () => {
    const prevServe = process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE;
    process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE = 'true';
    try {
      const registry = new PortRegistry();
      new OwnerPortHandlers(registry, { get: () => { throw new Error('UnknownElementException'); } } as never, new ZoneReads()).onModuleInit();
      const transport = { call: async (_def: unknown, _op: string, input: unknown) => (registry.get('owner-read-platform', 'zoneRead') as any)(input) };
      const reader: any = remoteZoneReader(new OwnerPortRemote(transport as never), 'IdentityRelationship');
      await expect(reader.findMany({ where: { sourceId: 'sub-1' } }, { kind: 'ENTITY_SET', ids: ['sub-1'] })).rejects.toMatchObject({ status: 503, code: 'OWNER_BINDING_UNAVAILABLE' });
    } finally {
      if (prevServe === undefined) delete process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE; else process.env.SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE = prevServe;
    }
  });

  it('local ZoneReads reader path applies the same scope policy when owner-read-platform is not remote (monolith parity)', async () => {
    const fakePrisma = { identityRelationship: { findMany: async () => [{ ...ROW, reason: 'x' }] } } as unknown as PrismaService;
    const local: any = createLocalScopedZoneReader(fakePrisma);
    const ok = await local.findMany({ where: { sourceId: 'sub-1' } }, { kind: 'ENTITY_SET', ids: ['sub-1'] });
    expect(ok).toHaveLength(1);
    expect(ok[0].reason).toBeUndefined();
    const zr = new ZoneReads();
    zr.provide('IdentityRelationship', local as never);
    await expect(zr.of('IdentityRelationship').findMany({ where: { sourceId: 'sub-1' } } as never, { kind: 'ENTITY_SET', ids: ['other'] } as never)).rejects.toMatchObject({ status: 403, code: 'TENANT_SCOPE_MISMATCH' });
  });
});

describe('P12-13b BC companion: offboardingRevokeRelationships named command (M4, red first)', () => {
  const good = { transitionId: 'tr-1', subjectPairs: [{ sourceKind: 'PRACTITIONER', sourceId: 'prac-1' }, { sourceKind: 'ACCOUNT', sourceId: 'sub-1' }], targetIds: ['org-1', 'fac-1'], nowIso: '2026-12-27T10:00:00.000Z' };

  it('op registered mutating, timeout 10s, non-durable (never outbox-queued on peer down)', async () => {
    const def: any = (PORT_DEFS['patient-identity'].ops as any).offboardingRevokeRelationships;
    expect(def).toMatchObject({ mutating: true, timeoutMs: 10000 });
    expect(def.durable).toBeFalsy();
    const enqueue = jest.fn(async () => undefined);
    const transport = { call: async () => { throw new PortUnavailableError('PORT_NETWORK', 'down'); } };
    const clients = new PortClients(new PortRegistry(), new MemoryPortStateStore(), transport as never, { enqueue, register: jest.fn() } as never, {} as never);
    (clients as any).env = { SEPARATION_PORT_PATIENT_IDENTITY_REMOTE: 'true' };
    await expect(clients.call('patient-identity', 'offboardingRevokeRelationships', good, { idempotencyKey: 'offb-k1' })).rejects.toBeInstanceOf(PortUnavailableError);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('validateOffboardingRevokeInput closed contract (no caller where/data, bounded lists, strict ISO time, no value echo)', () => {
    const v = validateOffboardingRevokeInput(good);
    expect(v.transitionId).toBe('tr-1');
    expect(v.subjectPairs).toHaveLength(2);
    for (const bad of [
      { ...good, where: { id: 'x' } }, { ...good, data: {} },
      { ...good, subjectPairs: [] }, { ...good, subjectPairs: Array.from({ length: 5 }, () => good.subjectPairs[0]) },
      { ...good, subjectPairs: [{ sourceKind: 'ORGANIZATION', sourceId: 'o1' }] },
      { ...good, targetIds: [] }, { ...good, targetIds: Array.from({ length: 201 }, (_, i) => `t${i}`) },
      { ...good, nowIso: 'not-a-date' }, { ...good, nowIso: '2026-02-31T00:00:00.000Z' },
      { ...good, transitionId: '' },
    ]) {
      try { validateOffboardingRevokeInput(bad); throw new Error('expected refusal'); } catch (e) {
        expect(e).toBeInstanceOf(PortError);
        expect((e as PortError).status).toBe(400);
        expect(JSON.stringify([(e as Error).message, (e as PortError).extra])).not.toContain('2026-02-31');
      }
    }
  });

  it('SharedPortHandlers registers op ONLY when patient-identity SERVE is on; store executes exact fixed updateMany predicate and returns { count } only', async () => {
    const prevServe = process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE;
    process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE = 'false';
    const updateMany = jest.fn(async (_args?: Record<string, unknown>) => ({ count: 4 }));
    const fakePrisma = { identityRelationship: { updateMany } } as unknown as PrismaService;
    try {
      const nonServing = new PortRegistry();
      new SharedPortHandlers(nonServing, {} as never, {} as never, {} as never, {} as never, undefined, fakePrisma).onModuleInit();
      expect(nonServing.has('patient-identity', 'offboardingRevokeRelationships')).toBe(false);
      expect(nonServing.has('patient-identity', 'guardianDependantIds')).toBe(true);
      process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE = 'true';
    } finally {
      if (prevServe === undefined) delete process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE; else process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE = prevServe;
    }
    const prevServe2 = process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE;
    process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE = 'true';
    try {
    const registry = new PortRegistry();
    new SharedPortHandlers(registry, {} as never, {} as never, {} as never, {} as never, undefined, fakePrisma).onModuleInit();
    const out = await (registry.get('patient-identity', 'offboardingRevokeRelationships') as any)(good, { port: 'patient-identity', op: 'offboardingRevokeRelationships' });
    expect(out).toEqual({ count: 4 });
    expect(updateMany).toHaveBeenCalledTimes(1);
    const call = updateMany.mock.calls[0]?.[0] as any;
    expect(call.where.status.in).toEqual(['ACTIVE', 'SUSPENDED', 'PENDING_COUNTERPARTY', 'UNDER_VERIFICATION']);
    expect(call.where.type.in).toEqual(['EMPLOYED_BY', 'WORKS_AT', 'MEMBER_OF', 'CONTRACTS_WITH', 'DELEGATED_ACCESS']);
    expect(call.where.OR).toEqual([{ sourceKind: 'PRACTITIONER', sourceId: 'prac-1' }, { sourceKind: 'ACCOUNT', sourceId: 'sub-1' }]);
    expect(call.where.targetId).toEqual({ in: ['org-1', 'fac-1'] });
    expect(call.data.status).toBe('REVOKED');
    expect(call.data.reason).toBe('OFFBOARDED');
    expect(call.data.validTo).toEqual(new Date('2026-12-27T10:00:00.000Z'));

    const revokeDirect = await revokeOffboardingRelationships(fakePrisma, validateOffboardingRevokeInput(good));
    expect(revokeDirect).toEqual({ count: 4 });
    } finally {
      if (prevServe2 === undefined) delete process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE; else process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE = prevServe2;
    }
  });
});
