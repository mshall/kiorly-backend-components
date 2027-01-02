import 'reflect-metadata';
import { Global, Module, type DynamicModule } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';
import { DataClients } from '../prisma/data-split/data-clients';
import { OutboxModule, OutboxService } from '../outbox/outbox-public';
import { ProvidersModule } from '../providers/providers-public';
import { FlagsService, ProductKeyGuard } from '../control-plane/control-plane-public';
import { CLINIC_LINK } from '../common/clinic-link';
import { VERSIONED_CONFIG } from '../common/ports/versioned-config.port';
import { PAYOUT_ROUTE_GATE_PORT } from '../common/payout-route-gate-port';
import { COMMISSION_NETTING_PORT } from '../common/commission-netting-port';
import { COUNSEL_RECORD_SOURCE, assertCounselBoot, counselBootDecision } from '../common/counsel-source-binding';
import { PayModule, PayService } from '../pay/pay-public';
import { PayPayoutService } from '../pay/pay-payouts.service';
import { COMMISSION_CORE_EXPORTS } from './commissions-core.module';
import { COLLECTION_GATE_PORT } from './collection-gate-port';
import { CommissionCollectionService } from './commission-collection.service';
import { CommissionOpsController } from './commission-ops.controller';
import { CommissionPolicyController } from './commission-policy.controller';
import { CommissionRatesController } from './commission-rates.controller';
import { CommissionPartnerStatementController } from './commission-partner-statement.controller';
import { MarketplaceCommissionController } from './marketplace-commission.controller';
import { OwnerCounselGateService } from './owner-counsel-gate.service';
import { ReplicaCounselRecordSource, type CounselRecordSource } from './counsel-record-source';
import { COUNSEL_KIND } from './commission-policy';
import * as pub from './commissions-public';
import { replicaSnapshotReader } from './commissions-owner-host.module';

/**
 * Q-240 / ruling Q-118 D-4: named host module next to `CommissionsOwnerRuntimeModule`, imported EXPLICITLY by the owner app root (no implicit `@Global()` reliance),
 * with an owner boot test of the host requirements: the Pay engine's payout route gate and commission netting port are bound, `COUNSEL_RECORD_SOURCE` is bound to the
 * REPLICA snapshot source, and `assertCounselBoot` is clean in REAL mode. The owner composition root is built here in real Nest (it does not exist in an app repo yet);
 * the real `PayModule`/`PayService`/`PayPayoutService` are mounted with their database/PSP seams stubbed, exactly like `pay-admin-owner-seam.unit.spec.ts`.
 */
const P = pub as unknown as Record<string, any>;
type HostCtor = { forRoot: (opts?: Record<string, unknown>) => DynamicModule; new (...a: any[]): any };
const HOST = () => P.CommissionsOwnerHostModule as HostCtor;
const SOURCE_BINDING = () => P.CommissionsOwnerCounselSourceModule as HostCtor;
const RUNTIME = () => P.CommissionsOwnerRuntimeModule as (new (...a: any[]) => any) & { withHost: (imports: any[]) => DynamicModule };

const NOW = new Date();
/** Approved-style opaque counsel record fixture (synthetic values only; no legal value is set by this release). */
const counselPayload = (allowed = true) => ({
  status: allowed ? 'APPROVED' : 'NOT_REVIEWED', reviewerName: 'fixture', documentId: 'fixture-doc', reviewedOn: '2026-12-01', conditions: '',
  collectionModes: allowed ? ['NET_FROM_PAYOUT', 'AUTO_CHARGE_SAVED_METHOD'] : [], payoutRoutes: allowed ? ['PAYMOB'] : [],
});
/** One published counsel snapshot row as the owner's ReplicaRecord delegate returns it (fresh `updatedAt` so the age bound passes). */
const replicaRow = (allowed = true) => ({
  payload: {
    market: 'EG', asOf: NOW.toISOString(),
    rows: [{ version: 1, status: 'ACTIVE', effectiveFrom: '2026-12-01T00:00:00.000Z', effectiveTo: null, record: counselPayload(allowed) }],
  },
  version: 1n, deleted: false, updatedAt: new Date(),
});
const replicaKey = `${COUNSEL_KIND}:EG`;

