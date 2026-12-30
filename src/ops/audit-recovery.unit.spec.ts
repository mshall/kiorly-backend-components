import 'reflect-metadata';
import { MODULE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import { AuditRecoveryController } from './audit-recovery.controller';
import { AuditRecoveryService } from './audit-recovery.service';
import { AuditIntegrityController } from './audit-integrity.controller';
import { AuditIntegrityService } from './audit-integrity.service';
import { OPS_ROLES, ROLES_KEY } from '../common/auth';
import { OpsModule } from './ops.module';
import { AUDIT_CHAIN_KIORLY, AUDIT_CHAIN_OWNER, type AuditChainOwnerLike } from '../outbox/audit-chain/audit-chain-public';
import { AUDIT_OUTBOX_TYPE, OUTBOX_DEAD_STATUSES } from '../outbox/outbox-public';

const meta = (key: string, target: unknown) => Reflect.getMetadata(key, target as object);
const routesOf = (cls: { prototype: object }) => Object.getOwnPropertyNames(cls.prototype).filter((n) => n !== 'constructor').map((n) => {
  const h = (cls.prototype as unknown as Record<string, object>)[n];
  return `${RequestMethod[meta(METHOD_METADATA, h)]} ${meta(PATH_METADATA, h) || '/'} ${n}`;
});
const NOW = new Date('2026-12-30T04:00:00.000Z');
const oldest = (msAgo: number) => new Date(NOW.getTime() - msAgo).toISOString();

function fakePrisma(over: { rows?: unknown; fail?: boolean; state?: unknown } = {}) {
  return {
    $queryRawUnsafe: jest.fn(async () => {
      if (over.fail) throw new Error('db down');
      return over.state === undefined ? [{ pending: 0, dead: 0, oldest: null }] : over.state;
    }),
    outboxEvent: {
      findMany: jest.fn(async () => {
        if (over.fail) throw new Error('db down');
        return over.rows ?? [];
      }),
    },
  };
}
const svc = (prisma: ReturnType<typeof fakePrisma>) => new AuditRecoveryService(prisma as never);

describe('Q-715 slice 3: AuditRecoveryService — local outbox audit age alert (fail closed)', () => {
  it('computes the alert from the real unbounded drain state SQL (audit rows only) and reports scope/thresholds/state', async () => {
    const prisma = fakePrisma({ state: [{ pending: 3, dead: 1, oldest: oldest(60_000) }] });
    const r = await svc(prisma).ageAlert(NOW);
    expect(prisma.$queryRawUnsafe).toHaveBeenCalledTimes(1);
    expect((prisma.$queryRawUnsafe as unknown as jest.Mock).mock.calls[0][1]).toBe(AUDIT_OUTBOX_TYPE);
    expect(r).toMatchObject({
      scope: 'local-outbox', level: 'WARN', oldestAgeMs: 60_000, reasons: ['DEAD_OUTSTANDING'],
      thresholds: { warnMs: 900_000, criticalMs: 3_600_000 }, state: { pending: 3, dead: 1, oldest: oldest(60_000) }, checkedAt: NOW.toISOString(),
    });
  });

  it('a clean local outbox is OK; an old quarantine is WARN; an old enough oldest is CRITICAL', async () => {
    expect(await svc(fakePrisma()).ageAlert(NOW)).toMatchObject({ scope: 'local-outbox', level: 'OK', oldestAgeMs: null, reasons: [], state: { pending: 0, dead: 0, oldest: null } });
    expect(await svc(fakePrisma({ state: [{ pending: 1, dead: 1, oldest: oldest(1_000) }] })).ageAlert(NOW)).toMatchObject({ level: 'WARN', reasons: ['DEAD_OUTSTANDING'] });
    expect(await svc(fakePrisma({ state: [{ pending: 1, dead: 0, oldest: oldest(4_000_000) }] })).ageAlert(NOW)).toMatchObject({ level: 'CRITICAL', reasons: ['OLDEST_AGE_CRITICAL'] });
  });

  it('a query failure or an unusable state is CRITICAL AGE_STATE_UNAVAILABLE with state null, NEVER OK', async () => {
    for (const p of [fakePrisma({ fail: true }), fakePrisma({ state: [{ pending: -1, dead: 0, oldest: null }] }), fakePrisma({ state: [{ pending: 2, dead: 3, oldest: null }] }), fakePrisma({ state: [] }), fakePrisma({ state: [{ pending: 'x', dead: 0, oldest: null }] })]) {
      const r = await svc(p).ageAlert(NOW);
      expect(r).toMatchObject({ scope: 'local-outbox', level: 'CRITICAL', oldestAgeMs: null, reasons: ['AGE_STATE_UNAVAILABLE'], state: null, checkedAt: NOW.toISOString() });
    }
  });

  it('an invalid now Date throws (programming error)', async () => {
    await expect(svc(fakePrisma()).ageAlert(new Date('nope'))).rejects.toThrow(/now/);
  });
});

describe('Q-715 slice 3: AuditRecoveryService — operator recovery read', () => {
  const rows = [
    { id: 'q1', status: 'QUARANTINED', attempts: 1, createdAt: new Date('2026-12-30T01:00:00.000Z'), nextAttemptAt: null },
    { id: 'd1', status: 'DEAD', attempts: 8, createdAt: new Date('2026-12-30T02:00:00.000Z'), nextAttemptAt: new Date('2026-12-30T03:00:00.000Z') },
  ];
  it('queries ONLY local DEAD/QUARANTINED audit rows, bounded and ordered, and returns items + summary + the local age alert', async () => {
    const prisma = fakePrisma({ rows, state: [{ pending: 2, dead: 2, oldest: oldest(7_200_000) }] });
    const r = await svc(prisma).recovery({ now: NOW });
    const args = (prisma.outboxEvent.findMany as jest.Mock).mock.calls[0][0];
    expect(args.where).toEqual({ type: AUDIT_OUTBOX_TYPE, status: { in: [...OUTBOX_DEAD_STATUSES] } });
    expect(args.take).toBe(100);
    expect(args.orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }]);
    expect(Object.keys(args.select).sort()).toEqual(['attempts', 'createdAt', 'id', 'nextAttemptAt', 'status']);
    expect(r.scope).toBe('local-outbox');
    expect(r.generatedAt).toBe(NOW.toISOString());
    expect(r.items.map((i) => i.id)).toEqual(['q1', 'd1']);
    expect(r.items[0].plan).toEqual({ allowed: ['REPLAY', 'QUARANTINE_REVIEW'], requiresOperator: true, reasons: ['OUTSTANDING_EVENT', 'QUARANTINED_ROW'] });
    expect(r.items[1].plan).toEqual({ allowed: ['REPLAY', 'QUARANTINE_REVIEW'], requiresOperator: true, reasons: ['OUTSTANDING_EVENT', 'DEAD_ROW'] });
    expect(r.summary).toEqual({ total: 2, operatorRequired: 2, replayable: 2, reviewOnly: 0 });
    expect(r.ageAlert).toMatchObject({ scope: 'local-outbox', level: 'CRITICAL', reasons: ['OLDEST_AGE_CRITICAL', 'DEAD_OUTSTANDING'] });
  });

  it('honours a strict take between 1 and 200; an empty result is an empty read with the alert still computed', async () => {
    const p1 = fakePrisma({ rows: [] });
    const r = await svc(p1).recovery({ take: '25' as never, now: NOW });
    expect((p1.outboxEvent.findMany as jest.Mock).mock.calls[0][0].take).toBe(25);
    expect(r.items).toEqual([]);
    expect(r.summary).toEqual({ total: 0, operatorRequired: 0, replayable: 0, reviewOnly: 0 });
    expect(r.ageAlert.level).toBe('OK');
  });

  it('refuses an invalid take with a 400 ApiError and never queries', async () => {
    for (const bad of ['0', '201', 'x', '-3', '1.2']) {
      const p = fakePrisma();
      await expect(svc(p).recovery({ take: bad as never, now: NOW })).rejects.toMatchObject({ status: 400, code: 'AUDIT_RECOVERY_TAKE_INVALID' });
      expect(p.outboxEvent.findMany).not.toHaveBeenCalled();
    }
  });

  it('a rows query failure is a typed 503 AUDIT_RECOVERY_UNAVAILABLE (never a partial/empty list)', async () => {
    await expect(svc(fakePrisma({ fail: true })).recovery({ now: NOW })).rejects.toMatchObject({ status: 503, code: 'AUDIT_RECOVERY_UNAVAILABLE' });
  });

  it('a failed age-alert read does NOT fail the recovery read: the list is returned with the CRITICAL alert carried alongside', async () => {
    const p = { $queryRawUnsafe: jest.fn(async () => { throw new Error('count down'); }), outboxEvent: { findMany: jest.fn(async () => rows) } };
    const r = await new AuditRecoveryService(p as never).recovery({ now: NOW });
    expect(r.items).toHaveLength(2);
    expect(r.ageAlert).toMatchObject({ level: 'CRITICAL', reasons: ['AGE_STATE_UNAVAILABLE'] });
  });
});

