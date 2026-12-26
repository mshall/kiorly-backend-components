import 'reflect-metadata';
import { COUNSEL_DEFAULT, COUNSEL_KIND, DISCLOSURE_KIND, type CounselSignoff } from './commission-policy';
import { CommissionPolicyService } from './commission-policy.service';
import { CommissionRateService } from './commission-rate.service';
import { COUNSEL_MAX_AGE_MS, ReplicaCounselRecordSource, parseCounselSnapshot, type CounselRead, type CounselRecordSource } from './counsel-record-source';
import { EXPECTED_COUNSEL_SOURCE_KINDS, assertCounselBoot, counselBootDecision, isCounselSourceShape } from '../common/counsel-source-binding';

// FIXTURE values only (test data, not a legal record).
const rec = (over: Partial<CounselSignoff> = {}): CounselSignoff => ({ ...COUNSEL_DEFAULT, status: 'APPROVED', reviewerName: 'Fixture Reviewer', documentId: 'FIXTURE-1', reviewedOn: '2026-01-01', collectionModes: ['INVOICE_AND_COLLECT'], payoutRoutes: ['PAYMOB'], ...over });
const AT = new Date('2026-06-01T00:00:00Z');
const NOW = new Date('2026-06-01T01:00:00Z');
const rows = [{ version: 3, status: 'ACTIVE', effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: null, record: rec() }];
const snap = (updatedAt: Date | string | null | undefined) => async () => ({ data: { market: 'EG', asOf: '2026-06-01T00:00:00.000Z', rows }, version: 1, updatedAt });
const mk = (updatedAt: Date | string | null | undefined, opts: { maxAgeMs?: number } = {}) => new ReplicaCounselRecordSource(snap(updatedAt), { now: () => NOW, ...opts });
const ago = (ms: number) => new Date(NOW.getTime() - ms);

describe('P12-22 PR-2 age bound of the replica snapshot (owner clock)', () => {
  it('default bound is 30 minutes (ESTIMATE, operational)', () => { expect(COUNSEL_MAX_AGE_MS).toBe(30 * 60_000); });
  it('fresh: read; exactly at the bound: still read; one ms over: UNAVAILABLE STALE', async () => {
    expect(await mk(ago(60_000)).read(COUNSEL_KIND, 'EG', AT)).toMatchObject({ state: 'OK', row: { version: 3 } });
    expect(await mk(ago(COUNSEL_MAX_AGE_MS)).read(COUNSEL_KIND, 'EG', AT)).toMatchObject({ state: 'OK' });
    expect(await mk(ago(COUNSEL_MAX_AGE_MS + 1)).read(COUNSEL_KIND, 'EG', AT)).toEqual({ state: 'UNAVAILABLE', cause: 'STALE' });
  });
  it('the bound is configurable per source', async () => {
    expect(await mk(ago(120_000), { maxAgeMs: 60_000 }).read(DISCLOSURE_KIND, 'EG', AT)).toEqual({ state: 'UNAVAILABLE', cause: 'STALE' });
    expect(await mk(ago(120_000), { maxAgeMs: 300_000 }).read(DISCLOSURE_KIND, 'EG', AT)).toMatchObject({ state: 'OK' });
  });
  it.each([[undefined], [null], ['yesterday'], ['2026-06-01'], [new Date('nope')]])('no usable timestamp (%p): cannot prove freshness, closed', async (v) => {
    expect(await mk(v as never).read(COUNSEL_KIND, 'EG', AT)).toEqual({ state: 'UNAVAILABLE', cause: 'NO_TIMESTAMP' });
  });
  it('a timestamp in the future beyond the tolerance is not trusted; within it is fine', async () => {
    expect(await mk(new Date(NOW.getTime() + 10 * 60_000)).read(COUNSEL_KIND, 'EG', AT)).toEqual({ state: 'UNAVAILABLE', cause: 'FUTURE_TIMESTAMP' });
    expect(await mk(new Date(NOW.getTime() + 30_000)).read(COUNSEL_KIND, 'EG', AT)).toMatchObject({ state: 'OK' });
  });
  it('an ISO string timestamp is accepted', async () => { expect(await mk(ago(1000).toISOString()).read(COUNSEL_KIND, 'EG', AT)).toMatchObject({ state: 'OK' }); });
  it('a missing snapshot row has no age: OK with null (NOT_REVIEWED default), unchanged', async () => {
    expect(await new ReplicaCounselRecordSource(async () => null, { now: () => NOW }).read(COUNSEL_KIND, 'EG', AT)).toEqual({ state: 'OK', row: null });
  });
  it.each([[0], [-1], [NaN], [Infinity]])('a bad maxAgeMs (%p) refuses to construct', (m) => { expect(() => new ReplicaCounselRecordSource(snap(NOW), { maxAgeMs: m })).toThrow(/maxAgeMs/); });
  it('stale + real mode closes the gate with COUNSEL_STATE_UNAVAILABLE; mock mode stays open', async () => {
    const stale = mk(ago(COUNSEL_MAX_AGE_MS + 5000));
    const real = new CommissionPolicyService({} as never, {} as never, {} as never, stale); real.isReal = () => true;
    expect(await real.gate('EG', 'PAYOUT_ROUTE', 'PAYMOB')).toMatchObject({ allowed: false, reason: 'COUNSEL_STATE_UNAVAILABLE' });
    const mock = new CommissionPolicyService({} as never, {} as never, {} as never, stale); mock.isReal = () => false;
    expect(await mock.gate('EG', 'PAYOUT_ROUTE', 'PAYMOB')).toMatchObject({ allowed: true, reason: 'MOCK_MODE' });
  });
});