const prismaStub = () => ({
  commissionOrgProvider: { findUnique: jest.fn(async () => ({ market: 'EG' })) },
  commissionClaim: { findFirst: jest.fn(async () => ({ market: 'EG' })), findMany: jest.fn(async () => []) },
  commissionRun: { findUnique: jest.fn(async () => null) },
  paymentIntent: { findMany: jest.fn(async () => []) },
  payout: { count: jest.fn(async () => 0), findMany: jest.fn(async () => []) },
  auditLog: { create: jest.fn(async () => ({})) },
});

const tokenOf = (p: any) => (p && typeof p === 'object' && 'provide' in p ? p.provide : p);
const RESERVED = new Set<any>([PAYOUT_ROUTE_GATE_PORT, COMMISSION_NETTING_PORT, COLLECTION_GATE_PORT, COUNSEL_RECORD_SOURCE, 'COUNSEL_GATE_PORT']);
const EXPLICIT_INFRA = new Set<any>([PrismaService, DataClients, OutboxService, ZoneReads, CLINIC_LINK, FlagsService]);
const KEEP_REAL_PAY = new Set<any>([PayService, PayPayoutService]);

function stubValue(t: any): any {
  if (t === VERSIONED_CONFIG) return { activateDue: jest.fn(async () => undefined) };
  return new Proxy({}, { get: (_o, k) => (k === 'then' ? undefined : jest.fn(async () => null)) });
}

function stubGlobalModule(name: string, providers: any[] = []) {
  @Global() @Module({ providers, exports: providers.map((p) => p.provide) }) class S {}
  Object.defineProperty(S, 'name', { value: name });
  return S;
}

/** Every external token the owner composition's real modules resolve from outside themselves (never the D-4 host requirements: those must come from the host). */
function externalTokens(entryModules: any[]): Map<any, any> {
  const isMod = (x: any) => typeof x === 'function' && !!Reflect.getMetadata(MODULE_METADATA.PROVIDERS, x);
  const owned = new Set<any>();
  const visit = (m: any) => {
    if (!isMod(m) || owned.has(m)) return;
    owned.add(m);
    for (const p of Reflect.getMetadata(MODULE_METADATA.PROVIDERS, m) ?? []) owned.add(tokenOf(p));
    for (const c of Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, m) ?? []) owned.add(c);
  };
  entryModules.forEach(visit);

  const tokens = new Map<any, any>();
  const add = (t: any) => {
    if (!t || t === Object || t === String || owned.has(t) || RESERVED.has(t) || EXPLICIT_INFRA.has(t)) return;
    if (!tokens.has(t)) tokens.set(t, stubValue(t));
  };
  const scanCls = (cls: any) => {
    if (typeof cls !== 'function') return;
    const types = Reflect.getMetadata('design:paramtypes', cls) ?? [];
    const selfP = Reflect.getMetadata('self:paramtypes', cls) ?? [];
    const byIdx = new Map<number, any>();
    for (const sp of selfP) if (sp && typeof sp.index === 'number') byIdx.set(sp.index, sp.param);
    types.forEach((t: any, i: number) => add(byIdx.get(i) ?? t));
  };
  for (const m of entryModules) {
    if (!isMod(m)) continue;
    for (const p of Reflect.getMetadata(MODULE_METADATA.PROVIDERS, m) ?? []) {
      if (typeof p === 'function') scanCls(p);
      else if (p && Array.isArray(p.inject)) for (const t of p.inject) add(typeof t === 'object' && t !== null && 'token' in t ? t.token : t);
    }
    for (const c of Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, m) ?? []) scanCls(c);
  }
  return tokens;
}

/** @Global() infrastructure stub for the owner composition (database, replica reader, outbox and the unrelated external tokens). NEVER binds a D-4 host requirement. */
function ownerInfra(entryModules: any[], prisma: any, replica: { findUnique: jest.Mock }, outbox: any) {
  const providers: any[] = [
    { provide: PrismaService, useValue: prisma },
    { provide: DataClients, useValue: { platform: { replicaRecord: replica }, marketplace: {}, provider: {} } },
    { provide: ZoneReads, useValue: { of: () => ({ findFirst: async () => null, findMany: async () => [] }) } },
    { provide: CLINIC_LINK, useValue: {} },
    { provide: FlagsService, useValue: { isOn: async () => false, enabled: () => false } },
    { provide: OutboxService, useValue: outbox },
    ...[...externalTokens(entryModules).entries()].map(([provide, useValue]) => ({ provide, useValue })),
  ];
  @Global() @Module({ providers, exports: providers.map((p) => p.provide) }) class OwnerInfraModule {}
  return OwnerInfraModule;
}