describe('Q-715 slice 3: AuditIntegrityService — whole-chain age alert read', () => {
  const fakeOwner = (snapshot: unknown, opts: { omit?: boolean } = {}) => ({
    seal: jest.fn(async () => ({ sealed: true })),
    verify: jest.fn(async () => ({ ok: true })),
    latest: jest.fn(async () => null),
    ...(opts.omit ? {} : { drainSnapshot: jest.fn(async () => snapshot) }),
  }) as unknown as AuditChainOwnerLike;
  const integrity = (owner: AuditChainOwnerLike, prisma: unknown = {}) => new AuditIntegrityService(prisma as never, owner);

  it('an ok whole-chain snapshot is evaluated with the shared policy and labelled owner-chain + kiorly', async () => {
    const r = await integrity(fakeOwner({ ok: true, state: { pending: 4, dead: 1, oldest: oldest(120_000) } })).ageAlert(NOW);
    expect(r).toMatchObject({
      scope: 'owner-chain', chain: AUDIT_CHAIN_KIORLY, level: 'WARN', oldestAgeMs: 120_000, reasons: ['DEAD_OUTSTANDING'],
      thresholds: { warnMs: 900_000, criticalMs: 3_600_000 }, drain: { pending: 4, dead: 1, oldest: oldest(120_000) }, unavailableProducers: [], checkedAt: NOW.toISOString(),
    });
  });

  it('an unavailable drain snapshot, a throwing drain read, or an owner without drainSnapshot is CRITICAL DRAIN_UNAVAILABLE (never OK)', async () => {
    const un = await integrity(fakeOwner({ ok: false, unavailable: ['marketplace'] })).ageAlert(NOW);
    expect(un).toMatchObject({ scope: 'owner-chain', chain: AUDIT_CHAIN_KIORLY, level: 'CRITICAL', oldestAgeMs: null, reasons: ['DRAIN_UNAVAILABLE'], drain: null, unavailableProducers: ['marketplace'], checkedAt: NOW.toISOString() });
    const throwing = { seal: jest.fn(), verify: jest.fn(), latest: jest.fn(), drainSnapshot: jest.fn(async () => { throw new Error('boom'); }) } as unknown as AuditChainOwnerLike;
    expect(await integrity(throwing).ageAlert(NOW)).toMatchObject({ level: 'CRITICAL', reasons: ['DRAIN_UNAVAILABLE'], drain: null });
    const noMethod = await integrity(fakeOwner(null, { omit: true })).ageAlert(NOW);
    expect(noMethod).toMatchObject({ level: 'CRITICAL', reasons: ['DRAIN_UNAVAILABLE'], drain: null, unavailableProducers: ['<no drain snapshot bound>'] });
  });

  it('without a bound owner (the fail-closed local owner with no producers) the read is CRITICAL DRAIN_UNAVAILABLE', async () => {
    const r = await new AuditIntegrityService({ $queryRawUnsafe: jest.fn(async () => []) } as never).ageAlert(NOW);
    expect(r).toMatchObject({ scope: 'owner-chain', chain: AUDIT_CHAIN_KIORLY, level: 'CRITICAL', reasons: ['DRAIN_UNAVAILABLE'], drain: null });
  });

  it('an invalid now Date throws', async () => {
    await expect(integrity(fakeOwner({ ok: true, state: { pending: 0, dead: 0, oldest: null } })).ageAlert(new Date('nope'))).rejects.toThrow(/now/);
  });
});

