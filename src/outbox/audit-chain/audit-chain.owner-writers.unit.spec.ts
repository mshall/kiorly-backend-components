import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../../prisma/prisma.service';
import { AUDIT_CHAIN_COMMS, AUDIT_CHAIN_IDS, AUDIT_CHAIN_KIORLY, AUDIT_CHAIN_OWNER, AUDIT_CHAIN_READER, AuditChainOwner, AuditOwnerUnavailableError, assertAuditChainId, auditChainSealResourceId, AUDIT_CHAIN_SEAL_ACTION, type AuditChainLatest, type AuditChainLatestInput, type AuditChainOwnerLike, type AuditChainSealInput, type AuditChainSealResult, type AuditChainVerifyInput, type AuditChainVerifyResult } from './audit-chain-public';
import { AuditChainOwnerModule } from './audit-chain.module';
import { AuditChainSealTimer } from './audit-chain-timer';
import { auditDrainProducer, type AuditDrainProducer } from './audit-chain-drain';
import { AuditIntegrityService, AUDIT_ORG } from '../../ops/audit-integrity.service';
import { CommsAuditChain, COMMS_AUDIT_CHAIN } from '../../comms/comms-audit';
import { CommsAdminService } from '../../comms/comms-admin.service';
import { InternalDashboardsService } from '../../ops/internal-dashboards.service';
import { ROLES_KEY, STEP_UP_KEY } from '../../common/auth';
import { AuditIntegrityController } from '../../ops/audit-integrity.controller';
import { CommsAdminController } from '../../comms/comms-admin.controller';
import { InternalDashboardsController } from '../../ops/internal-dashboards.controller';

const T = new Date('2026-03-01T12:00:00.000Z');

function fakePrisma(over: { count?: number; findFirst?: (a: any) => any } = {}) {
  return {
    auditChainCheckpoint: {
      findFirst: jest.fn(async (args: any) => (over.findFirst ? over.findFirst(args) : null)),
      findMany: jest.fn(async () => []),
      createMany: jest.fn(async () => ({ count: 0 })),
    },
    auditLog: { findMany: jest.fn(async () => []), count: jest.fn(async () => over.count ?? 0), create: jest.fn(async () => ({ id: 'written' })) },
    $queryRawUnsafe: jest.fn(async () => []),
  };
}
const okResult = (chain: 'kiorly' | 'comms'): AuditChainVerifyResult => ({ ok: true, checkpoints: 1, sealedRows: 2, unsealedRows: 1, failures: [], lastSealedAt: T, verifiedAt: T.toISOString(), chain, pendingDrain: null, pendingDrainState: null });
function fakeOwner() {
  return {
    seal: jest.fn(async (i: AuditChainSealInput): Promise<AuditChainSealResult> => ({ sealed: true, seq: 1, rows: 2, upTo: T, chainHash: 'h', chain: i.chain })),
    verify: jest.fn(async (i: AuditChainVerifyInput): Promise<AuditChainVerifyResult> => okResult(i.chain)),
    latest: jest.fn(async (i: AuditChainLatestInput): Promise<AuditChainLatest | null> => ({ orgId: i.chain, seq: 4, upToAt: T, rowCount: 40 })),
  } satisfies AuditChainOwnerLike;
}

describe('P12-30 constants and owner chain contract (unchanged labels, unchanged seal rows)', () => {
  it('chain labels stay kiorly / comms; seal actions and resourceIds are the ones the two writers wrote before', () => {
    expect(AUDIT_ORG).toBe('kiorly');
    expect(COMMS_AUDIT_CHAIN).toBe('comms');
    expect(AUDIT_CHAIN_KIORLY).toBe('kiorly');
    expect(AUDIT_CHAIN_COMMS).toBe('comms');
    expect(AUDIT_CHAIN_IDS).toEqual(['kiorly', 'comms']);
    expect(AUDIT_CHAIN_SEAL_ACTION).toEqual({ kiorly: 'audit.seal', comms: 'comms.audit_seal' });
    expect(auditChainSealResourceId('kiorly', 7)).toBe('7');
    expect(auditChainSealResourceId('comms', 7)).toBe('comms:7');
    expect(assertAuditChainId('kiorly')).toBe('kiorly');
    expect(() => assertAuditChainId('other')).toThrow(/audit chain must be one of/);
    expect(() => assertAuditChainId(undefined)).toThrow(/audit chain must be one of/);
    expect(new AuditOwnerUnavailableError(new Error('x'))).toMatchObject({ code: 'AUDIT_OWNER_UNAVAILABLE', name: 'AuditOwnerUnavailableError' });
  });
});