/** The owner app root: an explicit module whose `imports` are the owner composition (the future `main-owner` root does exactly this with the host module). */
function ownerRoot(imports: any[]) {
  @Module({ imports }) class OwnerAppRoot {}
  return OwnerAppRoot;
}

interface BuildOpts {
  imports: any[];
  entryModules?: any[];
  real?: boolean;
  replicaRows?: Record<string, any>;
  replica?: { findUnique: jest.Mock };
  prisma?: any;
}

function buildOwnerTesting(opts: BuildOpts) {
  const entryModules = opts.entryModules ?? [PayModule, RUNTIME()];
  const prisma = opts.prisma ?? prismaStub();
  const rows = opts.replicaRows ?? {};
  const replica = opts.replica ?? {
    findUnique: jest.fn(async (args: any) => {
      const k = args?.where?.model_recordId;
      return k ? (rows[`${k.model}:${k.recordId}`] ?? null) : null;
    }),
  };
  const outbox = { enqueue: async () => undefined, register: jest.fn() };
  const infra = ownerInfra(entryModules, prisma, replica, outbox);
  const saved = { PAYMENT_MODE: process.env.PAYMENT_MODE, JOBS_ENABLED: process.env.JOBS_ENABLED };
  process.env.JOBS_ENABLED = 'false';
  if (opts.real) process.env.PAYMENT_MODE = 'real'; else delete process.env.PAYMENT_MODE;

  const payProviders = (Reflect.getMetadata(MODULE_METADATA.PROVIDERS, PayModule) ?? []).map(tokenOf).filter((t: any) => t && !KEEP_REAL_PAY.has(t));
  let tb = Test.createTestingModule({ imports: [ownerRoot(opts.imports), infra] as never });
  for (const t of payProviders) tb = tb.overrideProvider(t as never).useValue({});
  tb = tb.overrideModule(OutboxModule).useModule(stubGlobalModule('OwnerOutboxStub', [{ provide: OutboxService, useValue: outbox }]))
    .overrideModule(ProvidersModule).useModule(stubGlobalModule('OwnerProvidersStub'))
    .overrideGuard(ProductKeyGuard).useValue({ canActivate: () => true });

  const restore = () => {
    if (saved.PAYMENT_MODE === undefined) delete process.env.PAYMENT_MODE; else process.env.PAYMENT_MODE = saved.PAYMENT_MODE;
    if (saved.JOBS_ENABLED === undefined) delete process.env.JOBS_ENABLED; else process.env.JOBS_ENABLED = saved.JOBS_ENABLED;
  };
  return { testing: tb, restore, prisma, replica, outbox };
}

