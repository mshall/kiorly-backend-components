import { COUNSEL_DEFAULT, type CounselSignoff } from './commission-policy';
import * as publicEntry from './commission-policy-public';
import { MAX_SNAPSHOT_ROWS, SNAPSHOT_STATUSES, parseCounselSnapshot, rowInForceFrom } from './counsel-record-source';
import { COUNSEL_SNAPSHOT_FORBIDDEN_RECORD_KEYS, CounselSnapshotBuildError, buildCounselSnapshot, type CounselSourceRow } from './counsel-snapshot-builder';

// P12-22 PR-2b: the publisher-side allow-list, written once next to the parser. FIXTURE values only (test data, not a legal record).
const rec = (over: Partial<CounselSignoff> = {}): CounselSignoff => ({ ...COUNSEL_DEFAULT, status: 'APPROVED', reviewerName: 'Fixture Reviewer', documentId: 'FIXTURE-1', reviewedOn: '2026-01-01', collectionModes: ['INVOICE_AND_COLLECT'], payoutRoutes: ['PAYMOB'], ...over });
const AS_OF = new Date('2026-06-01T00:00:00.000Z');
const d = (iso: string) => new Date(iso);
const row = (version: number, over: Partial<CounselSourceRow> = {}): CounselSourceRow => ({ version, status: 'ACTIVE', effectiveFrom: d('2026-01-01T00:00:00.000Z'), effectiveTo: null, record: rec(), ...over });
const build = (rows: readonly CounselSourceRow[], market = 'EG') => buildCounselSnapshot({ market, asOf: AS_OF, rows });
const causeOf = (fn: () => unknown): string => { try { fn(); } catch (e) { if (e instanceof CounselSnapshotBuildError) return e.cause; throw e; } return 'NO_THROW'; };

describe('buildCounselSnapshot: shape and allow-list', () => {
  it('emits exactly { market, asOf, rows } with exactly the five row keys', () => {
    const s = build([row(1)]);
    expect(Object.keys(s).sort()).toEqual(['asOf', 'market', 'rows']);
    expect(Object.keys(s.rows[0]).sort()).toEqual(['effectiveFrom', 'effectiveTo', 'record', 'status', 'version']);
    expect(s.market).toBe('EG');
    expect(s.asOf).toBe('2026-06-01T00:00:00.000Z');
  });
  it('drops every non-allow-listed field of the source row (createdBy, approvedBy, reason, ticket, history, checksum, anything)', () => {
    const dirty = { ...row(2), createdBy: 'u1', approvedBy: 'u2', reason: 'why', ticket: 'T-1', history: [{ v: 1 }], checksum: 'abc', id: 'x', kind: 'COMMISSION_COUNSEL_SIGNOFF', scope: 'MARKET', extra: { deep: 1 } } as CounselSourceRow;
    const s = build([dirty]);
    expect(Object.keys(s.rows[0]).sort()).toEqual(['effectiveFrom', 'effectiveTo', 'record', 'status', 'version']);
    const text = JSON.stringify(s);
    for (const k of ['createdBy', 'approvedBy', 'reason', 'ticket', 'history', 'checksum', 'u1', 'u2', 'T-1']) expect(text).not.toContain(k);
  });
  it('dates are ISO-8601 from Date#toISOString; null stays null', () => {
    const s = build([row(1, { effectiveFrom: d('2026-01-01T00:00:00.000Z'), effectiveTo: d('2027-01-01T00:00:00.000Z') }), row(2, { effectiveFrom: null })]);
    expect(s.rows.find((r) => r.version === 1)).toMatchObject({ effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: '2027-01-01T00:00:00.000Z' });
    expect(s.rows.find((r) => r.version === 2)).toMatchObject({ effectiveFrom: null, effectiveTo: null });
  });
  it('is value-blind: the record is carried through unchanged and nothing is defaulted or invented', () => {
    const r = rec({ status: 'APPROVED_WITH_CONDITIONS', conditions: 'fixture condition' });
    expect(build([row(1, { record: r })]).rows[0].record).toEqual(r);
    expect(build([]).rows).toEqual([]);
  });
  it('does not mutate its input and is deterministic', () => {
    const input = [row(2, { effectiveFrom: d('2026-02-01T00:00:00.000Z') }), row(1)];
    const copy = JSON.stringify(input);
    const a = build(input);
    expect(JSON.stringify(input)).toBe(copy);
    expect(build(input)).toEqual(a);
  });
});

