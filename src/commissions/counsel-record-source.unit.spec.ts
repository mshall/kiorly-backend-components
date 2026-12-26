import 'reflect-metadata';
import { COUNSEL_DEFAULT, COUNSEL_KIND, DISCLOSURE_KIND, gateDecision, type CounselSignoff } from './commission-policy';
import { CommissionPolicyService } from './commission-policy.service';
import {
  COUNSEL_RECORD_SOURCE, MAX_SNAPSHOT_ROWS, ReplicaCounselRecordSource, isCounselSourceBound, parseCounselSnapshot, rowInForceFrom, type CounselRead, type CounselRecordSource,
} from './counsel-record-source';

// FIXTURE values only (test data, not a legal record): nothing here is a shipped default.
const rec = (over: Partial<CounselSignoff> = {}): CounselSignoff => ({ ...COUNSEL_DEFAULT, status: 'APPROVED', reviewerName: 'Fixture Reviewer', documentId: 'FIXTURE-1', reviewedOn: '2026-01-01', collectionModes: ['INVOICE_AND_COLLECT'], payoutRoutes: ['PAYMOB'], ...over });
const AT = new Date('2026-06-01T00:00:00Z');

describe('P12-22 rowInForceFrom parity with the Marketplace in-force query', () => {
  // The legacy rule (commission-policy.service.ts before this port): activateDue(at) turns APPROVED rows with effectiveFrom <= at into ACTIVE; then
  // status in (ACTIVE, SUPERSEDED, ROLLED_BACK), effectiveFrom <= at, effectiveTo null or > at, newest effectiveFrom first.
  const legacy = (rows: any[], at: Date) => {
    const eligible = rows.filter((r) => ['APPROVED', 'ACTIVE', 'SUPERSEDED', 'ROLLED_BACK'].includes(r.status) && r.effectiveFrom && r.effectiveFrom <= at && (!r.effectiveTo || r.effectiveTo > at));
    return eligible.sort((a, b) => b.effectiveFrom.getTime() - a.effectiveFrom.getTime() || b.version - a.version)[0] ?? null;
  };
  const statuses = ['APPROVED', 'ACTIVE', 'SUPERSEDED', 'ROLLED_BACK', 'WITHDRAWN', 'REJECTED', 'DRAFT'];
  const offsets = [-2, 0, 2]; // days around `at`
  const ts = (o: number | null) => (o === null ? null : new Date(AT.getTime() + o * 86_400_000));

  it('>= 500 generated cases, 0 differences', () => {
    let cases = 0; let diffs = 0;
    for (const s1 of statuses) for (const s2 of statuses) for (const f1 of offsets) for (const f2 of offsets) for (const t1 of [null, -1, 0, 1]) {
      const rows = [
        { version: 1, status: s1, effectiveFrom: ts(f1), effectiveTo: t1 === null ? null : ts(f1 + t1 + 1), record: { n: 1 } },
        { version: 2, status: s2, effectiveFrom: ts(f2), effectiveTo: null, record: { n: 2 } },
      ];
      const got = rowInForceFrom(rows, AT); const want = legacy(rows, AT);
      cases++;
      if ((got?.version ?? null) !== (want?.version ?? null)) diffs++;
    }
    expect(cases).toBeGreaterThanOrEqual(500);
    expect(diffs).toBe(0);
  });
  it('a row with no effectiveFrom is never in force; boundaries: effectiveFrom == at is in force, effectiveTo == at is not', () => {
    expect(rowInForceFrom([{ version: 1, status: 'ACTIVE', effectiveFrom: null, effectiveTo: null, record: {} }], AT)).toBeNull();
    expect(rowInForceFrom([{ version: 1, status: 'ACTIVE', effectiveFrom: AT, effectiveTo: null, record: {} }], AT)?.version).toBe(1);
    expect(rowInForceFrom([{ version: 1, status: 'ACTIVE', effectiveFrom: ts(-1), effectiveTo: AT, record: {} }], AT)).toBeNull();
  });
});

