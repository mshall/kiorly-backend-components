import { COUNSEL_DEFAULT, type CounselSignoff } from './commission-policy';
import * as publicEntry from './commission-policy-public';
import { MAX_SNAPSHOT_ROWS, SNAPSHOT_STATUSES, parseCounselSnapshot, rowInForceFrom } from './counsel-record-source';
import { COUNSEL_SNAPSHOT_FORBIDDEN_RECORD_KEYS, COUNSEL_SNAPSHOT_MAX_RECORD_DEPTH, CounselSnapshotBuildError, buildCounselSnapshot, type CounselSourceRow } from './counsel-snapshot-builder';

// P12-22 PR-2b: the publisher-side allow-list, written once next to the parser. FIXTURE values only (test data, not a legal record).
const rec = (over: Partial<CounselSignoff> = {}): CounselSignoff => ({ ...COUNSEL_DEFAULT, status: 'APPROVED', reviewerName: 'Fixture Reviewer', documentId: 'FIXTURE-1', reviewedOn: '2026-01-01', collectionModes: ['INVOICE_AND_COLLECT'], payoutRoutes: ['PAYMOB'], ...over });
const AS_OF = new Date('2026-06-01T00:00:00.000Z');
const d = (iso: string) => new Date(iso);
const row = (version: number, over: Partial<CounselSourceRow> = {}): CounselSourceRow => ({ version, status: 'ACTIVE', effectiveFrom: d('2026-01-01T00:00:00.000Z'), effectiveTo: null, record: rec(), ...over });
const build = (rows: readonly CounselSourceRow[], market = 'EG') => buildCounselSnapshot({ market, asOf: AS_OF, rows });
const causeOf = (fn: () => unknown): string => { try { fn(); } catch (e) { if (e instanceof CounselSnapshotBuildError) return e.code; throw e; } return 'NO_THROW'; };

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
      try { snap = buildCounselSnapshot({ market: 'EG', asOf: at, rows }); } catch (e) { expect(e).toBeInstanceOf(CounselSnapshotBuildError); expect((e as CounselSnapshotBuildError).code).toBe('TOO_MANY_ROWS'); refused++; continue; }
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

describe('C1 deep forbidden-key scan (case, snake/camel, nesting, arrays, toJSON)', () => {
  const bad = (record: unknown) => causeOf(() => build([row(1, { record })]));
  it.each([['CreatedBy'], ['created_by'], ['CREATED_BY'], ['created-by'], ['Approved_By'], ['TICKET'], ['History'], ['Reason'], ['Checksum'], ['AUDIT']])('top-level %s is refused', (k) => { expect(bad({ ...rec(), [k]: 'x' })).toBe('FORBIDDEN_RECORD_KEY'); });
  it('a nested key is refused', () => {
    expect(bad({ ...rec(), meta: { inner: { createdBy: 'u' } } })).toBe('FORBIDDEN_RECORD_KEY');
    expect(bad({ ...rec(), meta: { Approved_By: 'u' } })).toBe('FORBIDDEN_RECORD_KEY');
  });
  it('a key inside an array of records is refused', () => {
    expect(bad({ ...rec(), items: [{ ok: 1 }, { ticket: 'T' }] })).toBe('FORBIDDEN_RECORD_KEY');
    expect(bad([{ reason: 'x' }])).toBe('FORBIDDEN_RECORD_KEY');
  });
  it('a toJSON() that returns a forbidden key is caught (the scan runs on the serialised form)', () => {
    expect(bad({ ...rec(), toJSON: () => ({ createdBy: 'u' }) })).toBe('FORBIDDEN_RECORD_KEY');
    expect(bad({ nested: { toJSON: () => ({ created_by: 'u' }) } })).toBe('FORBIDDEN_RECORD_KEY');
  });
  it('a getter returning a forbidden key is caught', () => {
    const r = { ...rec(), get meta() { return { History: [] }; } };
    expect(bad(r)).toBe('FORBIDDEN_RECORD_KEY');
  });
  it('legitimate names that merely contain a forbidden word are NOT refused (exact normalised match only)', () => {
    expect(bad({ ...rec(), showOverrideReason: true, ticketing: 1, historyNote: 'x', reasoning: 'y' })).toBe('NO_THROW');
  });
  it('values are not scanned, only keys', () => { expect(bad({ ...rec(), conditions: 'createdBy ticket history' })).toBe('NO_THROW'); });
});

