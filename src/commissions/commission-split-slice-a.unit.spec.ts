import { Global, Module } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import { PAYOUT_ROUTE_GATE_PORT } from '../common/payout-route-gate-port';
import { COUNSEL_RECORD_SOURCE } from '../common/counsel-source-binding';
import { COUNSEL_GATE_PORT } from '../common/counsel-gate-port';
import { VERSIONED_CONFIG } from '../common/ports/versioned-config.port';
import { ZoneReads } from '../prisma/zone-reads';
import { OutboxService } from '../outbox/outbox-public';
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
    const okPort = { modeDecision: async () => ({ allowed: true }) };
    const okPolicy = { gate: async () => ({ allowed: true }) };
    expect(P.collectionGateRefusal({ real: true })).toEqual(expect.stringMatching(/not bound/));
    expect(P.collectionGateRefusal({ real: true, collectionGate: {} as any, policy: {} as any })).toEqual(expect.stringMatching(/not bound/));
    expect(P.collectionGateRefusal({ real: true, collectionGate: { modeDecision: 'not-a-fn' } as any })).toEqual(expect.stringMatching(/not bound/));
    expect(P.collectionGateRefusal({ real: true, collectionGate: okPort })).toBeNull();
    expect(P.collectionGateRefusal({ real: true, policy: okPolicy })).toBeNull();
    expect(P.collectionGateRefusal({ real: false, collectionGate: {} as any, policy: {} as any })).toBeNull();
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

  it('C2 parity: lowercase stored org market is normalized BEFORE the read thunk and gate decision on both services (source and legacy ZoneReads paths)', async () => {
    const Gate = PSVC();
    const prisma = { commissionOrgProvider: { findUnique: jest.fn(async () => ({ market: 'eg' })) }, commissionClaim: { findFirst: jest.fn(async () => null) } };
    const source = { sourceKind: 'REPLICA', read: jest.fn(async (_kind: string, _market: string, _at: Date) => ({ state: 'OK' as const, row: { payload: counselPayload(true), version: 1, effectiveFrom: NOW } })) };
    const legacy = new CommissionPolicyService(prisma as any, {} as any, {} as any, source as any);
    legacy.isReal = () => true;
    const g = new (Gate as any)(source, prisma) as any;
    g.isReal = () => true;
    expect(await legacy.payoutRouteBlock('org_1', 'paymob')).toBeNull();
    expect(await g.payoutRouteBlock('org_1', 'paymob')).toBeNull();
    expect(source.read).toHaveBeenCalledTimes(2);
    for (const call of source.read.mock.calls) expect(call[1]).toBe('EG'); // never raw 'eg'

    // Legacy Marketplace default path without a bound source reads GrowthConfigVersion with the normalized scopeId too:
    source.read.mockClear();
    const zrFind = jest.fn(async (_args: any) => null);
    const zr = { of: jest.fn(() => ({ findFirst: zrFind })) };
    const legacyNoSource = new CommissionPolicyService(prisma as any, { activateDue: jest.fn(async () => undefined) } as any, zr as any);
    legacyNoSource.isReal = () => true;
    expect(await legacyNoSource.payoutRouteBlock('org_1', 'paymob')).toBe('COUNSEL_NOT_REVIEWED');
    expect(zrFind).toHaveBeenCalledTimes(1);
    expect(zrFind.mock.calls[0]?.[0]?.where?.scopeId).toBe('EG');
  });

  it('C2 parity: padded or invalid stored market throws INVALID_MARKET (400) before any source read on BOTH services (old gate() invariant)', async () => {
    const Gate = PSVC();
    for (const badMarket of [' eg ', 'EGY', '1G']) {
      const prisma = { commissionOrgProvider: { findUnique: jest.fn(async () => ({ market: badMarket })) }, commissionClaim: { findFirst: jest.fn(async () => null) } };
      const source = { sourceKind: 'REPLICA', read: jest.fn(async () => ({ state: 'OK' as const, row: { payload: counselPayload(true), version: 1, effectiveFrom: NOW } })) };
      const legacy = new CommissionPolicyService(prisma as any, {} as any, {} as any, source as any);
      legacy.isReal = () => true;
      const g = new (Gate as any)(source, prisma) as any;
      g.isReal = () => true;
      await expect(legacy.payoutRouteBlock('org_1', 'paymob')).rejects.toMatchObject({ status: 400, code: 'INVALID_MARKET' });
      await expect(g.payoutRouteBlock('org_1', 'paymob')).rejects.toMatchObject({ status: 400, code: 'INVALID_MARKET' });
      expect(source.read).not.toHaveBeenCalled();
    }
  });

  it('N1 parity: a counsel source that rejects (contract violation) yields closed COUNSEL_STATE_UNAVAILABLE on owner and legacy paths instead of throwing', async () => {
    const Gate = PSVC();
    const source = { sourceKind: 'REPLICA', read: jest.fn(async () => { throw new Error('fixture source boom'); }) };
    const legacy = new CommissionPolicyService(prismaStub() as any, {} as any, {} as any, source as any);
    legacy.isReal = () => true;
    const g = new (Gate as any)(source, prismaStub()) as any;
    g.isReal = () => true;
    expect(await g.modeDecision('eg', 'NET_FROM_PAYOUT')).toEqual(await legacy.gate('eg', 'COLLECTION_MODE', 'NET_FROM_PAYOUT'));
    expect((await g.modeDecision('EG', 'NET_FROM_PAYOUT')).allowed).toBe(false);
    expect((await g.modeDecision('EG', 'NET_FROM_PAYOUT')).reason).toBe('COUNSEL_STATE_UNAVAILABLE');
    expect(await g.payoutRouteBlock('org_1', 'paymob')).toBe(await legacy.payoutRouteBlock('org_1', 'paymob'));
    expect(await g.payoutRouteBlock('org_1', 'paymob')).toBe('COUNSEL_STATE_UNAVAILABLE');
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

  it('N2: malformed truthy gate bindings ({}) refuse 503 COLLECTION_GATE_UNBOUND before ANY DB read, and never TypeError after policy', async () => {
    const { svc, prisma } = mkCollection({} as any, {} as any);
    await expect(svc.runForOrg('org_1', NOW)).rejects.toMatchObject({ status: 503, code: P.COLLECTION_GATE_UNBOUND });
    expect(prisma.commissionClaim.findFirst).not.toHaveBeenCalled();

    const policy = { gate: jest.fn(async () => ({ allowed: false, reason: 'POLICY_VALID_BLOCK' })) };
    const mixed = mkCollection({} as any, policy); // malformed port + valid policy must use policy.gate, never call missing modeDecision
    const r = await mixed.svc.runForOrg('org_1', NOW);
    expect(policy.gate).toHaveBeenCalledTimes(1);
    expect(r.status).toBe('COUNSEL_BLOCKED');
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
    expect(Reflect.getMetadata(MODULE_METADATA.EXPORTS, G) ?? []).toEqual([]);
    for (const name of ['COLLECTION_GATE_PORT', 'COLLECTION_GATE_UNBOUND', 'collectionGateRefusal', 'OwnerCounselGateService', 'CommissionsOwnerRuntimeModule', 'CommissionPolicyGovernanceModule', 'commissionCoreProviders']) {
      expect(P[name]).toBeDefined();
    }
    // Standalone CommissionsCoreModule is intentionally NOT exported: it could not receive an importer-supplied port (C1 trap).
    expect(P.CommissionsCoreModule).toBeUndefined();
  });

  it('entry modules are mutually exclusive: single-entry graphs resolve one entry, co-mounted CommissionsModule + Governance duplicate the policy service and controller', async () => {
    const ENTRY = [pub.CommissionsModule, GMOD(), CMOD()];
    const isMod = (x: any) => typeof x === 'function' && (Reflect.hasMetadata(MODULE_METADATA.IMPORTS, x) || Reflect.hasMetadata(MODULE_METADATA.PROVIDERS, x) || Reflect.hasMetadata(MODULE_METADATA.CONTROLLERS, x));
    const entriesIn = (root: any): any[] => {
      const seen = new Set<any>();
      const out: any[] = [];
      const visit = (m: any) => {
        if (!isMod(m) || seen.has(m)) return;
        seen.add(m);
        if (ENTRY.includes(m)) out.push(m);
        for (const imp of Reflect.getMetadata(MODULE_METADATA.IMPORTS, m) ?? []) if (imp && !imp.provide) visit(imp);
      };
      visit(root);
      return out;
    };
    const makeRoot = (imports: any[]) => { class SingleRoot {} Module({ imports })(SingleRoot); return SingleRoot; };
    const roots = ENTRY.map((E) => makeRoot([E]));
    for (let i = 0; i < ENTRY.length; i++) expect(entriesIn(roots[i])).toEqual([ENTRY[i]]);
    for (let i = 0; i < ENTRY.length; i++) {
      for (let j = i + 1; j < ENTRY.length; j++) {
        const dual = makeRoot([ENTRY[i], ENTRY[j]]);
        expect(entriesIn(dual).sort()).toHaveLength(2);
      }
    }

    const { hostModule } = buildHostModule([pub.CommissionsModule, GMOD()], [COUNSEL_RECORD_SOURCE]);
    const dualMod = await Test.createTestingModule({ imports: [pub.CommissionsModule, GMOD(), hostModule] })
      .overrideProvider(OutboxService).useValue({ register: jest.fn() })
      .compile();
    const modulesMap = (dualMod as any).container.getModules() as Map<any, any>;
    const instIn = (token: any) => [...modulesMap.values()].find((m) => m.metatype === token)?.providers.get(CommissionPolicyService)?.instance;
    expect(instIn(pub.CommissionsModule)).toBeDefined();
    expect(instIn(GMOD())).toBeDefined();
    expect(instIn(pub.CommissionsModule)).not.toBe(instIn(GMOD())); // why co-mounting is forbidden (split policy instances)
    await dualMod.close();
  });
});