describe('P12-30 AuditChainOwner input validation and read/verify surface (unit; real seal path in audit-chain-owner.outbox-db.spec.ts)', () => {
  it('rejects a missing/unknown chain, a blank actor, a negative margin and an invalid clock before any read or write', async () => {
    const db = fakePrisma();
    const o = new AuditChainOwner(db as never, []);
    await expect(o.seal(null as never)).rejects.toThrow(/input is required/);
    await expect(o.seal({ chain: 'x' as never, actor: 'a' })).rejects.toThrow(/audit chain must be one of/);
    await expect(o.seal({ chain: 'kiorly', actor: '  ' })).rejects.toThrow(/actor/);
    await expect(o.seal({ chain: 'kiorly', actor: 'a', marginMs: -1 })).rejects.toThrow(/marginMs/);
    await expect(o.seal({ chain: 'kiorly', actor: 'a', now: () => new Date('nope') })).rejects.toThrow(/valid Date/);
    await expect(o.verify({ chain: 'x' as never })).rejects.toThrow(/audit chain must be one of/);
    await expect(o.verify({ chain: 'kiorly', marginMs: Number.NaN })).rejects.toThrow(/marginMs/);
    await expect(o.verify({ chain: 'kiorly', now: () => new Date('nope') })).rejects.toThrow(/valid Date/);
    await expect(o.latest({ chain: 'x' as never })).rejects.toThrow(/audit chain must be one of/);
    await expect(o.latest(null as never)).rejects.toThrow(/input is required/);
    expect(db.auditChainCheckpoint.findFirst).not.toHaveBeenCalled();
    expect(db.auditChainCheckpoint.createMany).not.toHaveBeenCalled();
    expect(db.auditLog.create).not.toHaveBeenCalled();
    expect(() => new AuditChainOwner(db as never, [], { marginMs: -1 })).toThrow(/marginMs/);
    expect(() => new AuditChainOwner(db as never, [], { now: 'x' as never })).toThrow(/now must be a function/);
  });

  it('seal with no registered producer or a pending state without a usable oldest writes nothing and reports DRAIN_UNAVAILABLE / PENDING_DRAIN with the last seq', async () => {
    const db = fakePrisma({ findFirst: (a) => (a.where.orgId === 'kiorly' ? { seq: 4, upToAt: T, upToId: 'x', rowCount: 1, chainHash: 'h', prevChainHash: 'g' } : null) });
    const tx = jest.fn(async () => { throw new Error('transaction must not start'); });
    const none = new AuditChainOwner({ ...(db as any), $transaction: tx }, []);
    expect(await none.seal({ chain: 'kiorly', actor: 'sa1', marginMs: 60_000, now: () => T })).toEqual({ sealed: false, reason: 'DRAIN_UNAVAILABLE', seq: 4, chain: 'kiorly', unavailableProducers: ['<no audit producer registered>'] });
    const heldProducer: AuditDrainProducer = { name: 'p1', state: async () => ({ pending: 2, dead: 1, oldest: null }) };
    const held = new AuditChainOwner({ ...(db as any), $transaction: tx }, [heldProducer]);
    expect(await held.seal({ chain: 'kiorly', actor: 'sa1', marginMs: 60_000, now: () => T })).toEqual({ sealed: false, reason: 'PENDING_DRAIN', seq: 4, chain: 'kiorly', pendingDrain: { pending: 2, dead: 1, oldest: null } });
    expect(tx).not.toHaveBeenCalled();
    expect(db.auditLog.create).not.toHaveBeenCalled();
    expect(db.auditChainCheckpoint.createMany).not.toHaveBeenCalled();
  });

  it('verify: additive pendingDrain / pendingDrainState wiring (DRAIN_UNAVAILABLE when no producer; PENDING_DRAIN when pending; clean+sealed -> null; clean with an unsealed tail beyond the margin -> marker {0,0,null})', async () => {
    const none = new AuditChainOwner(fakePrisma() as never, []);
    const vu = await none.verify({ chain: 'kiorly', marginMs: 60_000, now: () => T });
    expect(vu).toMatchObject({ ok: true, chain: 'kiorly', checkpoints: 0, sealedRows: 0, unsealedRows: 0, failures: [], lastSealedAt: null, verifiedAt: T.toISOString(), pendingDrain: null, pendingDrainState: 'DRAIN_UNAVAILABLE' });
    expect(vu.drainUnavailableProducers).toEqual(['<no audit producer registered>']);

    const pending = new AuditChainOwner(fakePrisma() as never, [{ name: 'p', state: async () => ({ pending: 2, dead: 1, oldest: '2026-03-01T11:58:00.000Z' }) }]);
    const vp = await pending.verify({ chain: 'comms', marginMs: 60_000, now: () => T });
    expect(vp).toMatchObject({ ok: true, chain: 'comms', failures: [], pendingDrain: { pending: 2, dead: 1, oldest: '2026-03-01T11:58:00.000Z' }, pendingDrainState: 'PENDING_DRAIN' });

    const clean = new AuditChainOwner(fakePrisma() as never, [{ name: 'p', state: async () => ({ pending: 0, dead: 0, oldest: null }) }]);
    const vc = await clean.verify({ chain: 'kiorly', marginMs: 60_000, now: () => T });
    expect(vc).toMatchObject({ ok: true, failures: [], pendingDrain: null, pendingDrainState: null });

    const tail = new AuditChainOwner(fakePrisma({ count: 3 }) as never, [{ name: 'p', state: async () => ({ pending: 0, dead: 0, oldest: null }) }]);
    const vt = await tail.verify({ chain: 'kiorly', marginMs: 60_000, now: () => T });
    expect(vt).toMatchObject({ ok: true, failures: [], pendingDrain: { pending: 0, dead: 0, oldest: null }, pendingDrainState: 'PENDING_DRAIN' });
  });

  it('latest: maps the row for the requested chain; a database error is the typed AuditOwnerUnavailableError (never null)', async () => {
    const row = { orgId: 'kiorly', seq: 4, upToAt: T, rowCount: 40 };
    const db = fakePrisma({ findFirst: (a) => (a.where.orgId === 'kiorly' ? row : null) });
    const o = new AuditChainOwner(db as never, []);
    expect(await o.latest({ chain: 'kiorly' })).toEqual({ orgId: 'kiorly', seq: 4, upToAt: T, rowCount: 40 });
    expect(await o.latest({ chain: 'comms' })).toBeNull();
    expect(db.auditChainCheckpoint.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { orgId: 'kiorly' }, orderBy: { seq: 'desc' } }));

    const boom = new AuditChainOwner(fakePrisma({ findFirst: () => { throw new Error('connection refused'); } }) as never, []);
    await expect(boom.latest({ chain: 'kiorly' })).rejects.toBeInstanceOf(AuditOwnerUnavailableError);
    await expect(boom.latest({ chain: 'kiorly' })).rejects.toMatchObject({ code: 'AUDIT_OWNER_UNAVAILABLE' });
    const badDate = new AuditChainOwner(fakePrisma({ findFirst: () => ({ orgId: 'kiorly', seq: 1, upToAt: 'garbage', rowCount: 1 }) }) as never, []);
    await expect(badDate.latest({ chain: 'kiorly' })).rejects.toBeInstanceOf(AuditOwnerUnavailableError);
  });
});