describe('C2 JSON-safe, frozen output built once', () => {
  it('BigInt in the record throws CounselSnapshotBuildError, not a raw TypeError', () => { expect(causeOf(() => build([row(1, { record: { n: BigInt(1) } })]))).toBe('BAD_ROW'); });
  it('a cycle throws CounselSnapshotBuildError', () => { const a: Record<string, unknown> = {}; a.self = a; expect(causeOf(() => build([row(1, { record: a })]))).toBe('BAD_ROW'); });
  it('a throwing toJSON or getter throws CounselSnapshotBuildError', () => {
    expect(causeOf(() => build([row(1, { record: { toJSON() { throw new Error('boom'); } } })]))).toBe('BAD_ROW');
    expect(causeOf(() => build([row(1, { record: { get x(): never { throw new Error('boom'); } } })]))).toBe('BAD_ROW');
  });
  it('a record that serialises to nothing (function, symbol, toJSON undefined) is refused', () => {
    expect(causeOf(() => build([row(1, { record: () => 1 })]))).toBe('BAD_ROW');
    expect(causeOf(() => build([row(1, { record: { toJSON: () => undefined } })]))).toBe('BAD_ROW');
  });
  it('the record is a copy, not the input by reference; later mutation of the input does not change the snapshot', () => {
    const r = rec(); const s = build([row(1, { record: r })]);
    expect(s.rows[0].record).not.toBe(r);
    (r as { reviewerName: string }).reviewerName = 'changed';
    expect((s.rows[0].record as { reviewerName: string }).reviewerName).toBe('Fixture Reviewer');
  });
  it('a getter is evaluated once: the published value is what was validated', () => {
    let n = 0; const r = { ...rec(), get documentId() { n++; return n === 1 ? 'FIRST' : 'createdBy'; } };
    const s = build([row(1, { record: r })]);
    expect((s.rows[0].record as { documentId: string }).documentId).toBe('FIRST');
    expect(n).toBe(1);
  });
  it('the snapshot is deeply frozen', () => {
    const s = build([row(1)]);
    expect(Object.isFrozen(s)).toBe(true); expect(Object.isFrozen(s.rows)).toBe(true); expect(Object.isFrozen(s.rows[0])).toBe(true); expect(Object.isFrozen(s.rows[0].record)).toBe(true);
  });
  it('the error code does not shadow Error.cause', () => {
    try { build([row(1), row(1)]); } catch (e) { expect((e as Error).cause).toBeUndefined(); expect((e as CounselSnapshotBuildError).code).toBe('DUPLICATE_VERSION'); return; }
    throw new Error('expected throw');
  });
});

describe('W881 R1 bounded record depth (typed error at every depth, no stack overflow)', () => {
  const nest = (depth: number): unknown => { let v: unknown = { leaf: 1 }; for (let i = 1; i < depth; i++) v = { n: v }; return v; };
  it('the bound is 32', () => { expect(COUNSEL_SNAPSHOT_MAX_RECORD_DEPTH).toBe(32); });
  it('depth 32 is accepted, 33 is BAD_ROW', () => {
    expect(causeOf(() => build([row(1, { record: nest(32) })]))).toBe('NO_THROW');
    expect(causeOf(() => build([row(1, { record: nest(33) })]))).toBe('BAD_ROW');
  });
  it.each([[100], [3000], [5000], [7000], [200000]])('depth %i gives the typed BAD_ROW error, never a RangeError', (n) => {
    expect(causeOf(() => build([row(1, { record: nest(n) })]))).toBe('BAD_ROW');
  });
  it.each([[3000], [7000]])('arrays nested to depth %i give the same typed error', (n) => {
    let v: unknown = [1]; for (let i = 1; i < n; i++) v = [v];
    expect(causeOf(() => build([row(1, { record: v })]))).toBe('BAD_ROW');
  });
});