describe('P12-22 snapshot parse (allow-list, fail closed)', () => {
  const good = (rows: unknown[] = [{ version: 1, status: 'ACTIVE', effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: null, record: rec() }]) => ({ market: 'EG', asOf: '2026-05-31T00:00:00.000Z', rows });
  it('accepts the allow-listed shape', () => { expect(parseCounselSnapshot(good(), 'EG')).toMatchObject({ ok: true }); });
  it.each([
    ['not an object', null, 'BAD_SHAPE'], ['array', [], 'BAD_SHAPE'],
    ['market mismatch', { ...good(), market: 'SA' }, 'MARKET_MISMATCH'],
    ['extra top key', { ...good(), createdBy: 'x' }, 'BAD_SHAPE'],
    ['rows not an array', { ...good(), rows: 'x' }, 'BAD_SHAPE'],
    ['extra row key (approvedBy)', good([{ version: 1, status: 'ACTIVE', effectiveFrom: null, effectiveTo: null, record: {}, approvedBy: 'x' }]), 'BAD_ROW'],
    ['draft status not publishable', good([{ version: 1, status: 'DRAFT', effectiveFrom: null, effectiveTo: null, record: {} }]), 'BAD_ROW'],
    ['bad date', good([{ version: 1, status: 'ACTIVE', effectiveFrom: 'nope', effectiveTo: null, record: {} }]), 'BAD_ROW'],
    ['bad version', good([{ version: 1.5, status: 'ACTIVE', effectiveFrom: null, effectiveTo: null, record: {} }]), 'BAD_ROW'],
    [`more than ${MAX_SNAPSHOT_ROWS} rows`, good(Array.from({ length: MAX_SNAPSHOT_ROWS + 1 }, (_, i) => ({ version: i + 1, status: 'ACTIVE', effectiveFrom: null, effectiveTo: null, record: {} }))), 'TOO_MANY_ROWS'],
  ])('%s -> not ok (%s)', (_n, raw, cause) => { expect(parseCounselSnapshot(raw, 'EG')).toEqual({ ok: false, cause }); });
});

describe('P12-22 ReplicaCounselRecordSource fail-closed reads', () => {
  // P12-22 PR-2: the owner's own apply time is required (age bound); NOW is a fixed fresh instant.
  const NOW = new Date('2026-06-01T00:10:00Z');
  const FRESH = new Date('2026-06-01T00:05:00Z');
  const snap = (rows: unknown[], updatedAt: Date | string | null | undefined = FRESH) => ({ data: { market: 'EG', asOf: '2026-05-31T00:00:00.000Z', rows }, version: 1, updatedAt });
  const active = [{ version: 3, status: 'ACTIVE', effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: null, record: rec() }];
  const mk = (r: (m: string, id: string) => Promise<any>, opts: { maxAgeMs?: number } = {}) => new ReplicaCounselRecordSource(r, { now: () => NOW, ...opts });

  it('reads the right replica model per kind and returns the row in force', async () => {
    const seen: string[] = [];
    const s = mk(async (m, id) => { seen.push(`${m}:${id}`); return snap(active); });
    expect(await s.read(COUNSEL_KIND, 'EG', AT)).toMatchObject({ state: 'OK', row: { version: 3 } });
    await s.read(DISCLOSURE_KIND, 'EG', AT);
    expect(seen).toEqual(['CommissionCounselSignoff:EG', 'CommissionDisclosure:EG']);
  });
  it('missing or deleted row, and no row in force: OK with null (the NOT_REVIEWED default applies)', async () => {
    expect(await mk(async () => null).read(COUNSEL_KIND, 'EG', AT)).toEqual({ state: 'OK', row: null });
    expect(await mk(async () => snap([])).read(COUNSEL_KIND, 'EG', AT)).toEqual({ state: 'OK', row: null });
  });
  it('reader error and unparsable payload: UNAVAILABLE, never throws', async () => {
    expect(await mk(async () => { throw new Error('db down'); }).read(COUNSEL_KIND, 'EG', AT)).toEqual({ state: 'UNAVAILABLE', cause: 'READ_ERROR' });
    expect(await mk(async () => ({ data: 'garbage', version: 1, updatedAt: FRESH })).read(COUNSEL_KIND, 'EG', AT)).toEqual({ state: 'UNAVAILABLE', cause: 'BAD_SHAPE' });
  });
  it('isCounselSourceBound: only a real source counts', () => {
    expect(isCounselSourceBound(undefined)).toBe(false);
    expect(isCounselSourceBound(null)).toBe(false);
    expect(isCounselSourceBound({})).toBe(false);
    expect(isCounselSourceBound(mk(async () => null))).toBe(true);
  });
});

describe('P12-22 gateDecision: unavailable state is closed with its own reason', () => {
  const g = (real: boolean, unavailable: boolean, r: CounselSignoff = rec()) => gateDecision(r, { kind: 'PAYOUT_ROUTE', key: 'PAYMOB', market: 'EG', real, unavailable });
  it('real + unavailable: blocked, NOT_REVIEWED, COUNSEL_STATE_UNAVAILABLE, even for an approved record', () => { expect(g(true, true)).toMatchObject({ allowed: false, reason: 'COUNSEL_STATE_UNAVAILABLE', status: 'NOT_REVIEWED', conditions: null }); });
  it('mock mode is never blocked by it', () => { expect(g(false, true)).toMatchObject({ allowed: true, reason: 'MOCK_MODE' }); });
  it('unavailable false or absent: unchanged', () => {
    expect(g(true, false)).toMatchObject({ allowed: true, reason: 'APPROVED' });
    expect(gateDecision(rec(), { kind: 'PAYOUT_ROUTE', key: 'PAYMOB', market: 'EG', real: true })).toMatchObject({ allowed: true });
  });
});