describe('P12-22 PR-2 snapshot dates are ISO-8601 only (tightened)', () => {
  const one = (d: unknown) => parseCounselSnapshot({ market: 'EG', asOf: 'x', rows: [{ version: 1, status: 'ACTIVE', effectiveFrom: d, effectiveTo: null, record: {} }] }, 'EG');
  it.each([['2026-06-01T00:00:00Z'], ['2026-06-01T00:00:00.000Z'], ['2026-06-01T02:00:00+02:00'], ['2026-06-01T00:00:00.123456Z']])('accepts %s', (d) => { expect(one(d)).toMatchObject({ ok: true }); });
  it.each([['June 1, 2026'], ['2026-06-01'], ['1780272000000'], ['2026-06-01 00:00:00'], ['2026-06-01T00:00:00'], ['2026-13-45T00:00:00Z'], [20260601], [''], [true]])('rejects %p (closed)', (d) => { expect(one(d)).toEqual({ ok: false, cause: 'BAD_ROW' }); });
  it('null stays allowed (open-ended effectiveTo / absent effectiveFrom is never in force)', () => { expect(one(null)).toMatchObject({ ok: true }); });
});

describe('P12-22 PR-2 stampState and providerFacing when the source is unavailable', () => {
  const src = (r: CounselRead): CounselRecordSource => ({ sourceKind: 'REPLICA', read: async () => r });
  const svc = (r: CounselRead) => { const s = new CommissionPolicyService({} as never, {} as never, {} as never, src(r)); s.isReal = () => true; return s; };
  const ok: CounselRead = { state: 'OK', row: { payload: rec(), version: 4, effectiveFrom: new Date('2026-01-01T00:00:00Z') } };
  const down: CounselRead = { state: 'UNAVAILABLE', cause: 'STALE' };
  it('stampState tells "unavailable" from "nothing in force", both stamp 0; stamp() keeps returning a number', async () => {
    expect(await svc(down).stampState('EG')).toEqual({ stamp: 0, unavailable: true });
    expect(await svc({ state: 'OK', row: null }).stampState('EG')).toEqual({ stamp: 0, unavailable: false });
    expect(await svc(ok).stampState('EG')).toEqual({ stamp: new Date('2026-01-01T00:00:00Z').getTime(), unavailable: false });
    expect(await svc(down).stamp('EG')).toBe(0);
  });
  it('providerFacing shows UNAVAILABLE (not the NOT_REVIEWED fallback) and no review date', async () => {
    const f = await svc(down).providerFacing('EG');
    expect(f.unavailable).toBe(true);
    expect(f.counsel).toEqual({ status: 'UNAVAILABLE', reviewedOn: null });
  });
  it('providerFacing with a readable state is unchanged: real status, review date, unavailable false', async () => {
    const f = await svc(ok).providerFacing('EG');
    expect(f.unavailable).toBe(false);
    expect(f.counsel).toEqual({ status: 'APPROVED', reviewedOn: '2026-01-01' });
    const none = await svc({ state: 'OK', row: null }).providerFacing('EG');
    expect(none.counsel).toEqual({ status: 'NOT_REVIEWED', reviewedOn: null });
  });
  it('syncChangedViews holds (queues nothing) for an organisation whose counsel state is unavailable', async () => {
    const queued: unknown[] = [];
    const prisma: any = {
      commissionOrgRateLink: { findMany: async () => [{ orgRef: 'org_1', product: 'CLINIC', lastPushedVersion: '0' }] },
      commissionRatePolicy: { findFirst: async () => ({ id: 'r1', decidedAt: new Date('2026-05-01T00:00:00Z') }) },
    };
    const outbox: any = { enqueue: async (...a: unknown[]) => { queued.push(a); } };
    const policy = (r: CounselRead) => { const p = svc(r); p.marketOfOrg = async () => 'EG'; return p; };
    expect(await new CommissionRateService(prisma, outbox, undefined, undefined, policy(down)).syncChangedViews()).toEqual({ queued: 0 });
    expect(queued).toHaveLength(0);
    expect(await new CommissionRateService(prisma, outbox, undefined, undefined, policy(ok)).syncChangedViews()).toEqual({ queued: 1 });
  });
});