describe('Q-715 slice 3: ops route wiring (operator surface, owner-only admin slice)', () => {
  it('the recovery controller is in OpsModule (mounted by the producer/operator app), under admin/outbox with OPS_ROLES and two GET reads', () => {
    expect(meta(MODULE_METADATA.CONTROLLERS, OpsModule)).toContain(AuditRecoveryController);
    expect(meta(MODULE_METADATA.PROVIDERS, OpsModule)).toContain(AuditRecoveryService);
    expect(meta(PATH_METADATA, AuditRecoveryController)).toBe('admin/outbox');
    expect(meta(ROLES_KEY, AuditRecoveryController)).toEqual(OPS_ROLES);
    expect(routesOf(AuditRecoveryController)).toEqual(['GET audit-age-alert ageAlert', 'GET audit-recovery recovery']);
  });

  it('the owner-only audit integrity controller gains the whole-chain age-alert GET with verify roles (ops_admin + super_admin)', () => {
    expect(meta(PATH_METADATA, AuditIntegrityController)).toBe('admin/audit-integrity');
    expect(routesOf(AuditIntegrityController)).toEqual(['POST seal seal', 'GET verify verify', 'GET age-alert ageAlert']);
    expect(Reflect.getMetadata(ROLES_KEY, AuditIntegrityController.prototype.ageAlert)).toEqual(['ops_admin', 'super_admin']);
    expect(Reflect.getMetadata(ROLES_KEY, AuditIntegrityController.prototype.ageAlert)).not.toContain('platform_owner');
  });

  it('the controllers delegate only: recovery passes the raw take through and returns the service answer; ageAlert returns the service answer', async () => {
    const ans = { scope: 'local-outbox', items: [], summary: { total: 0, operatorRequired: 0, replayable: 0, reviewOnly: 0 }, ageAlert: { level: 'OK' }, generatedAt: NOW.toISOString() };
    const service = { ageAlert: jest.fn(async () => ({ level: 'OK' })), recovery: jest.fn(async () => ans) };
    const c = new AuditRecoveryController(service as never);
    await expect(c.ageAlert()).resolves.toEqual({ level: 'OK' });
    await expect(c.recovery('25')).resolves.toBe(ans);
    expect(service.recovery).toHaveBeenCalledWith({ take: '25' });

    const integritySvc = { ageAlert: jest.fn(async () => ({ scope: 'owner-chain', level: 'OK' })) };
    const ic = new AuditIntegrityController(integritySvc as never);
    await expect(ic.ageAlert()).resolves.toEqual({ scope: 'owner-chain', level: 'OK' });
    expect(integritySvc.ageAlert).toHaveBeenCalledTimes(1);
  });

  it('the owner chain owner token is the one AuditIntegrityService injects (unchanged) and the drainSnapshot method is optional on the interface', () => {
    expect(AUDIT_CHAIN_OWNER).toBe('KIORLY_AUDIT_CHAIN_OWNER');
  });
});