describe('buildCounselSnapshot: which rows are published', () => {
  it('publishes APPROVED, ACTIVE, SUPERSEDED, ROLLED_BACK and nothing else (statuses come from the parser list)', () => {
    const statuses = ['APPROVED', 'ACTIVE', 'SUPERSEDED', 'ROLLED_BACK', 'WITHDRAWN', 'REJECTED', 'DRAFT', 'PENDING', 'PENDING_APPROVAL', 'approved', ''];
    const s = build(statuses.map((st, i) => row(i + 1, { status: st })));
    expect(s.rows.map((r) => r.status).sort()).toEqual([...SNAPSHOT_STATUSES].sort());
  });
  it('drops a row whose effectiveTo is at or before asOf; keeps null and later', () => {
    const s = build([row(1, { effectiveTo: AS_OF }), row(2, { effectiveTo: d('2026-05-31T23:59:59.999Z') }), row(3, { effectiveTo: d('2026-06-01T00:00:00.001Z') }), row(4, { effectiveTo: null })]);
    expect(s.rows.map((r) => r.version).sort()).toEqual([3, 4]);
  });
  it('orders newest effectiveFrom first, nulls last, ties by higher version', () => {
    const s = build([
      row(1, { effectiveFrom: d('2026-01-01T00:00:00.000Z') }),
      row(2, { effectiveFrom: null }),
      row(3, { effectiveFrom: d('2026-03-01T00:00:00.000Z') }),
      row(4, { effectiveFrom: d('2026-03-01T00:00:00.000Z') }),
      row(5, { effectiveFrom: null }),
    ]);
    expect(s.rows.map((r) => r.version)).toEqual([4, 3, 1, 5, 2]);
  });
  it(`exactly ${MAX_SNAPSHOT_ROWS} rows is fine; one more is a loud failure, never a truncation`, () => {
    const mk = (n: number) => Array.from({ length: n }, (_, i) => row(i + 1, { effectiveFrom: d(new Date(Date.UTC(2026, 0, 1 + i)).toISOString()) }));
    expect(build(mk(MAX_SNAPSHOT_ROWS)).rows).toHaveLength(MAX_SNAPSHOT_ROWS);
    expect(causeOf(() => build(mk(MAX_SNAPSHOT_ROWS + 1)))).toBe('TOO_MANY_ROWS');
  });
  it('the cap counts published rows only: filtered-out rows do not consume it', () => {
    const many = Array.from({ length: 50 }, (_, i) => row(i + 100, { status: 'WITHDRAWN' }));
    expect(build([row(1), ...many]).rows).toHaveLength(1);
  });
});

describe('buildCounselSnapshot: fails loud on bad input (the publisher write rolls back)', () => {
  it.each([
    ['empty market', () => build([row(1)], ''), 'BAD_MARKET'],
    ['non-string market', () => buildCounselSnapshot({ market: undefined as never, asOf: AS_OF, rows: [row(1)] }), 'BAD_MARKET'],
    ['invalid asOf', () => buildCounselSnapshot({ market: 'EG', asOf: new Date('nope'), rows: [row(1)] }), 'BAD_AS_OF'],
    ['string asOf', () => buildCounselSnapshot({ market: 'EG', asOf: '2026-06-01T00:00:00.000Z' as never, rows: [row(1)] }), 'BAD_AS_OF'],
    ['rows not an array', () => buildCounselSnapshot({ market: 'EG', asOf: AS_OF, rows: null as never }), 'BAD_INPUT'],
    ['fractional version', () => build([row(1.5)]), 'BAD_ROW'],
    ['string version', () => build([row('1' as never)]), 'BAD_ROW'],
    ['string date (only Date or null)', () => build([row(1, { effectiveFrom: '2026-01-01T00:00:00.000Z' as never })]), 'BAD_ROW'],
    ['invalid Date', () => build([row(1, { effectiveTo: new Date('nope') })]), 'BAD_ROW'],
    ['undefined date', () => build([row(1, { effectiveFrom: undefined as never })]), 'BAD_ROW'],
    ['undefined record (would vanish in JSON)', () => build([row(1, { record: undefined })]), 'BAD_ROW'],
    ['null row', () => build([null as never]), 'BAD_ROW'],
    ['duplicate version', () => build([row(1), row(1)]), 'DUPLICATE_VERSION'],
  ])('%s -> %s', (_n, fn, cause) => { expect(causeOf(fn)).toBe(cause); });
  it.each(COUNSEL_SNAPSHOT_FORBIDDEN_RECORD_KEYS.map((k) => [k]))('a record carrying a top-level %s key is refused', (k) => {
    expect(causeOf(() => build([row(1, { record: { ...rec(), [k]: 'x' } })]))).toBe('FORBIDDEN_RECORD_KEY');
  });
  it('the forbidden list names at least the design allow-list exclusions', () => {
    for (const k of ['createdBy', 'approvedBy', 'reason', 'ticket', 'history']) expect(COUNSEL_SNAPSHOT_FORBIDDEN_RECORD_KEYS).toContain(k);
  });
  it('a non-published row is not validated beyond its status (it is dropped before the strict checks)', () => {
    expect(build([row(1), { ...row(2), status: 'WITHDRAWN', effectiveFrom: 'junk' as never }]).rows).toHaveLength(1);
  });
});