/** Builds a @Global() host stub module supplying every external constructor/factory token of `entryModules` except `exclude`. */
function buildHostModule(entryModules: any[], excludeIn: any[] = [], sourceValue?: any) {
  // Never auto-stub port tokens: a port left unbound by an entry module must stay unbound (undefined collectionGate in CommissionsModule).
  const exclude = [...excludeIn, P.COLLECTION_GATE_PORT, COUNSEL_GATE_PORT, PAYOUT_ROUTE_GATE_PORT];
  const isMod = (x: any) => typeof x === 'function' && !!Reflect.getMetadata(MODULE_METADATA.PROVIDERS, x);
  const owned = new Set<any>();
  const visit = (m: any) => {
    if (!isMod(m) || owned.has(m)) return;
    owned.add(m);
    for (const p of Reflect.getMetadata(MODULE_METADATA.PROVIDERS, m) ?? []) owned.add(typeof p === 'object' && p !== null ? p.provide : p);
    for (const imp of Reflect.getMetadata(MODULE_METADATA.IMPORTS, m) ?? []) if (imp && !imp.provide) visit(imp);
    for (const c of Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, m) ?? []) owned.add(c);
  };
  entryModules.forEach(visit);
  for (const p of Reflect.getMetadata(MODULE_METADATA.PROVIDERS, (class {})) ?? []) owned.add(p);

  const tokens = new Map<any, any>();
  const addTok = (t: any) => {
    if (!t || t === Object || t === String || owned.has(t) || exclude.includes(t)) return;
    if (t === PrismaService || t === OutboxService || t === COUNSEL_RECORD_SOURCE) return;
    if (!tokens.has(t)) {
      if (t === VERSIONED_CONFIG) tokens.set(t, { activateDue: jest.fn(async () => undefined) });
      else if (t === ZoneReads || t?.name === 'ZoneReads') tokens.set(t, { of: () => ({ findFirst: async () => null, findMany: async () => [] }) });
      else if (t?.name === 'PspConfigService') tokens.set(t, { pspConfig: async () => ({ mode: 'mock' }), get: () => ({ mode: 'mock' }) });
      else tokens.set(t, new Proxy({}, { get: (_o, k) => (k === 'then' ? undefined : jest.fn(async () => null)) }));
    }
  };
  const scanCls = (cls: any) => {
    if (typeof cls !== 'function') return;
    const types = Reflect.getMetadata('design:paramtypes', cls) ?? [];
    const selfP = Reflect.getMetadata('self:paramtypes', cls) ?? [];
    const byIdx = new Map<number, any>();
    for (const sp of selfP) if (sp && typeof sp.index === 'number') byIdx.set(sp.index, sp.param);
    types.forEach((t: any, i: number) => addTok(byIdx.get(i) ?? t));
  };
  const scanMod = (m: any) => {
    if (!isMod(m)) return;
    for (const p of Reflect.getMetadata(MODULE_METADATA.PROVIDERS, m) ?? []) {
      if (typeof p === 'function') scanCls(p);
      else if (p && Array.isArray(p.inject)) for (const t of p.inject) addTok(typeof t === 'object' && t !== null && 'token' in t ? t.token : t);
    }
    for (const c of Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, m) ?? []) scanCls(c);
    for (const imp of Reflect.getMetadata(MODULE_METADATA.IMPORTS, m) ?? []) if (imp && !imp.provide) scanMod(imp);
  };
  entryModules.forEach(scanMod);
  const allProviders: any[] = [...tokens.entries()].map(([provide, useValue]) => ({ provide, useValue }));
  allProviders.push({ provide: PrismaService, useValue: prismaStub() });
  if (!exclude.includes(COUNSEL_RECORD_SOURCE)) {
    allProviders.push({ provide: COUNSEL_RECORD_SOURCE, useValue: sourceValue ?? { sourceKind: 'REPLICA', read: jest.fn(async () => ({ state: 'OK', row: null })) } });
  }
  const exportTokens = allProviders.map((p) => p.provide);
  class HostStubModule {}
  Module({ providers: allProviders, exports: exportTokens })(HostStubModule);
  Global()(HostStubModule);
  return { hostModule: HostStubModule, allProviders };
}