describe('P12-30 owner composition module + the two writers (fail closed when no owner chain is bound)', () => {
  it('AuditChainOwnerModule.forRoot binds the global AUDIT_CHAIN_OWNER and AUDIT_CHAIN_READER over the plain PrismaService; validates options; optional comms timer', async () => {
    expect(() => AuditChainOwnerModule.forRoot(undefined as never)).toThrow(/options are required/);
    expect(() => AuditChainOwnerModule.forRoot({} as never)).toThrow(/producers is required/);
    expect(() => AuditChainOwnerModule.forRoot({ producers: null } as never)).toThrow(/producers is required/);
    const dyn = AuditChainOwnerModule.forRoot({ producers: [] });
    expect(dyn.global).toBe(true);
    expect(dyn.exports).toEqual(expect.arrayContaining([AUDIT_CHAIN_OWNER, AUDIT_CHAIN_READER]));

    const prisma = fakePrisma();
    let factorySaw: unknown;
    @Global() @Module({ providers: [{ provide: PrismaService, useValue: prisma }], exports: [PrismaService] }) class FakePrismaGlobalModule {}
    const ref = await Test.createTestingModule({
      imports: [FakePrismaGlobalModule, AuditChainOwnerModule.forRoot({ producers: (p) => { factorySaw = p; return [auditDrainProducer('owner-db', p as never)]; }, commsTimer: { intervalMs: 123456, onAlert: () => undefined } })],
    }).compile();
    const ownerInstance = ref.get<AuditChainOwnerLike>(AUDIT_CHAIN_OWNER);
    expect(ownerInstance).toBeInstanceOf(AuditChainOwner);
    expect(ref.get(AUDIT_CHAIN_READER)).toBe(ownerInstance);
    expect(factorySaw).toBe(prisma);
    const timer = ref.get(AuditChainSealTimer);
    expect(timer).toBeInstanceOf(AuditChainSealTimer);
    await ref.close();

    const noTimer = await Test.createTestingModule({ imports: [FakePrismaGlobalModule, AuditChainOwnerModule.forRoot({ producers: [] })] }).compile();
    expect(() => noTimer.get(AuditChainSealTimer, { strict: false })).toThrow();
    await noTimer.close();
  });

  it('AuditIntegrityService / CommsAuditChain delegate to the bound owner chain with the right chain label and today-matching arguments', async () => {
    const o = fakeOwner();
    const svc = new AuditIntegrityService({} as never, o);
    await expect(svc.seal('sa1', 5000, () => T)).resolves.toMatchObject({ sealed: true, chain: 'kiorly' });
    expect(o.seal).toHaveBeenCalledWith({ chain: 'kiorly', actor: 'sa1', marginMs: 5000, now: expect.any(Function) });
    await expect(svc.verify(() => T)).resolves.toMatchObject({ ok: true, chain: 'kiorly', pendingDrain: null, pendingDrainState: null });
    expect(o.verify).toHaveBeenCalledWith({ chain: 'kiorly', now: expect.any(Function) });
    await expect(svc.latest()).resolves.toMatchObject({ orgId: 'kiorly', seq: 4 });
    expect(o.latest).toHaveBeenLastCalledWith({ chain: 'kiorly' });
    await svc.latest({ chain: 'comms' });
    expect(o.latest).toHaveBeenLastCalledWith({ chain: 'comms' });

    const comms = new CommsAuditChain({} as never, o);
    await comms.seal('system:comms');
    expect(o.seal).toHaveBeenLastCalledWith({ chain: 'comms', actor: 'system:comms', marginMs: 60_000, now: undefined });
    await comms.verify(() => T);
    expect(o.verify).toHaveBeenLastCalledWith({ chain: 'comms', now: expect.any(Function) });

    const admin = new CommsAdminService({} as never, o);
    expect(admin.auditChain).toBeInstanceOf(CommsAuditChain);
    await admin.auditChain.seal('sa1');
    expect(o.seal).toHaveBeenLastCalledWith({ chain: 'comms', actor: 'sa1', marginMs: 60_000, now: undefined });
  });

  it('unbound composition: seal returns DRAIN_UNAVAILABLE and writes nothing (no ungated two-insert seal, no old direct auditChainCheckpoint.create)', async () => {
    const prisma = fakePrisma();
    const svc = new AuditIntegrityService(prisma as never);
    await expect(svc.seal('sa1')).resolves.toEqual({ sealed: false, reason: 'DRAIN_UNAVAILABLE', seq: 0, chain: 'kiorly', unavailableProducers: ['<no audit producer registered>'] });
    const comms = new CommsAuditChain(prisma as never);
    await expect(comms.seal('system:comms')).resolves.toEqual({ sealed: false, reason: 'DRAIN_UNAVAILABLE', seq: 0, chain: 'comms', unavailableProducers: ['<no audit producer registered>'] });
    const admin = new CommsAdminService(prisma as never);
    await expect(admin.auditChain.seal('sa1')).resolves.toMatchObject({ sealed: false, reason: 'DRAIN_UNAVAILABLE', chain: 'comms' });
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
    expect(prisma.auditChainCheckpoint.createMany).not.toHaveBeenCalled();
  });

  it('Nest DI: the owner module injects the chain owner into both writers; without it they stay fail closed', async () => {
    const prisma = fakePrisma();
    @Global() @Module({ providers: [{ provide: PrismaService, useValue: prisma }], exports: [PrismaService] }) class FakePrismaGlobalModule {}
    const bound = await Test.createTestingModule({ imports: [FakePrismaGlobalModule, AuditChainOwnerModule.forRoot({ producers: [] })], providers: [AuditIntegrityService, CommsAdminService] }).compile();
    const svc = bound.get(AuditIntegrityService);
    await expect(svc.seal('sa1')).resolves.toMatchObject({ sealed: false, reason: 'DRAIN_UNAVAILABLE', chain: 'kiorly', unavailableProducers: ['<no audit producer registered>'] });
    const admin = bound.get(CommsAdminService);
    await expect(admin.auditChain.seal('sa1')).resolves.toMatchObject({ sealed: false, reason: 'DRAIN_UNAVAILABLE', chain: 'comms' });
    await bound.close();

    const unbound = await Test.createTestingModule({ imports: [FakePrismaGlobalModule], providers: [AuditIntegrityService, CommsAdminService] }).compile();
    await expect(unbound.get(AuditIntegrityService).seal('sa1')).resolves.toMatchObject({ sealed: false, reason: 'DRAIN_UNAVAILABLE' });
    await expect(unbound.get(CommsAdminService).auditChain.seal('sa1')).resolves.toMatchObject({ sealed: false, reason: 'DRAIN_UNAVAILABLE' });
    await unbound.close();
  });
});