describe('W881 R2 canonical key order of record', () => {
  it('{a,b} and {b,a} serialise identically at every level', () => {
    const x = build([row(1, { record: { a: 1, b: { y: 1, x: [{ q: 1, p: 2 }] } } })]);
    const y = build([row(1, { record: { b: { x: [{ p: 2, q: 1 }], y: 1 }, a: 1 } })]);
    expect(JSON.stringify(x)).toBe(JSON.stringify(y));
    expect(Object.keys(x.rows[0].record as object)).toEqual(['a', 'b']);
  });
  it('a __proto__ key stays an own data key (no prototype pollution) and is not lost', () => {
    const rcd = JSON.parse('{"__proto__":{"polluted":1},"z":1}');
    const out = build([row(1, { record: rcd })]).rows[0].record as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.keys(out)).toEqual(['__proto__', 'z']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('W881 R3 asOf and market validation', () => {
  const asOfCause = (asOf: Date) => causeOf(() => buildCounselSnapshot({ market: 'EG', asOf, rows: [row(1)] }));
  it.each([['year 10000', new Date(Date.UTC(10000, 0, 1))], ['year 0', new Date('0000-01-01T00:00:00.000Z')], ['negative year', new Date(Date.UTC(-1, 0, 1))]])('asOf %s is BAD_AS_OF', (_n, dt) => { expect(asOfCause(dt)).toBe('BAD_AS_OF'); });
  it('asOf at the 0001 and 9999 edges is accepted and round-trips', () => {
    expect(asOfCause(new Date('0001-01-01T00:00:00.000Z'))).toBe('NO_THROW');
    expect(asOfCause(new Date('9999-12-31T23:59:59.999Z'))).toBe('NO_THROW');
  });
  it.each([['eg'], ['EG '], [' EG'], ['EG\n'], ['E'], ['EGY'], ['E G'], ['E1'], ['ÉG'], ['EG\u200b']])('market %j is BAD_MARKET', (m) => {
    expect(causeOf(() => buildCounselSnapshot({ market: m, asOf: AS_OF, rows: [row(1)] }))).toBe('BAD_MARKET');
  });
  it('a two-letter uppercase code is accepted', () => { expect(causeOf(() => build([row(1)], 'SA'))).toBe('NO_THROW'); });
});

describe('W881 delta gaps G1 and G2', () => {
  it('G1: an asOf Date subclass whose toISOString disagrees with its time is refused (the round-trip check is load-bearing)', () => {
    class LyingDate extends Date { toISOString(): string { return '2020-01-01T00:00:00.000Z'; } }
    const liar = new LyingDate('2026-06-01T00:00:00.000Z');
    expect(liar instanceof Date && !Number.isNaN(liar.getTime())).toBe(true);
    expect(causeOf(() => buildCounselSnapshot({ market: 'EG', asOf: liar, rows: [row(1)] }))).toBe('BAD_AS_OF');
  });
  it('G2: unsorted arrays inside record keep their order at every level (only object keys are sorted; sorting an array would change a class F value)', () => {
    const record = { z: ['Z', 'A', 'M'], a: { list: [3, 1, 2], pairs: [{ b: 2, a: 1 }, { d: 4, c: 3 }, { b: 0 }] }, m: [['y', 'x'], ['b', 'a']] };
    const out = build([row(1, { record })]).rows[0].record as typeof record;
    expect(out.z).toEqual(['Z', 'A', 'M']);
    expect(out.a.list).toEqual([3, 1, 2]);
    expect(out.a.pairs.map((p) => Object.keys(p))).toEqual([['a', 'b'], ['c', 'd'], ['b']]);
    expect(out.a.pairs[0]).toEqual({ a: 1, b: 2 });
    expect(out.m).toEqual([['y', 'x'], ['b', 'a']]);
    expect(Object.keys(out)).toEqual(['a', 'm', 'z']);
  });
});

describe('public entry point', () => {
  it('commission-policy-public exports the builder next to the parser', () => {
    expect(publicEntry.buildCounselSnapshot).toBe(buildCounselSnapshot);
    expect(publicEntry.CounselSnapshotBuildError).toBe(CounselSnapshotBuildError);
    expect(publicEntry.parseCounselSnapshot).toBe(parseCounselSnapshot);
  });
});
