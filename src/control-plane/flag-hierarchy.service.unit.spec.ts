import { encryptField } from '../common/crypto';
import { FLAG_CATALOGUE } from './flag-catalogue';
import { FlagsService } from './flags.service';

/**
 * D-37 local hierarchy wired through FlagsService without a database: fake Prisma reads/writes let us prove
 * (1) local scope rows load into local layers and never leak into the signed product snapshot,
 * (2) ENVIRONMENT defaults to the server deployment environment,
 * (3) no existing flag gains a settable new scope, and
 * (4) an explicitly opted-in definition (code catalogue `hierarchyScopes`) can write a normalised value, with the
 *     money-path two-person rule applying to the new broad levels.
 */

const KEY = 'clinic.payers_tpa'; // MODULE, GMO, no launch lock, no money path
const MONEY = 'instapay'; // INTEGRATION, GMO, moneyPath: true
const ENV_KEYS = ['KX_ENV', 'KIORLY_ENV', 'ENV_TAG'] as const;

interface Row { flagKey: string; scope: string; scopeId: string; value: 'OFF' | 'ON' }

function fakePrisma(rows: Row[], keys: string[] = [KEY, MONEY]) {
  const defs = keys.map((k) => {
    const f = FLAG_CATALOGUE.find((x) => x.key === k)!;
    return {
      key: f.key, product: f.product, class: f.class, scopes: [...f.scopes], dependsOn: [...f.dependsOn],
      launchLocked: !!f.launchLocked, gateIds: [...(f.gateIds ?? [])], moneyPath: !!f.moneyPath,
      description: f.description, whenOff: f.whenOff ?? null, gateHint: f.gateHint ?? null,
    };
  });
  const valueUpserts: any[] = [];
  const audits: any[] = [];
  const changeRequests: any[] = [];
  const prisma: any = {
    flagDefinition: { findMany: jest.fn(async () => defs), findUnique: jest.fn(async ({ where }: any) => defs.find((d) => d.key === where.key) ?? null) },
    flagValue: {
      findMany: jest.fn(async () => rows),
      findUnique: jest.fn(async () => null),
      upsert: jest.fn(async (args: any) => { valueUpserts.push(args); return args; }),
    },
    flagGateEvidence: { findMany: jest.fn(async () => []) },
    controlState: { findUnique: jest.fn(async () => ({ version: 7, updatedAt: new Date(0) })), upsert: jest.fn(async () => ({ version: 8 })) },
    organisationAttribute: { findMany: jest.fn(async () => []) },
    flagAudit: { create: jest.fn(async (args: any) => { audits.push(args); return args; }) },
    flagChangeRequest: { create: jest.fn(async (args: any) => { changeRequests.push(args); return { id: 'req_1', ...args.data }; }) },
    productRegistration: {
      findUnique: jest.fn(async ({ where }: any) => ({ product: where.product, secretEnc: encryptField('unit-test-snapshot-secret') })),
      findMany: jest.fn(async () => []),
    },
  };
  return { prisma, valueUpserts, audits, changeRequests };
}

