import { MODULE_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import { PAYOUT_ROUTE_GATE_PORT } from '../common/payout-route-gate-port';
import { COUNSEL_RECORD_SOURCE } from '../common/counsel-source-binding';
import { CommissionPolicyService } from './commission-policy.service';
import { CommissionCollectionService } from './commission-collection.service';
import { CommissionPolicyController } from './commission-policy.controller';
import { CommissionOpsController } from './commission-ops.controller';
import { CommissionRatesController } from './commission-rates.controller';
import { CommissionPartnerStatementController } from './commission-partner-statement.controller';
import { MarketplaceCommissionController } from './marketplace-commission.controller';
import { COUNSEL_KIND } from './commission-policy';
import * as pub from './commissions-public';

jest.mock('./commission-collect', () => {
  const actual = jest.requireActual('./commission-collect');
  return { ...actual, duePeriod: jest.fn(() => ({ cutoff: new Date('2027-01-02T00:00:00Z'), periodKey: '2027-01' })), eligibleForRun: jest.fn(() => true), startingMode: jest.fn(() => ({ mode: 'BANK_TRANSFER', requested: 'BANK_TRANSFER' })) };
});

const P = pub as unknown as Record<string, any>;
const NOW = new Date('2027-01-05T00:00:00Z');
const PSVC = () => P.OwnerCounselGateService as new (...a: any[]) => any;
const CMOD = () => P.CommissionsOwnerRuntimeModule as new (...a: any[]) => any;
const GMOD = () => P.CommissionPolicyGovernanceModule as new (...a: any[]) => any;

const prismaStub = () => ({
  commissionOrgProvider: { findUnique: jest.fn(async () => ({ market: 'EG' })) },
  commissionClaim: { findFirst: jest.fn(async () => ({ market: 'EG' })) },
});

/** Approved-style opaque counsel record fixture (synthetic fixture values only, no legal values set by this release). */
const counselPayload = (allowed = true) => ({
  status: allowed ? 'APPROVED' : 'NOT_REVIEWED',
  reviewerName: 'fixture', documentId: 'fixture-doc', reviewedOn: '2026-12-01', conditions: '',
  collectionModes: allowed ? ['NET_FROM_PAYOUT', 'AUTO_CHARGE_SAVED_METHOD'] : [],
  payoutRoutes: allowed ? ['PAYMOB'] : [],
});

describe('Slice A: COLLECTION_GATE_PORT and collectionGateRefusal', () => {
  it('exports the narrow port token and fail-closed refusal helper from the public barrel', () => {
    expect(P.COLLECTION_GATE_PORT).toBe('COLLECTION_GATE_PORT');
    expect(P.COLLECTION_GATE_PORT).not.toBe(PAYOUT_ROUTE_GATE_PORT);
    expect(typeof P.collectionGateRefusal).toBe('function');
    expect(P.COLLECTION_GATE_UNBOUND).toBe('COLLECTION_GATE_UNBOUND');
    expect(P.collectionGateRefusal({ real: true, gateBound: false })).toEqual(expect.stringMatching(/not bound/));
    expect(P.collectionGateRefusal({ real: true, gateBound: true })).toBeNull();
    expect(P.collectionGateRefusal({ real: false, gateBound: false })).toBeNull();
  });

  it('OwnerCounselGateService has non-optional COUNSEL_RECORD_SOURCE DI (fails to compile without source token)', async () => {
    const Gate = PSVC();
    expect(typeof Gate).toBe('function');
    const ref = Test.createTestingModule({ providers: [Gate, { provide: PrismaService, useValue: prismaStub() }] });
    await expect(ref.compile()).rejects.toThrow();
  });

  it('OwnerCounselGateService exposes ONLY narrow gate methods (no governance methods on prototype) and injects via Nest when source bound', async () => {
    const Gate = PSVC();
    const source = { sourceKind: 'REPLICA', read: jest.fn(async (..._a: any[]) => ({ state: 'OK' as const, row: { payload: counselPayload(true), version: 1, effectiveFrom: new Date('2026-12-01T00:00:00Z') } })) };
    const ref = await Test.createTestingModule({
      providers: [Gate, { provide: PrismaService, useValue: prismaStub() }, { provide: COUNSEL_RECORD_SOURCE, useValue: source }],
    }).compile();
    const g = ref.get(Gate) as any;
    for (const forbiddenMethod of ['propose', 'decide', 'state', 'markets', 'gate']) expect(typeof g[forbiddenMethod]).toBe('undefined');
    g.isReal = () => true;
    const d = await g.modeDecision('EG', 'NET_FROM_PAYOUT');
    expect(d.allowed).toBe(true);
    expect(source.read).toHaveBeenCalledTimes(1);
    expect(source.read.mock.calls[0][0]).toBe(COUNSEL_KIND);
  });

  it('shared pure gate helper keeps CommissionPolicyService.gate and OwnerCounselGateService.modeDecision identical over a matrix (write-once)', async () => {
    const Gate = PSVC();
    const prisma = prismaStub();
    for (const readResult of [
      { state: 'OK', row: { payload: counselPayload(true), version: 2, effectiveFrom: NOW } },
      { state: 'OK', row: { payload: counselPayload(false), version: 3, effectiveFrom: NOW } },
      { state: 'OK', row: null },
      { state: 'UNAVAILABLE', cause: 'STALE' },
      { state: 'UNAVAILABLE', cause: 'READ_ERROR' },
    ] as const) {
      for (const real of [true, false]) {
        const source = { sourceKind: 'REPLICA', read: jest.fn(async () => readResult) };
        const legacy = new CommissionPolicyService(prisma as any, { activateDue: jest.fn() } as any, {} as any, source as any);
        legacy.isReal = () => real;
        const g = new (Gate as any)(source, prisma) as any;
        g.isReal = () => real;
        const a = await legacy.gate('eg', 'COLLECTION_MODE', 'NET_FROM_PAYOUT');
        const b = await g.modeDecision('eg', 'NET_FROM_PAYOUT');
        expect(b).toEqual(a);
        if (!real) expect(source.read).not.toHaveBeenCalled();
      }
    }
  });

  it('payoutRouteBlock on OwnerCounselGateService matches CommissionPolicyService.payoutRouteBlock over cases', async () => {
    const Gate = PSVC();
    const prisma = prismaStub();
    for (const allowed of [true, false]) {
      const source = { sourceKind: 'REPLICA', read: jest.fn(async () => ({ state: 'OK' as const, row: { payload: counselPayload(allowed), version: 1, effectiveFrom: NOW } })) };
      const legacy = new CommissionPolicyService(prisma as any, {} as any, {} as any, source as any);
      legacy.isReal = () => true;
      const g = new (Gate as any)(source, prisma) as any;
      g.isReal = () => true;
      expect(await g.payoutRouteBlock('org_1', 'paymob')).toEqual(await legacy.payoutRouteBlock('org_1', 'paymob'));
      g.isReal = () => false;
      expect(await g.payoutRouteBlock('org_1', 'paymob')).toBeNull();
    }
  });
});

describe('Slice A: CommissionCollectionService fail-closed guard and port preference', () => {
  const mkCollection = (collectionGate?: any, policy?: any) => {
    const prisma = {
      commissionClaim: { findFirst: jest.fn(async () => ({ market: 'EG', currency: 'EGP' })), findMany: jest.fn(async () => [{ currency: 'EGP', amountMinor: 5000 }]) },
      commissionRun: { findUnique: jest.fn(async () => null) },
      commissionSavedMethod: { findFirst: jest.fn(async () => null) },
      commissionTimeline: { findFirst: jest.fn(async () => null), create: jest.fn(async () => ({})) },
    };
    const config = { effective: jest.fn(async () => ({ missing: [], settings: { currency: 'EGP', disputeWindowDays: 0, minCollectMinor: 0 } })), providerOf: jest.fn(async () => ({ provider: 'psp_1' })) };
    const C = CommissionCollectionService as unknown as new (...a: any[]) => any;
    const svc = new C(prisma, config, {}, {}, {}, {}, policy, collectionGate) as any;
    svc.isReal = () => true;
    return { svc, prisma, policy };
  };

  it('real mode with NEITHER collectionGate NOR policy refuses 503 COLLECTION_GATE_UNBOUND before ANY DB call', async () => {
    expect(typeof P.collectionGateRefusal).toBe('function');
    const { svc, prisma } = mkCollection(undefined, undefined);
    await expect(svc.runForOrg('org_1', NOW)).rejects.toMatchObject({ status: 503, code: P.COLLECTION_GATE_UNBOUND });
    expect(prisma.commissionClaim.findFirst).not.toHaveBeenCalled();
  });

  it('when collectionGate is bound it is preferred over legacy policy and blocks the run on refusal', async () => {
    const gate = { modeDecision: jest.fn(async () => ({ allowed: false, reason: 'COUNSEL_FIXTURE_BLOCK', kind: 'COLLECTION_MODE', key: 'X', market: 'EG', status: 'X' })) };
    const policy = { gate: jest.fn(async () => ({ allowed: true })) };
    const { svc } = mkCollection(gate, policy);
    const r = await svc.runForOrg('org_1', NOW);
    expect(gate.modeDecision).toHaveBeenCalledWith('EG', 'BANK_TRANSFER');
    expect(policy.gate).not.toHaveBeenCalled();
    expect(r.status).toBe('COUNSEL_BLOCKED');
  });

  it('when collectionGate is absent, legacy policy gate still runs (default path unchanged)', async () => {
    const policy = { gate: jest.fn(async () => ({ allowed: false, reason: 'LEGACY_BLOCK', kind: 'COLLECTION_MODE', key: 'X', market: 'EG', status: 'X' })) };
    const { svc } = mkCollection(undefined, policy);
    const r = await svc.runForOrg('org_1', NOW);
    expect(policy.gate).toHaveBeenCalledTimes(1);
    expect(r.status).toBe('COUNSEL_BLOCKED');
  });

  it('Nest DI injects COLLECTION_GATE_PORT into CommissionCollectionService when provided and leaves it undefined when absent', async () => {
    const Gate = PSVC();
    const gate = { modeDecision: jest.fn(async () => ({ allowed: true })) };
    const makeMod = (withGate: boolean) => Test.createTestingModule({
      providers: [
        CommissionCollectionService,
        { provide: PrismaService, useValue: prismaStub() },
        { provide: (require('./commission-config.service') as any).CommissionConfigService, useValue: {} },
        { provide: (require('./commission-claims.service') as any).CommissionClaimsService, useValue: {} },
        { provide: (require('../outbox/outbox-public') as any).OutboxService, useValue: { register: jest.fn() } },
        { provide: (require('../common/clinic-link') as any).CLINIC_LINK, useValue: {} },
        { provide: (require('./commission-collector') as any).COMMISSION_COLLECTOR, useValue: {} },
        { provide: (require('./commission-policy.service') as any).CommissionPolicyService, useValue: {} },
        ...(withGate ? [{ provide: P.COLLECTION_GATE_PORT, useValue: gate }] : []),
      ],
    });
    const m1 = await makeMod(true).compile();
    expect((m1.get(CommissionCollectionService) as any).collectionGate).toBe(gate);
    const m2 = await makeMod(false).compile();
    expect((m2.get(CommissionCollectionService) as any).collectionGate).toBeUndefined();
    void Gate;
  });
});

describe('Slice A: module decomposition metadata and boundaries', () => {
  const ctrls = (m: object) => (Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, m) ?? []) as unknown[];
  const provs = (m: object) => (Reflect.getMetadata(MODULE_METADATA.PROVIDERS, m) ?? []) as any[];
  const provTokens = (m: object) => provs(m).map((p) => (typeof p === 'object' && p !== null && 'provide' in p ? p.provide : p));

  it('CommissionsModule keeps exact 5 controllers, core services declared once, legacy ports bound and NO COLLECTION_GATE_PORT binding by default', () => {
    const c = ctrls(pub.CommissionsModule);
    expect(c).toHaveLength(5);
    for (const expected of [CommissionPolicyController, CommissionOpsController, CommissionRatesController, CommissionPartnerStatementController, MarketplaceCommissionController]) {
      expect(c).toContain(expected);
    }
    const tokens = provTokens(pub.CommissionsModule);
    expect(tokens.filter((t) => t === CommissionPolicyService)).toHaveLength(1);
    expect(tokens).toContain(PAYOUT_ROUTE_GATE_PORT);
    expect(tokens).not.toContain(P.COLLECTION_GATE_PORT ?? '__never_set_token__');
  });

  it('CommissionsOwnerRuntimeModule mounts NO CommissionPolicyController, binds both narrow gates to one OwnerCounselGateService and is NOT global', () => {
    const M = CMOD();
    expect(M).toBeDefined();
    const c = ctrls(M);
    expect(c).toHaveLength(4);
    expect(c).not.toContain(CommissionPolicyController);
    expect(c).toContain(CommissionOpsController);
    const provsList = provs(M);
    expect(provsList.filter((p) => p === PSVC())).toHaveLength(1);
    expect(provsList.filter((p) => p === CommissionPolicyService)).toHaveLength(1);
    expect(provTokens(M)).toContain(P.COLLECTION_GATE_PORT);
    expect(provTokens(M)).toContain(PAYOUT_ROUTE_GATE_PORT);
    expect(Reflect.getMetadata('isGlobal', M) ?? false).toBeFalsy();
    // both port factories reference the same OwnerCounselGateService instance token
    const colProv = provsList.find((p) => p && p.provide === P.COLLECTION_GATE_PORT);
    const payProv = provsList.find((p) => p && p.provide === PAYOUT_ROUTE_GATE_PORT);
    expect(colProv).toBeDefined();
    expect(payProv).toBeDefined();
    const inst = new (PSVC() as any)({ sourceKind: 'REPLICA', read: async () => ({ state: 'OK', row: null }) }, prismaStub());
    if (typeof colProv.useFactory === 'function') expect(colProv.useFactory(inst)).toBeDefined();
    if (payProv && payProv.useFactory) {
      const wrapped = payProv.useFactory(inst);
      expect(typeof wrapped.blockedReason).toBe('function');
    }
  });

  it('CommissionPolicyGovernanceModule mounts ONLY CommissionPolicyController, is NOT global, and all new symbols are barrel-exported', () => {
    const G = GMOD();
    expect(G).toBeDefined();
    expect(ctrls(G)).toEqual([CommissionPolicyController]);
    for (const name of ['COLLECTION_GATE_PORT', 'COLLECTION_GATE_UNBOUND', 'collectionGateRefusal', 'OwnerCounselGateService', 'CommissionsOwnerRuntimeModule', 'CommissionPolicyGovernanceModule', 'CommissionsCoreModule']) {
      expect(P[name]).toBeDefined();
    }
  });
});