describe('P12-22 CommissionPolicyService with a bound source', () => {
  const never = () => { throw new Error('legacy path must not be used'); };
  const legacyDeps = { prisma: {} as any, config: { activateDue: never } as any, zoneReads: { of: never } as any };
  const svc = (src?: CounselRecordSource, real = true) => { const s = new CommissionPolicyService(legacyDeps.prisma, legacyDeps.config, legacyDeps.zoneReads, src); s.isReal = () => real; return s; };
  const okRow = (r: CounselSignoff): CounselRead => ({ state: 'OK', row: { payload: r, version: 4, effectiveFrom: new Date('2026-01-01T00:00:00Z') } });
  const src = (r: CounselRead | (() => never)): CounselRecordSource => ({ sourceKind: 'FIXTURE', read: async () => (typeof r === 'function' ? r() : r) });

  it('token name is stable', () => { expect(COUNSEL_RECORD_SOURCE).toBe('COUNSEL_RECORD_SOURCE'); });
  it('binding signal: unbound vs bound', () => {
    expect(svc().counselSourceBinding()).toEqual({ bound: false, sourceKind: null });
    expect(svc(src(okRow(rec()))).counselSourceBinding()).toEqual({ bound: true, sourceKind: 'FIXTURE' });
  });
  it('approved record read through the source, never the legacy path or activateDue', async () => {
    const s = svc(src(okRow(rec())));
    expect(await s.gate('EG', 'PAYOUT_ROUTE', 'PAYMOB')).toMatchObject({ allowed: true, reason: 'APPROVED' });
    expect((await s.counselFor('EG')).version).toBe(4);
  });
  it('no row: NOT_REVIEWED, COUNSEL_NOT_REVIEWED', async () => {
    expect(await svc(src({ state: 'OK', row: null })).gate('EG', 'PAYOUT_ROUTE', 'PAYMOB')).toMatchObject({ allowed: false, reason: 'COUNSEL_NOT_REVIEWED' });
  });
  it('unavailable and a throwing source: closed with COUNSEL_STATE_UNAVAILABLE; payoutRouteBlock returns the reason', async () => {
    const a = svc(src({ state: 'UNAVAILABLE', cause: 'x' }));
    expect(await a.gate('EG', 'PAYOUT_ROUTE', 'PAYMOB')).toMatchObject({ allowed: false, reason: 'COUNSEL_STATE_UNAVAILABLE', status: 'NOT_REVIEWED' });
    const b = svc(src(() => { throw new Error('boom'); }));
    expect(await b.gate('EG', 'COLLECTION_MODE', 'INVOICE_AND_COLLECT')).toMatchObject({ allowed: false, reason: 'COUNSEL_STATE_UNAVAILABLE' });
    b.marketOfOrg = async () => 'EG';
    expect(await b.payoutRouteBlock('org_1', 'paymob')).toBe('COUNSEL_STATE_UNAVAILABLE');
  });
  it('mock mode stays open even when the source is unavailable', async () => {
    expect(await svc(src({ state: 'UNAVAILABLE', cause: 'x' }), false).gate('EG', 'PAYOUT_ROUTE', 'PAYMOB')).toMatchObject({ allowed: true, reason: 'MOCK_MODE' });
  });
  it('OFF by default: with no source the legacy read is used unchanged (activateDue then ZoneReads)', async () => {
    const calls: string[] = [];
    const row = { payload: rec(), version: 2, effectiveFrom: new Date('2026-01-01T00:00:00Z') };
    const s = new CommissionPolicyService({} as any, { activateDue: async () => { calls.push('activateDue'); } } as any, { of: () => ({ findFirst: async () => { calls.push('findFirst'); return row; } }) } as any);
    s.isReal = () => true;
    expect(await s.gate('EG', 'PAYOUT_ROUTE', 'PAYMOB')).toMatchObject({ allowed: true, reason: 'APPROVED' });
    expect(calls).toEqual(['activateDue', 'findFirst']);
  });
  it('end to end: replica source -> service, snapshot missing = closed NOT_REVIEWED, garbage = closed UNAVAILABLE', async () => {
    const miss = svc(new ReplicaCounselRecordSource(async () => null, { now: () => new Date('2026-06-01T00:10:00Z') }));
    expect(await miss.gate('EG', 'PAYOUT_ROUTE', 'PAYMOB')).toMatchObject({ allowed: false, reason: 'COUNSEL_NOT_REVIEWED' });
    const bad = svc(new ReplicaCounselRecordSource(async () => ({ data: { nope: 1 }, version: 1, updatedAt: new Date() })));
    expect(await bad.gate('EG', 'PAYOUT_ROUTE', 'PAYMOB')).toMatchObject({ allowed: false, reason: 'COUNSEL_STATE_UNAVAILABLE' });
  });
});