describe('P12-30 A8 legal dashboard auditSeal card: owner read op scoped to kiorly; null only when reachable and empty; unavailable otherwise', () => {
  const user: any = { sub: 'u1', roles: ['kiorly_legal'] };
  function service(reader?: any) {
    const prisma = fakePrisma();
    prisma.auditChainCheckpoint.findFirst = jest.fn(async () => { throw new Error('the dashboard must never read AuditChainCheckpoint directly'); }) as any;
    (prisma as any).consentRecord = { groupBy: jest.fn(async () => []) };
    (prisma as any).dataRequest = { groupBy: jest.fn(async () => []), count: jest.fn(async () => 0) };
    (prisma as any).auditLog.create = jest.fn(async () => ({}));
    const svc = new InternalDashboardsService(prisma as never, {} as never, {} as never, undefined, undefined, undefined, reader);
    return { svc, prisma };
  }
  const card = (d: any) => d.sections.find((s: any) => s.id === 'auditSeal');

  it('reachable with a kiorly checkpoint: shows the kiorly seq and upToAt date only (never the larger comms seq 9); the reader is asked for kiorly', async () => {
    const reader = { latest: jest.fn(async () => ({ orgId: 'kiorly', seq: 4, upToAt: T, rowCount: 40 })) };
    const { svc, prisma } = service(reader);
    const d = await svc.dashboard(user, 'legal');
    expect(reader.latest).toHaveBeenCalledWith({ chain: 'kiorly' });
    expect(card(d)).toEqual({ id: 'auditSeal', figures: [{ key: 'lastSealSeq', value: 4 }, { key: 'sealedUpTo', value: '2026-03-01' }] });
    expect(prisma.auditChainCheckpoint.findFirst).not.toHaveBeenCalled();
  });

  it('reachable and the kiorly chain has no checkpoint yet: null values (never sealed) as before', async () => {
    const reader = { latest: jest.fn(async () => null) };
    const d = await service(reader).svc.dashboard(user, 'legal');
    expect(card(d)).toEqual({ id: 'auditSeal', figures: [{ key: 'lastSealSeq', value: null }, { key: 'sealedUpTo', value: null }] });
  });

  it('owner unavailable (typed error or any read failure): explicit state unavailable, never null/0/[] as never sealed; the rest of the legal dashboard stays', async () => {
    const reader = { latest: jest.fn(async () => { throw new AuditOwnerUnavailableError(new Error('down')); }) };
    const { svc } = service(reader);
    const d = await svc.dashboard(user, 'legal');
    expect(card(d)).toEqual({ id: 'auditSeal', state: 'unavailable', figures: [] });
    expect(d.sections.map((s: any) => s.id)).toEqual(['dpaStatus', 'auditSeal', 'regulatoryChecklist']);
    const hard = { latest: jest.fn(async () => { throw new Error('timeout'); }) };
    expect(card(await service(hard).svc.dashboard(user, 'legal'))).toEqual({ id: 'auditSeal', state: 'unavailable', figures: [] });
  });

  it('no owner chain reader bound: explicit unavailable (fail closed); never falls back to the local checkpoint table', async () => {
    const { svc, prisma } = service(undefined);
    const d = await svc.dashboard(user, 'legal');
    expect(card(d)).toEqual({ id: 'auditSeal', state: 'unavailable', figures: [] });
    expect(prisma.auditChainCheckpoint.findFirst).not.toHaveBeenCalled();
    expect(prisma.auditChainCheckpoint.findMany).not.toHaveBeenCalled();
  });
});