describe('P12-22 PR-2 boot decision (pure)', () => {
  const gate = { blockedReason: async () => null };
  const replica = { sourceKind: 'REPLICA', read: async (): Promise<CounselRead> => ({ state: 'OK', row: null }) };
  it('expected kind today is the replica only', () => { expect(EXPECTED_COUNSEL_SOURCE_KINDS).toEqual(['REPLICA']); });
  it('real + gate + REPLICA source: ok, no warning', () => { expect(counselBootDecision({ real: true, routeGate: gate, source: replica })).toEqual({ ok: true, warning: null }); });
  it('real + real ReplicaCounselRecordSource instance: ok', () => {
    expect(counselBootDecision({ real: true, routeGate: gate, source: new ReplicaCounselRecordSource(snap(NOW)) })).toEqual({ ok: true, warning: null });
  });
  it.each<[string, unknown, unknown]>([
    ['nothing bound', undefined, undefined], ['gate only', gate, undefined], ['source only', undefined, replica],
    ['unexpected kind', gate, { sourceKind: 'FIXTURE', read: async () => 0 }], ['empty kind', gate, { sourceKind: '', read: async () => 0 }],
    ['no kind', gate, { read: async () => 0 }], ['no read', gate, { sourceKind: 'REPLICA' }], ['null source', gate, null], ['gate without blockedReason', {}, replica],
  ])('real mode, %s: not ok', (_n, g, s) => {
    const d = counselBootDecision({ real: true, routeGate: g, source: s });
    expect(d.ok).toBe(false);
    expect(() => assertCounselBoot({ real: true, routeGate: g, source: s })).toThrow(/Refusing to boot/);
  });
  it('mock mode never refuses; it warns once when something is missing', () => {
    expect(counselBootDecision({ real: false, routeGate: undefined, source: undefined })).toMatchObject({ ok: true, warning: expect.stringContaining('mock mode') });
    expect(assertCounselBoot({ real: false, routeGate: gate, source: replica })).toBeNull();
  });
  it('the expected kinds can be passed explicitly (a new kind is a deliberate change)', () => {
    const fixture = { sourceKind: 'FIXTURE', read: async () => 0 };
    expect(counselBootDecision({ real: true, routeGate: gate, source: fixture, expectedKinds: ['FIXTURE'] })).toMatchObject({ ok: true });
  });
  it('shape guard', () => { expect(isCounselSourceShape(replica)).toBe(true); expect(isCounselSourceShape({})).toBe(false); expect(isCounselSourceShape(undefined)).toBe(false); });
});