describe('round trip: the output always passes parseCounselSnapshot', () => {
  it('a plain snapshot parses back to the same rows (dates as Date)', () => {
    const s = build([row(2, { effectiveFrom: d('2026-02-01T00:00:00.000Z') }), row(1)]);
    const p = parseCounselSnapshot(JSON.parse(JSON.stringify(s)), 'EG');
    expect(p.ok).toBe(true);
    if (p.ok) expect(p.rows.map((r) => [r.version, r.status, r.effectiveFrom?.toISOString() ?? null, r.effectiveTo?.toISOString() ?? null])).toEqual([[2, 'ACTIVE', '2026-02-01T00:00:00.000Z', null], [1, 'ACTIVE', '2026-01-01T00:00:00.000Z', null]]);
  });
  it('an empty snapshot parses (zero rows)', () => { expect(parseCounselSnapshot(build([]), 'EG')).toEqual({ ok: true, rows: [] }); });
  it('a market other than the one built is refused by the parser (market is bound into the payload)', () => {
    expect(parseCounselSnapshot(build([row(1)], 'EG'), 'SA')).toEqual({ ok: false, cause: 'MARKET_MISMATCH' });
  });

  // Deterministic generated property (no extra dependency): 3000 random inputs, every one either builds a snapshot the parser accepts or throws CounselSnapshotBuildError; never anything else.
  it('property: 3000 generated inputs build-and-parse, and the in-force row matches an independent evaluation', () => {
    let seed = 0x5eed1234;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
    const statuses = [...SNAPSHOT_STATUSES, 'WITHDRAWN', 'REJECTED', 'DRAFT', 'PENDING'];
    const base = Date.UTC(2026, 0, 1);
    const dates = [null, ...Array.from({ length: 12 }, (_, i) => new Date(base + i * 30 * 86_400_000 + (i % 3) * 1))];
    let built = 0; let refused = 0;
    for (let n = 0; n < 3000; n++) {
      const count = Math.floor(rnd() * 41);
      const rows: CounselSourceRow[] = Array.from({ length: count }, (_, i) => ({ version: i + 1, status: pick(statuses), effectiveFrom: pick(dates), effectiveTo: pick(dates), record: rec({ documentId: `F-${n}-${i}` }), createdBy: 'x', reason: 'y' } as CounselSourceRow));
      const at = new Date(base + Math.floor(rnd() * 400) * 86_400_000);
      let snap: ReturnType<typeof buildCounselSnapshot>;
      try { snap = buildCounselSnapshot({ market: 'EG', asOf: at, rows }); } catch (e) { expect(e).toBeInstanceOf(CounselSnapshotBuildError); expect((e as CounselSnapshotBuildError).cause).toBe('TOO_MANY_ROWS'); refused++; continue; }
      built++;
      const wire = JSON.parse(JSON.stringify(snap));
      const p = parseCounselSnapshot(wire, 'EG');
      expect(p.ok).toBe(true);
      if (!p.ok) continue;
      expect(p.rows.length).toBeLessThanOrEqual(MAX_SNAPSHOT_ROWS);
      for (const r of Object.values<Record<string, unknown>>(wire.rows)) expect(Object.keys(r).sort()).toEqual(['effectiveFrom', 'effectiveTo', 'record', 'status', 'version']);
      // independent evaluation straight from the source rows: in force at `at` (the publish time) must agree
      const published = rows.filter((r) => SNAPSHOT_STATUSES.includes(r.status) && (!r.effectiveTo || r.effectiveTo.getTime() > at.getTime()));
      expect(p.rows.map((r) => r.version).sort((a, b) => a - b)).toEqual(published.map((r) => r.version).sort((a, b) => a - b));
      const inForceSnap = rowInForceFrom(p.rows, at);
      const inForceSrc = rowInForceFrom(rows.map((r) => ({ version: r.version, status: r.status, effectiveFrom: r.effectiveFrom, effectiveTo: r.effectiveTo, record: r.record })), at);
      expect(inForceSnap?.version).toBe(inForceSrc?.version);
    }
    expect(built).toBeGreaterThan(2000);
    expect(refused).toBeGreaterThan(0);
  });
});

describe('public entry point', () => {
  it('commission-policy-public exports the builder next to the parser', () => {
    expect(publicEntry.buildCounselSnapshot).toBe(buildCounselSnapshot);
    expect(publicEntry.CounselSnapshotBuildError).toBe(CounselSnapshotBuildError);
    expect(publicEntry.parseCounselSnapshot).toBe(parseCounselSnapshot);
  });
});