const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
beforeEach(() => {
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

describe('D-37 hierarchy through FlagsService (fake Prisma)', () => {
  it('resolves ENVIRONMENT from the server deployment config by default, and an explicit internal context wins', async () => {
    process.env.KX_ENV = 'test';
    const { prisma } = fakePrisma([{ flagKey: KEY, scope: 'ENVIRONMENT', scopeId: 'TEST', value: 'OFF' }]);
    const svc = new FlagsService(prisma, {} as any);
    expect(await svc.evaluate(KEY, {})).toEqual({ effective: false, reason: 'OFF_ENVIRONMENT', scope: 'ENVIRONMENT' });
    process.env.KX_ENV = 'prod';
    svc.invalidate();
    expect(await svc.evaluate(KEY, {})).toEqual({ effective: true, reason: 'ON' });
    expect(await svc.evaluate(KEY, { environment: 'test' })).toEqual({ effective: false, reason: 'OFF_ENVIRONMENT', scope: 'ENVIRONMENT' });
    expect(await svc.isEnabled(KEY, {})).toBe(true);
    await expect(svc.assertEnabled(KEY, { environment: 'test' })).rejects.toMatchObject({ code: 'FEATURE_DISABLED' });
  });

  it('loads every local scope row into its layer with deterministic normalisation; missing context leaves the flag ON', async () => {
    process.env.KX_ENV = 'test';
    const { prisma } = fakePrisma([
      { flagKey: KEY, scope: 'PRODUCT', scopeId: 'Kiorly-Clinic', value: 'OFF' },
      { flagKey: KEY, scope: 'PLAN', scopeId: 'PRO', value: 'OFF' },
      { flagKey: KEY, scope: 'BRANCH', scopeId: ' Br_1 ', value: 'OFF' },
      { flagKey: KEY, scope: 'ROLE', scopeId: 'Clinician', value: 'OFF' },
      { flagKey: KEY, scope: 'USER', scopeId: 'User-1', value: 'OFF' },
    ]);
    const svc = new FlagsService(prisma, {} as any);
    expect(await svc.evaluate(KEY, {})).toEqual({ effective: true, reason: 'ON' });
    expect(await svc.evaluate(KEY, { product: 'kiorly-clinic' })).toEqual({ effective: false, reason: 'OFF_PRODUCT', scope: 'PRODUCT' });
    expect(await svc.evaluate(KEY, { plan: 'pro' })).toEqual({ effective: false, reason: 'OFF_PLAN', scope: 'PLAN' });
    expect(await svc.evaluate(KEY, { branchId: 'Br_1' })).toEqual({ effective: false, reason: 'OFF_BRANCH', scope: 'BRANCH' });
    expect(await svc.evaluate(KEY, { role: 'clinician' })).toEqual({ effective: false, reason: 'OFF_ROLE', scope: 'ROLE' });
    expect(await svc.evaluate(KEY, { userId: 'User-1' })).toEqual({ effective: false, reason: 'OFF_USER', scope: 'USER' });
    // wrong values inherit
    expect(await svc.evaluate(KEY, { product: 'kiorly', plan: 'lite', branchId: 'Br_2', role: 'admin', userId: 'user-1' })).toEqual({ effective: true, reason: 'ON' });
  });

  it('keeps the signed product snapshot wire format unchanged: local layers are never serialised', async () => {
    process.env.KX_ENV = 'test';
    const { prisma } = fakePrisma([{ flagKey: KEY, scope: 'USER', scopeId: 'user-1', value: 'OFF' }]);
    const svc = new FlagsService(prisma, {} as any);
    const snap = await svc.snapshot('kiorly-clinic');
    const f = snap.body.flags.find((x: any) => x.key === KEY)!;
    expect(f).toBeDefined();
    expect(Object.keys(f).sort()).toEqual(['class', 'dependsOn', 'gateSatisfied', 'key', 'launchLocked', 'scopes', 'values'].sort());
    expect(f).not.toHaveProperty('hierarchyOff');
    expect(f).not.toHaveProperty('cohortOff');
    expect(Object.keys(f.values).sort()).toEqual(['markets', 'orgs']);
    expect(JSON.stringify(f)).not.toContain('user-1');
  });

  it('no existing flag gains a settable D-37 scope: every new scope is refused with SCOPE_NOT_ALLOWED before any write', async () => {
    const { prisma, valueUpserts, audits } = fakePrisma([]);
    const svc = new FlagsService(prisma, {} as any);
    for (const scope of ['ENVIRONMENT', 'PRODUCT', 'PLAN', 'BRANCH', 'ROLE', 'USER'] as const) {
      await expect(svc.setValue('admin_1', { key: KEY, scope, scopeId: 'test', value: 'OFF', reason: 'attempt', ticket: 'T-1' })).rejects.toMatchObject({ code: 'SCOPE_NOT_ALLOWED' });
    }
    expect(valueUpserts).toHaveLength(0);
    expect(audits).toHaveLength(0);
    // Existing scopes still behave: ORG allowed, COHORT allowed where ORG is allowed, MARKET uppercase normalised.
    const ok = await svc.setValue('admin_1', { key: KEY, scope: 'ORG', scopeId: 'org_1', value: 'OFF', reason: 'org kill switch', ticket: 'T-2' });
    expect(ok).toEqual({ status: 'APPLIED', version: 8 });
    expect(valueUpserts[0].create).toMatchObject({ flagKey: KEY, scope: 'ORG', scopeId: 'org_1', value: 'OFF' });
  });

  it('an opted-in definition accepts only its declared local scopes and stores the normalised scope id', async () => {
    const def = FLAG_CATALOGUE.find((f) => f.key === KEY)!;
    const previous = def.hierarchyScopes;
    try {
      def.hierarchyScopes = ['ENVIRONMENT', 'USER'];
      const { prisma, valueUpserts } = fakePrisma([]);
      const svc = new FlagsService(prisma, {} as any);
      const res = await svc.setValue('admin_1', { key: KEY, scope: 'ENVIRONMENT', scopeId: 'KX-PRO', value: 'OFF', reason: 'prod kill switch', ticket: 'T-3' });
      expect(res).toEqual({ status: 'APPLIED', version: 8 });
      expect(valueUpserts[0].where).toEqual({ flagKey_scope_scopeId: { flagKey: KEY, scope: 'ENVIRONMENT', scopeId: 'prod' } });
      expect(valueUpserts[0].create).toMatchObject({ flagKey: KEY, scope: 'ENVIRONMENT', scopeId: 'prod', value: 'OFF' });
      // Opted in only for ENVIRONMENT and USER; the other local scopes are still refused.
      await expect(svc.setValue('admin_1', { key: KEY, scope: 'ROLE', scopeId: 'clinician', value: 'OFF', reason: 'nope', ticket: 'T-4' })).rejects.toMatchObject({ code: 'SCOPE_NOT_ALLOWED' });
      // An explicit ON removes the override at the same normalised id (inherit again, never a re-enable token for a broader OFF).
      const on = await svc.setValue('admin_1', { key: KEY, scope: 'ENVIRONMENT', scopeId: 'prod', value: 'ON', reason: 'restore', ticket: 'T-5' });
      expect(on).toEqual({ status: 'APPLIED', version: 8 });
      expect(valueUpserts[1].update).toMatchObject({ value: 'ON' });
    } finally {
      if (previous === undefined) delete def.hierarchyScopes;
      else def.hierarchyScopes = previous;
    }
  });

  it('money-path safeguard is not narrowed: OFF at a new broad local level needs two-person approval unless emergency', async () => {
    const def = FLAG_CATALOGUE.find((f) => f.key === MONEY)!;
    const previous = def.hierarchyScopes;
    try {
      def.hierarchyScopes = ['ENVIRONMENT', 'PRODUCT'];
      const { prisma, valueUpserts, changeRequests, audits } = fakePrisma([], [MONEY]);
      const svc = new FlagsService(prisma, {} as any);
      const pending = await svc.setValue('admin_1', { key: MONEY, scope: 'PRODUCT', scopeId: 'kiorly-clinic', value: 'OFF', reason: 'money path off', ticket: 'T-6' });
      expect(pending).toEqual({ status: 'PENDING_APPROVAL', requestId: 'req_1' });
      expect(changeRequests[0].data).toMatchObject({ flagKey: MONEY, scope: 'PRODUCT', scopeId: 'kiorly-clinic', value: 'OFF', requestedBy: 'admin_1' });
      expect(valueUpserts).toHaveLength(0);
      expect(audits).toHaveLength(1);
      // Emergency stays the existing single-admin path: applied immediately and logged for review.
      const emergency = await svc.setValue('admin_1', { key: MONEY, scope: 'PRODUCT', scopeId: 'kiorly-clinic', value: 'OFF', reason: 'emergency', ticket: 'T-7', emergency: true });
      expect(emergency).toEqual({ status: 'APPLIED', version: 8 });
      expect(valueUpserts).toHaveLength(1);
      expect(changeRequests[1].data).toMatchObject({ flagKey: MONEY, scope: 'PRODUCT', scopeId: 'kiorly-clinic', status: 'APPROVED', emergency: true, approvedBy: 'admin_1' });
      // ON never needs two-person approval.
      const on = await svc.setValue('admin_1', { key: MONEY, scope: 'PRODUCT', scopeId: 'kiorly-clinic', value: 'ON', reason: 'restore', ticket: 'T-8' });
      expect(on).toEqual({ status: 'APPLIED', version: 8 });
    } finally {
      if (previous === undefined) delete def.hierarchyScopes;
      else def.hierarchyScopes = previous;
    }
  });
});