describe('P12-30 A7 route/auth parity: the five chain routes keep their roles and step-up; DTOs/payloads stay a superset of today', () => {
  it('role metadata on the audit-integrity and comms audit routes is unchanged', () => {
    expect(Reflect.getMetadata(ROLES_KEY, AuditIntegrityController.prototype.seal)).toEqual(['super_admin']);
    expect(Reflect.getMetadata(ROLES_KEY, AuditIntegrityController.prototype.verify)).toEqual(['ops_admin', 'super_admin']);
    expect(Reflect.getMetadata(ROLES_KEY, CommsAdminController.prototype.sealAudit)).toEqual(['super_admin']);
    expect(Reflect.getMetadata(ROLES_KEY, CommsAdminController.prototype.verifyAudit)).toEqual(['ops_admin', 'super_admin']);
  });

  it('legal seal-verify keeps super-admin roles + step-up', () => {
    const roles = Reflect.getMetadata(ROLES_KEY, InternalDashboardsController.prototype.sealVerify);
    expect(roles).toEqual(expect.arrayContaining(['super_admin', 'platform_owner', 'marketplace_super_admin', 'business_super_admin']));
    expect(Reflect.getMetadata(STEP_UP_KEY, InternalDashboardsController.prototype.sealVerify)).toBe(true);
  });

  it('controller payloads: seal result passes sealed/seq/rows/chain/reason/pendingDrain through (and still omits upTo when sealed); verify serialises lastSealedAt and keeps the additive fields', async () => {
    const svc: any = { seal: jest.fn(), verify: jest.fn() };
    const c = new AuditIntegrityController(svc);
    const upTo = new Date('2026-03-01T11:00:00.000Z');
    svc.seal.mockResolvedValueOnce({ sealed: true, seq: 1, rows: 3, upTo, chainHash: 'h', chain: 'kiorly' });
    const sealed = await c.seal({ sub: 'sa1' } as never);
    expect(svc.seal).toHaveBeenCalledWith('sa1');
    expect(sealed).toMatchObject({ sealed: true, seq: 1, rows: 3, chain: 'kiorly', chainHash: 'h', upTo: undefined });
    svc.seal.mockResolvedValueOnce({ sealed: false, reason: 'PENDING_DRAIN', seq: 1, chain: 'kiorly', pendingDrain: { pending: 2, dead: 0, oldest: null } });
    expect(await c.seal({ sub: 'sa1' } as never)).toMatchObject({ sealed: false, reason: 'PENDING_DRAIN', seq: 1, chain: 'kiorly', pendingDrain: { pending: 2, dead: 0, oldest: null } });

    svc.verify.mockResolvedValueOnce({ ok: true, checkpoints: 1, sealedRows: 3, unsealedRows: 1, failures: [], lastSealedAt: T, verifiedAt: T.toISOString(), chain: 'kiorly', pendingDrain: { pending: 0, dead: 0, oldest: null }, pendingDrainState: 'PENDING_DRAIN' });
    const v = await c.verify();
    expect(v).toMatchObject({ ok: true, checkpoints: 1, sealedRows: 3, unsealedRows: 1, failures: [], lastSealedAt: T.toISOString(), verifiedAt: T.toISOString(), chain: 'kiorly', pendingDrain: { pending: 0, dead: 0, oldest: null }, pendingDrainState: 'PENDING_DRAIN' });
    svc.verify.mockResolvedValueOnce({ ok: true, checkpoints: 0, sealedRows: 0, unsealedRows: 0, failures: [], lastSealedAt: null, verifiedAt: T.toISOString(), chain: 'kiorly', pendingDrain: null, pendingDrainState: null });
    expect((await c.verify()).lastSealedAt).toBeNull();
  });
});
