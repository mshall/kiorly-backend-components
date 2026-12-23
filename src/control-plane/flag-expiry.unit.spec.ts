import { encryptField } from '../common/crypto';
import { FLAG_CATALOGUE } from './flag-catalogue';
import { evaluateFlag, SnapshotFlag } from './flag-evaluator';
import { FlagsService } from './flags.service';

/** AH-B8 phase 1: an expired per-flag OFF override never reverts to ON on the evaluating process's clock. */
const KEY = 'clinic.payers_tpa';
const past = new Date(Date.now() - 3600_000).toISOString();

const flag = (extra: Partial<SnapshotFlag> = {}): Map<string, SnapshotFlag> =>
  new Map([[KEY, { key: KEY, class: 'MODULE', scopes: ['GLOBAL', 'MARKET', 'ORG'], dependsOn: [], launchLocked: false, gateSatisfied: true, values: { markets: {}, orgs: {} }, ...extra }]]);

describe('evaluator: expired OFF override stays OFF', () => {
  it('global OFF with a past expiresAt is still OFF', () => {
    expect(evaluateFlag(flag({ values: { global: 'OFF', markets: {}, orgs: {} }, expiresAt: past }), KEY)).toMatchObject({ effective: false, reason: 'OFF_GLOBAL' });
  });
  it('market and org OFF with a past expiresAt are still OFF', () => {
    const m = flag({ values: { markets: { EG: 'OFF' }, orgs: { o1: 'OFF' } }, expiresAt: past });
    expect(evaluateFlag(m, KEY, { market: 'EG' })).toMatchObject({ effective: false, reason: 'OFF_MARKET' });
    expect(evaluateFlag(m, KEY, { orgId: 'o1' })).toMatchObject({ effective: false, reason: 'OFF_ORG' });
  });
  it('no OFF stays ON; flag defaults are unchanged', () => {
    expect(evaluateFlag(flag(), KEY)).toMatchObject({ effective: true, reason: 'ON' });
  });
});

function fakePrisma(rows: any[]) {
  const f = FLAG_CATALOGUE.find((x) => x.key === KEY)!;
  const def = { key: f.key, product: f.product, class: f.class, scopes: [...f.scopes], dependsOn: [...f.dependsOn], launchLocked: !!f.launchLocked, gateIds: [], moneyPath: false, description: f.description, whenOff: null, gateHint: null };
  const updates: any[] = [];
  const prisma: any = {
    flagDefinition: { findMany: jest.fn(async () => [def]) },
    flagValue: {
      findMany: jest.fn(async (args: any) => (args?.where?.expiresAt ? rows.filter((r) => r.value === 'OFF' && r.expiresAt && r.expiresAt <= args.where.expiresAt.lte) : rows)),
      update: jest.fn(async (a: any) => { updates.push(a); return a; }),
    },
    flagGateEvidence: { findMany: jest.fn(async () => []) },
    controlState: { findUnique: jest.fn(async () => ({ version: 7, updatedAt: new Date(0) })), upsert: jest.fn(async () => ({ version: 8 })) },
    organisationAttribute: { findMany: jest.fn(async () => []) },
    flagAudit: { create: jest.fn(async (a: any) => a) },
    kvState: { findUnique: jest.fn(async () => null), upsert: jest.fn(async () => ({})) },
    productRegistration: {
      findUnique: jest.fn(async ({ where }: any) => ({ product: where.product, secretEnc: encryptField('unit-test-snapshot-secret') })),
      findMany: jest.fn(async () => []),
    },
  };
  return { prisma, updates };
}

describe('FlagsService: snapshot and sweep', () => {
  it('the signed snapshot never carries a per-flag expiresAt (wire shape otherwise unchanged)', async () => {
    const soon = new Date(Date.now() + 3600_000);
    const { prisma } = fakePrisma([{ flagKey: KEY, scope: 'GLOBAL', scopeId: '', value: 'OFF', expiresAt: soon, startsAt: null }]);
    const svc = new FlagsService(prisma, {} as any);
    const { body } = await svc.snapshot(f0());
    const flag = body.flags.find((x: any) => x.key === KEY)!;
    expect(flag.values.global).toBe('OFF');
    expect('expiresAt' in flag).toBe(false);
    expect(Object.keys(body).sort()).toEqual(['flags', 'generatedAt', 'product', 'signature', 'version']);
  });
  it('the server sweep lifts an expired OFF and is the only place it happens', async () => {
    const { prisma, updates } = fakePrisma([{ id: 'v1', flagKey: KEY, scope: 'GLOBAL', scopeId: '', value: 'OFF', reason: 'x', expiresAt: new Date(Date.now() - 1000), startsAt: null }]);
    const svc = new FlagsService(prisma, { enqueue: jest.fn() } as any);
    const r = await svc.sweep();
    expect(r.expired).toBe(1);
    expect(updates[0].data.value).toBe('ON');
  });
});
function f0() { return 'kiorly-clinic'; }