describe('Slice A: real Nest Test.createTestingModule DI composition (coordinator C1 required tests)', () => {
  const savedJobs = process.env.JOBS_ENABLED;
  beforeEach(() => { process.env.JOBS_ENABLED = 'false'; });
  afterAll(() => { if (savedJobs === undefined) delete process.env.JOBS_ENABLED; else process.env.JOBS_ENABLED = savedJobs; });

  it('CommissionsOwnerRuntimeModule compiles in real Nest with a global COUNSEL_RECORD_SOURCE: ONE OwnerCounselGateService serves both ports and collection service', async () => {
    const prisma = prismaStub();
    const source = { sourceKind: 'REPLICA', read: jest.fn(async () => ({ state: 'OK' as const, row: { payload: counselPayload(true), version: 1, effectiveFrom: NOW } })) };
    const { hostModule } = buildHostModule([CMOD()], [], source);
    const mod = await Test.createTestingModule({ imports: [CMOD(), hostModule] })
      .overrideProvider(OutboxService).useValue({ register: jest.fn() })
      .compile();
    try {
      const gateInst = mod.get(PSVC());
      expect(mod.get(P.COLLECTION_GATE_PORT)).toBe(gateInst);
      expect((mod.get(CommissionCollectionService) as any).collectionGate).toBe(gateInst);
      const spy = jest.spyOn(gateInst, 'payoutRouteBlock').mockResolvedValueOnce('BLOCK_FROM_SHARED_INSTANCE' as any);
      expect(await mod.get(PAYOUT_ROUTE_GATE_PORT).blockedReason('org_1', 'paymob')).toBe('BLOCK_FROM_SHARED_INSTANCE');
      expect(spy).toHaveBeenCalledWith('org_1', 'paymob');
      spy.mockRestore();
      expect(gateInst.modeDecision).toBeDefined();
      expect(mod.get(CommissionOpsController)).toBeDefined();
      expect(Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, CMOD())).not.toContain(CommissionPolicyController);
    } finally { await mod.close(); }
  });

  it('CommissionsOwnerRuntimeModule FAILS to compile naming COUNSEL_RECORD_SOURCE when no global/imported module supplies it', async () => {
    const { hostModule } = buildHostModule([CMOD()], [COUNSEL_RECORD_SOURCE]);
    await expect(Test.createTestingModule({ imports: [CMOD(), hostModule] })
      .overrideProvider(OutboxService).useValue({ register: jest.fn() })
      .compile()).rejects.toThrow(/COUNSEL_RECORD_SOURCE/);
  });

  it('CommissionsModule compiles in real Nest with its 5 controllers, legacy policy in collection service and undefined collectionGate', async () => {
    const { hostModule } = buildHostModule([pub.CommissionsModule], [COUNSEL_RECORD_SOURCE]);
    const mod = await Test.createTestingModule({ imports: [pub.CommissionsModule, hostModule] })
      .overrideProvider(OutboxService).useValue({ register: jest.fn() })
      .compile();
    try {
      for (const C of [CommissionOpsController, CommissionRatesController, CommissionPolicyController, CommissionPartnerStatementController, MarketplaceCommissionController]) {
        expect(mod.get(C)).toBeDefined();
      }
      const policySvc = mod.get(CommissionPolicyService);
      const colSvc = mod.get(CommissionCollectionService) as any;
      expect(colSvc.policy).toBe(policySvc);
      expect(colSvc.collectionGate).toBeUndefined();
      expect(mod.get(COUNSEL_GATE_PORT)).toBe(policySvc);
      const spy = jest.spyOn(policySvc, 'payoutRouteBlock').mockResolvedValueOnce(null);
      expect(await mod.get(PAYOUT_ROUTE_GATE_PORT).blockedReason('org_1', 'paymob')).toBeNull();
      expect(spy).toHaveBeenCalledWith('org_1', 'paymob');
      spy.mockRestore();
    } finally { await mod.close(); }
  });

  it('CommissionPolicyGovernanceModule compiles in real Nest with only CommissionPolicyController and exports []', async () => {
    const { hostModule } = buildHostModule([GMOD()], [COUNSEL_RECORD_SOURCE]);
    const mod = await Test.createTestingModule({ imports: [GMOD(), hostModule] })
      .overrideProvider(OutboxService).useValue({ register: jest.fn() })
      .compile();
    try {
      expect(mod.get(CommissionPolicyController)).toBeDefined();
      expect(mod.get(CommissionPolicyService)).toBeDefined();
    } finally { await mod.close(); }
  });
});