describe('D-4 CommissionsOwnerHostModule: named owner host module next to CommissionsOwnerRuntimeModule', () => {
  it('exports a named host module + REPLICA counsel binding; forRoot imports the runtime module AND the binding explicitly (class not @Global; forRoot publishes the runtime port surface for the @Global PayModule)', async () => {
    const Host = HOST();
    const Source = SOURCE_BINDING();
    const Runtime = RUNTIME();
    expect(typeof Host).toBe('function');
    expect(typeof Host.forRoot).toBe('function');
    expect(typeof Source).toBe('function');
    expect(typeof Source.forRoot).toBe('function');
    expect(typeof Runtime.withHost).toBe('function');
    expect(Reflect.getMetadata('isGlobal', Host) ?? false).toBeFalsy();

    const dyn = Host.forRoot({ env: { COUNSEL_RECORD_SOURCE_REPLICA: 'true' } });
    expect(dyn.module).toBe(Host);
    expect(dyn.global).toBe(true); // explicit: the @Global PayModule is pinned to `imports: [ProvidersModule]` (COM-3); without the host import PayService gets no port
    expect(dyn.exports).toContain(Runtime);

    const runtimeDyn = (dyn.imports ?? []).find((i: any) => i && typeof i === 'object' && i.module === Runtime) as DynamicModule | undefined;
    expect(runtimeDyn).toBeDefined();
    // The runtime module imports the REPLICA counsel binding itself (so OwnerCounselGateService never relies on a @Global module).
    const bindingDyn = (runtimeDyn?.imports ?? []).find((i: any) => i && typeof i === 'object' && i.module === Source) as DynamicModule | undefined;
    expect(bindingDyn).toBeDefined();
    expect((bindingDyn!.providers ?? []).some((p: any) => tokenOf(p) === COUNSEL_RECORD_SOURCE)).toBe(true);
    // The binding is re-exported by the runtime module / host so the Pay engine resolves COUNSEL_RECORD_SOURCE from the host import.
    expect(runtimeDyn!.exports).toEqual(expect.arrayContaining([Source]));

    // The static runtime module metadata is unchanged for every existing consumer (Slice A spec relies on it).
    const ctrls = (Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, Runtime) ?? []) as unknown[];
    expect(ctrls).toHaveLength(4);
    expect(ctrls).toEqual(expect.arrayContaining([CommissionOpsController, CommissionRatesController, CommissionPartnerStatementController, MarketplaceCommissionController]));
    expect(ctrls).not.toContain(CommissionPolicyController);
    const exportsMeta = (Reflect.getMetadata(MODULE_METADATA.EXPORTS, Runtime) ?? []) as unknown[];
    for (const t of [PAYOUT_ROUTE_GATE_PORT, COMMISSION_NETTING_PORT, COLLECTION_GATE_PORT, OwnerCounselGateService, ...COMMISSION_CORE_EXPORTS]) expect(exportsMeta).toContain(t);
    expect(P.COUNSEL_SOURCE_FLAG).toBe('COUNSEL_RECORD_SOURCE_REPLICA');

    // Consumer-visible where the owner app root will import it: the `pay` entry's `commissions` namespace (barrel purity unchanged).
    const entry = await import('../entry/pay');
    expect(entry.commissions.CommissionsOwnerHostModule).toBe(Host);
    expect(entry.commissions.CommissionsOwnerCounselSourceModule).toBe(Source);
  });

  it('flag gate: only the exact string "true" enables the binding; default OFF registers no COUNSEL_RECORD_SOURCE', () => {
    expect(P.isCounselSourceFlagOn({ COUNSEL_RECORD_SOURCE_REPLICA: 'true' })).toBe(true);
    for (const v of [undefined, '', '1', 'TRUE', 'True', 'yes', 'true ', ' true']) {
      expect(P.isCounselSourceFlagOn(v === undefined ? {} : { COUNSEL_RECORD_SOURCE_REPLICA: v })).toBe(false);
    }
    const dyn = HOST().forRoot({ env: {} });
    const runtimeDyn = (dyn.imports ?? []).find((i: any) => i && typeof i === 'object' && i.module === RUNTIME()) as DynamicModule | undefined;
    const bindingDyn = (runtimeDyn?.imports ?? []).find((i: any) => i && typeof i === 'object' && i.module === SOURCE_BINDING()) as DynamicModule | undefined;
    expect(bindingDyn).toBeDefined();
    expect((bindingDyn!.providers ?? []).some((p: any) => tokenOf(p) === COUNSEL_RECORD_SOURCE)).toBe(false);
  });

  it('refuses a non-REPLICA source at composition time and assertCounselBoot fails closed on it', () => {
    const foreign = { sourceKind: 'MARKETPLACE', read: async () => ({ state: 'OK' as const, row: null }) };
    expect(() => HOST().forRoot({ source: foreign })).toThrow(/REPLICA/);
    expect(() => SOURCE_BINDING().forRoot({ source: foreign })).toThrow(/REPLICA/);
    expect(() => SOURCE_BINDING().forRoot({ source: {} })).toThrow();
    const routeGate = { blockedReason: async () => null };
    expect(counselBootDecision({ real: true, routeGate, source: foreign })).toMatchObject({ ok: false });
    expect(() => assertCounselBoot({ real: true, routeGate, source: foreign })).toThrow(/counsel/i);
  });

  it('default OFF fails the owner composition closed: the owner root importing the host module + PayModule does not compile, naming COUNSEL_RECORD_SOURCE', async () => {
    const { testing, restore } = buildOwnerTesting({ imports: [HOST().forRoot({ env: {} }), PayModule] });
    try {
      await expect(testing.compile()).rejects.toThrow(/COUNSEL_RECORD_SOURCE/);
    } finally { restore(); }
  });

  it('owner boot (REPLICA bound, REAL mode): explicit host import binds the REPLICA counsel source, both commissions ports and the REAL Pay engine; assertCounselBoot is clean and the gate reads the owner ReplicaRecord', async () => {
    const replica = {
      findUnique: jest.fn(async (args: any) => {
        const k = args?.where?.model_recordId;
        return k && k.model === 'CommissionCounselSignoff' && k.recordId === 'EG' ? replicaRow(true) : null;
      }),
    };
    const { testing, restore } = buildOwnerTesting({
      imports: [HOST().forRoot({ env: { COUNSEL_RECORD_SOURCE_REPLICA: 'true' } }), PayModule],
      real: true,
      replica,
    });
    const mod = await testing.compile();
    try {
      // REAL mode onModuleInit: PayService.onModuleInit runs assertCounselBoot; a missing gate or source throws and fails the boot.
      await mod.init();
      const pay = mod.get(PayService, { strict: false }) as any;
      const payout = mod.get(PayPayoutService, { strict: false }) as any;
      const source = mod.get(COUNSEL_RECORD_SOURCE) as CounselRecordSource;
      const gate = mod.get(OwnerCounselGateService);
      const routeGate = mod.get(PAYOUT_ROUTE_GATE_PORT);
      const netting = mod.get(COMMISSION_NETTING_PORT);

      const pay2 = pay as { routeGate?: unknown; netting?: unknown; counselSource?: unknown };
      const payout2 = payout as { netting?: unknown };
      expect(pay2.routeGate).toBe(routeGate);
      expect(pay2.netting).toBe(netting);
      expect(pay2.counselSource).toBe(source);
      expect(payout2.netting).toBe(netting);
      expect(netting).toBe(mod.get(CommissionCollectionService));
      expect(mod.get(COLLECTION_GATE_PORT)).toBe(gate);

      expect(source).toBeInstanceOf(ReplicaCounselRecordSource);
      expect(source.sourceKind).toBe('REPLICA');
      expect(assertCounselBoot({ real: true, routeGate: pay2.routeGate, source: pay2.counselSource })).toBeNull();

      // End-to-end: the REPLICA binding actually feeds the owner gates over the owner ReplicaRecord delegate (never GrowthConfigVersion).
      expect(await gate.payoutRouteBlock('org_1', 'paymob')).toBeNull();
      expect((await gate.modeDecision('EG', 'NET_FROM_PAYOUT')).allowed).toBe(true);
      expect(replica.findUnique).toHaveBeenCalled();
      const calls = replica.findUnique.mock.calls.map((c) => c[0]?.where?.model_recordId);
      expect(calls).toEqual(expect.arrayContaining([{ model: 'CommissionCounselSignoff', recordId: 'EG' }]));
    } finally { await mod.close(); restore(); }
  });

  it('no implicit @Global() supply: WITHOUT importing the host module the owner composition fails (runtime) or boots unbind (PayModule alone), and the ports are unbound', async () => {
    // (a) root imports the runtime module directly, no global source anywhere: compile fails naming COUNSEL_RECORD_SOURCE.
    const a = buildOwnerTesting({ imports: [RUNTIME(), PayModule], entryModules: [PayModule, RUNTIME()] });
    try {
      await expect(a.testing.compile()).rejects.toThrow(/COUNSEL_RECORD_SOURCE/);
    } finally { a.restore(); }

    // (b) root imports only PayModule (no commissions modules at all): mock mode compiles, but the Pay engine's route gate, netting port and counsel source are UNBOUND.
    const b = buildOwnerTesting({ imports: [PayModule], entryModules: [PayModule], real: false });
    const mockMod = await b.testing.compile();
    try {
      const pay = mockMod.get(PayService, { strict: false }) as any;
      expect(pay.routeGate).toBeUndefined();
      expect(pay.netting).toBeUndefined();
      expect(pay.counselSource).toBeUndefined();
      expect(() => mockMod.get(PAYOUT_ROUTE_GATE_PORT)).toThrow();
      expect(() => mockMod.get(COMMISSION_NETTING_PORT)).toThrow();
      expect(() => mockMod.get(COUNSEL_RECORD_SOURCE)).toThrow();
    } finally { await mockMod.close(); b.restore(); }

    // (c) same root in REAL mode refuses to boot (assertCounselBoot in PayService.onModuleInit) - no implicit global satisfies the host requirement.
    const c = buildOwnerTesting({ imports: [PayModule], entryModules: [PayModule], real: true });
    try {
      const mod = await c.testing.compile();
      await expect(mod.init()).rejects.toThrow(/counsel/i);
      await mod.close();
    } finally { c.restore(); }
  });

  it('runtime host form alone (non-global, no host module, no @Global stub): withHost delivers the source to OwnerCounselGateService, ONE gate serves both ports, and assertCounselBoot is clean', async () => {
    const source = new ReplicaCounselRecordSource(async () => ({ data: replicaRow(true).payload, version: 1, updatedAt: new Date() }));
    const sourceModule = SOURCE_BINDING().forRoot({ source });
    const { testing, restore } = buildOwnerTesting({
      imports: [RUNTIME().withHost([sourceModule])],
      entryModules: [RUNTIME()],
      replica: { findUnique: jest.fn(async () => null) },
    });
    const mod = await testing.compile();
    try {
      const gate = mod.get(OwnerCounselGateService);
      expect(mod.get(COLLECTION_GATE_PORT)).toBe(gate);
      const routeGate = mod.get(PAYOUT_ROUTE_GATE_PORT);
      expect(typeof routeGate.blockedReason).toBe('function');
      const bound = mod.get(COUNSEL_RECORD_SOURCE);
      expect(bound).toBe(source);
      expect(assertCounselBoot({ real: true, routeGate, source: bound })).toBeNull();
      expect(mod.get(COMMISSION_NETTING_PORT)).toBe(mod.get(CommissionCollectionService));
    } finally { await mod.close(); restore(); }
  });

  it('buildReplicaCounselSource reads the owner ReplicaRecord delegate (payload, version, updatedAt) and refuses stale rows closed', async () => {
    const findUnique = jest.fn(async () => replicaRow(true));
    const built = P.buildReplicaCounselSource({ platform: { replicaRecord: { findUnique } } }) as CounselRecordSource;
    expect(built).toBeInstanceOf(ReplicaCounselRecordSource);
    expect(built.sourceKind).toBe('REPLICA');
    const fresh = await built.read(COUNSEL_KIND, 'EG', new Date());
    expect(fresh.state).toBe('OK');
    if (fresh.state === 'OK') expect(fresh.row?.version).toBe(1);

    const stale = new Date(Date.now() - 2 * 60 * 60_000);
    const staleFind = jest.fn(async () => ({ ...replicaRow(true), updatedAt: stale }));
    const staleSource = P.buildReplicaCounselSource({ platform: { replicaRecord: { findUnique: staleFind } } }) as CounselRecordSource;
    expect(await staleSource.read(COUNSEL_KIND, 'EG', new Date())).toEqual({ state: 'UNAVAILABLE', cause: 'STALE' });
  });

  it('L2 (Q-240 review): a deleted snapshot row reads as no row (reader null, source OK row null) — the deleted-row mutant is covered', async () => {
    const deleted = { ...replicaRow(true), deleted: true };
    const reader = replicaSnapshotReader({ findUnique: jest.fn(async () => deleted) });
    expect(await reader('CommissionCounselSignoff', 'EG')).toBeNull();
    expect(await replicaSnapshotReader({ findUnique: jest.fn(async () => null) })('CommissionCounselSignoff', 'EG')).toBeNull();
    expect(await replicaSnapshotReader({ findUnique: jest.fn(async () => replicaRow(true)) })('CommissionCounselSignoff', 'EG')).not.toBeNull();
    // a deleted row is "no row in force" (never this deleted snapshot's payload): the source reports OK with row null, so the gates block
    const source = P.buildReplicaCounselSource({ platform: { replicaRecord: { findUnique: jest.fn(async () => deleted) } } }) as CounselRecordSource;
    expect(await source.read(COUNSEL_KIND, 'EG', new Date())).toEqual({ state: 'OK', row: null });
  });

  it('L1 (Q-240 review): the owner boot route gate port delegates a BLOCKED path in REAL mode (NOT_REVIEWED and missing row), not only the allowed path', async () => {
    for (const rows of [{ [`${COUNSEL_KIND}:EG`]: replicaRow(false) }, {}]) {
      const { testing, restore } = buildOwnerTesting({
        imports: [HOST().forRoot({ env: { COUNSEL_RECORD_SOURCE_REPLICA: 'true' } }), PayModule],
        real: true,
        replicaRows: rows as Record<string, any>,
      });
      const mod = await testing.compile();
      try {
        await mod.init();
        const routeGate = mod.get(PAYOUT_ROUTE_GATE_PORT) as { blockedReason: (orgRef: string, psp: string) => Promise<string | null> };
        const gate = mod.get(OwnerCounselGateService);
        expect(await routeGate.blockedReason('org_1', 'paymob')).toEqual(expect.any(String));
        expect(await gate.payoutRouteBlock('org_1', 'paymob')).toEqual(expect.any(String));
      } finally { await mod.close(); restore(); }
    }
  });

  it('M1 (Q-240 review): the host refuses to boot when a second commission entry module is mounted (CommissionsModule, CommissionPolicyGovernanceModule or a second CommissionsOwnerRuntimeModule)', async () => {
    const bads: Array<{ name: string; module: any }> = [
      { name: 'CommissionsModule', module: pub.CommissionsModule },
      { name: 'CommissionPolicyGovernanceModule', module: pub.CommissionPolicyGovernanceModule },
      { name: 'CommissionsOwnerRuntimeModule', module: RUNTIME() },
    ];
    for (const bad of bads) {
      const { testing, restore } = buildOwnerTesting({
        imports: [HOST().forRoot({ env: { COUNSEL_RECORD_SOURCE_REPLICA: 'true' } }), bad.module, PayModule],
        entryModules: [PayModule, RUNTIME(), bad.module],
        real: true,
        replica: { findUnique: jest.fn(async () => null) },
      });
      try {
        const mod = await testing.compile();
        await expect(mod.init()).rejects.toThrow(/second commission entry module/i);
        await mod.close();
      } finally { restore(); }
    }
  });

  it('N1 (q240f): subclasses of the commission entry modules are refused too (prototype-chain match, not class identity)', async () => {
    const baseCommissions: any = pub.CommissionsModule;
    class SubCommissionsModule extends baseCommissions {}
    const basePolicy: any = pub.CommissionPolicyGovernanceModule;
    class SubPolicyGovernanceModule extends basePolicy {}
    const baseRuntime: any = RUNTIME();
    class SubOwnerRuntimeModule extends baseRuntime {}
    const bads: Array<{ name: string; module: any; message: RegExp }> = [
      { name: 'CommissionsModule subclass', module: SubCommissionsModule, message: /SubCommissionsModule \(subclass of CommissionsModule\)/ },
      { name: 'CommissionPolicyGovernanceModule subclass', module: SubPolicyGovernanceModule, message: /SubPolicyGovernanceModule \(subclass of CommissionPolicyGovernanceModule\)/ },
      { name: 'CommissionsOwnerRuntimeModule subclass', module: SubOwnerRuntimeModule, message: /SubOwnerRuntimeModule \(subclass of CommissionsOwnerRuntimeModule\)/ },
    ];
    for (const bad of bads) {
      const { testing, restore } = buildOwnerTesting({
        imports: [HOST().forRoot({ env: { COUNSEL_RECORD_SOURCE_REPLICA: 'true' } }), bad.module, PayModule],
        entryModules: [PayModule, RUNTIME(), bad.module],
        real: true,
        replica: { findUnique: jest.fn(async () => null) },
      });
      try {
        const mod = await testing.compile();
        const err = await mod.init().then(() => null, (e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toMatch(/second commission entry module/i);
        expect((err as Error).message).toMatch(bad.message);
        await mod.close();
      } finally { restore(); }
    }
  });
});
