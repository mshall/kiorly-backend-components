import * as publicEntry from './market-core-public';
import { validateMarketProfile } from './market-profile';
import { CONFIG_SNAPSHOT_MAX_RECORD_DEPTH, CONFIG_SNAPSHOT_MAX_ROWS } from '../common/config-snapshot-allowlist';
import {
  MARKET_PROFILE_KIND, MARKET_PROFILE_REPLICA_MODEL, MARKET_PROFILE_SNAPSHOT_ROW_KEYS, MARKET_PROFILE_SNAPSHOT_STATUSES, MARKET_PROFILE_SNAPSHOT_TOP_KEYS, MarketProfileSnapshotBuildError, buildMarketProfileSnapshot,
  parseMarketProfileSnapshot, type MarketProfileSourceRow,
} from './market-profile-snapshot';

// P12-24: the MARKET_PROFILE publisher-side allow-list (merged design AH_C2_P12_24 Appendix A, the S3 replica alternative). FIXTURE values only: generic names, no real market record.
const AS_OF = new Date('2026-06-01T00:00:00.000Z');
const d = (iso: string) => new Date(iso);
const FACTS: Record<string, { currency: string; phoneCode: string; timezone: string }> = {
  EG: { currency: 'EGP', phoneCode: '+20', timezone: 'Africa/Cairo' },
  SA: { currency: 'SAR', phoneCode: '+966', timezone: 'Asia/Riyadh' },
  AE: { currency: 'AED', phoneCode: '+971', timezone: 'Asia/Dubai' },
};
const profile = (cc = 'EG', over: Record<string, unknown> = {}) => ({
  cc, name: { ar: 'سوق تجريبي', en: 'Fixture market' }, currency: FACTS[cc].currency, minorUnits: 2, phoneCode: FACTS[cc].phoneCode, phoneRegion: cc, timezone: FACTS[cc].timezone, locales: ['ar', 'en'], defaultLocale: 'ar',
  canonicalSegment: cc.toLowerCase(), quietHours: { start: '21:00', end: '09:00' }, workingWeek: [0, 1, 2, 3, 4, 6],
  geographyRef: null, specialtiesRef: null, dataCellId: null, consentDefaultsRef: null, providerImportBatchId: null,
  regulation: { marketingLicenceRequired: true, marketingLicenceHeld: false, consentRegimeId: 'pending-counsel', minimumAge: 18, healthAdvertisingRestricted: true, reviewMarkupAllowed: true, dataExportRuleId: 'pending-counsel' },
  ...over,
});
const row = (version: number, over: Partial<MarketProfileSourceRow> = {}): MarketProfileSourceRow => ({ version, status: 'ACTIVE', effectiveFrom: d('2026-01-01T00:00:00.000Z'), effectiveTo: null, record: profile(), ...over });
const build = (rows: readonly MarketProfileSourceRow[], market = 'EG', asOf = AS_OF) => buildMarketProfileSnapshot({ market, asOf, rows });
const causeOf = (fn: () => unknown): string => { try { fn(); } catch (e) { if (e instanceof MarketProfileSnapshotBuildError) return e.code; throw e; } return 'NO_THROW'; };

describe('buildMarketProfileSnapshot: shape and allow-list', () => {
  it('emits exactly { market, asOf, rows } with exactly the five row keys, and pins the Appendix A names', () => {
    const s = build([row(1)]);
    expect(Object.keys(s).sort()).toEqual([...MARKET_PROFILE_SNAPSHOT_TOP_KEYS].sort());
    expect(Object.keys(s.rows[0]).sort()).toEqual([...MARKET_PROFILE_SNAPSHOT_ROW_KEYS].sort());
    expect(s.market).toBe('EG');
    expect(s.asOf).toBe('2026-06-01T00:00:00.000Z');
    expect(s.rows[0]).toMatchObject({ version: 1, status: 'ACTIVE' });
    expect(MARKET_PROFILE_KIND).toBe('MARKET_PROFILE');
    expect(MARKET_PROFILE_REPLICA_MODEL).toBe('MarketProfile');
  });
  it('drops every non-allow-listed field of the source row (createdBy, approvedBy, approvedAt, reason, ticket, announcement, checksum, supersedesId, history, audit, anything)', () => {
    const dirty = { ...row(2), createdBy: 'u1', approvedBy: 'u2', approvedAt: 'AT_VALUE', reason: 'WHY_VALUE', ticket: 'TICKET_VALUE', announcement: 'ANNOUNCEMENT_VALUE', checksum: 'CHECKSUM_VALUE', supersedesId: 'SUPERSEDES_VALUE', history: [{ v: 1 }], audit: [{ a: 1 }], kind: 'MARKET_PROFILE', scope: 'MARKET', scopeId: 'EG', effectiveFrom2: 'x', extra: { deep: 1 } } as MarketProfileSourceRow;
    const s = build([dirty]);
    expect(Object.keys(s.rows[0]).sort()).toEqual([...MARKET_PROFILE_SNAPSHOT_ROW_KEYS].sort());
    const text = JSON.stringify(s);
    for (const k of ['createdBy', 'approvedBy', 'approvedAt', 'ticket', 'announcement', 'checksum', 'supersedesId', 'history', 'audit', 'u1', 'u2', 'AT_VALUE', 'WHY_VALUE', 'TICKET_VALUE', 'ANNOUNCEMENT_VALUE', 'CHECKSUM_VALUE', 'SUPERSEDES_VALUE']) expect(text).not.toContain(k);
  });
  it('the record carries no createdBy, approvedBy, reason, ticket or checksum and no extra top-level source field', () => {
    const s = build([row(1)]);
    const wire = JSON.parse(JSON.stringify(s));
    expect(Object.keys(wire.rows[0]).sort()).toEqual(['effectiveFrom', 'effectiveTo', 'record', 'status', 'version']);
    expect(Object.keys(wire.rows[0].record).sort()).toEqual(Object.keys(profile()).sort());
    expect(validateMarketProfile(wire.rows[0].record)).toEqual([]);
  });
  it('dates are ISO-8601 from Date#toISOString; null stays null', () => {
    const s = build([row(1, { effectiveFrom: d('2026-01-01T00:00:00.000Z'), effectiveTo: d('2027-01-01T00:00:00.000Z') }), row(2, { effectiveFrom: null })]);
    expect(s.rows.find((r) => r.version === 1)).toMatchObject({ effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: '2027-01-01T00:00:00.000Z' });
    expect(s.rows.find((r) => r.version === 2)).toMatchObject({ effectiveFrom: null, effectiveTo: null });
  });
  it('is value-blind: the record round-trips unchanged, including the order of workingWeek and locales; nothing is defaulted or invented', () => {
    const p = profile('EG', { workingWeek: [6, 0, 1, 2, 3, 4], locales: ['en', 'ar'], defaultLocale: 'en', quietHours: { start: '23:15', end: '07:45' } });
    const s = build([row(1, { record: p })]);
    expect(s.rows[0].record).toEqual(p);
    expect((s.rows[0].record as { workingWeek: number[] }).workingWeek).toEqual([6, 0, 1, 2, 3, 4]);
    expect((s.rows[0].record as { locales: string[] }).locales).toEqual(['en', 'ar']);
    expect(build([]).rows).toEqual([]);
  });
  it('canonicalises record key order at every level but never reorders arrays', () => {
    const reverseKeys = (v: unknown): unknown => Array.isArray(v) ? v.map(reverseKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).reverse().map((k) => [k, reverseKeys((v as Record<string, unknown>)[k])])) : v;
    const two = profile('EG', { workingWeek: [6, 0, 1, 2, 3, 4] });
    expect(JSON.stringify(build([row(1, { record: two })]))).toBe(JSON.stringify(build([row(1, { record: reverseKeys(two) })])));
    expect((build([row(1, { record: reverseKeys(two) })]).rows[0].record as { workingWeek: number[] }).workingWeek).toEqual([6, 0, 1, 2, 3, 4]);
  });
  it('does not mutate its input and is deterministic', () => {
    const input = [row(2, { effectiveFrom: d('2026-02-01T00:00:00.000Z') }), row(1)];
    const copy = JSON.stringify(input);
    const a = build(input);
    expect(JSON.stringify(input)).toBe(copy);
    expect(build(input)).toEqual(a);
  });
  it('shares nothing with the input and is deeply frozen', () => {
    const p = profile();
    const s = build([row(1, { record: p })]);
    expect(s.rows[0].record).not.toBe(p);
    (p as { name: { en: string } }).name.en = 'changed-after-build';
    expect((s.rows[0].record as { name: { en: string } }).name.en).toBe('Fixture market');
    expect(Object.isFrozen(s)).toBe(true); expect(Object.isFrozen(s.rows)).toBe(true); expect(Object.isFrozen(s.rows[0])).toBe(true); expect(Object.isFrozen(s.rows[0].record)).toBe(true);
  });
});

describe('buildMarketProfileSnapshot: which rows are published', () => {
  it('publishes APPROVED and ACTIVE only; SUPERSEDED, ROLLED_BACK and the draft/pending/rejected/withdrawn states are dropped', () => {
    const statuses = ['APPROVED', 'ACTIVE', 'SUPERSEDED', 'ROLLED_BACK', 'WITHDRAWN', 'REJECTED', 'DRAFT', 'PENDING', 'PENDING_APPROVAL', 'active', ''];
    const s = build(statuses.map((st, i) => row(i + 1, { status: st })));
    expect(s.rows.map((r) => r.status).sort()).toEqual([...MARKET_PROFILE_SNAPSHOT_STATUSES].sort());
    expect([...MARKET_PROFILE_SNAPSHOT_STATUSES].sort()).toEqual(['ACTIVE', 'APPROVED']);
  });
  it('drops a row whose effectiveTo is at or before asOf; keeps null and later', () => {
    const s = build([row(1, { effectiveTo: AS_OF }), row(2, { effectiveTo: d('2026-05-31T23:59:59.999Z') }), row(3, { effectiveTo: d('2026-06-01T00:00:00.001Z') }), row(4, { effectiveTo: null })]);
    expect(s.rows.map((r) => r.version).sort()).toEqual([3, 4]);
  });
  it('keeps a scheduled APPROVED row whose effectiveFrom is after asOf (the owner predicate switches at effectiveFrom <= at)', () => {
    const s = build([row(1, { effectiveFrom: d('2026-07-01T00:00:00.000Z'), status: 'APPROVED' })]);
    expect(s.rows).toHaveLength(1);
    expect(s.rows[0]).toMatchObject({ version: 1, status: 'APPROVED', effectiveFrom: '2026-07-01T00:00:00.000Z' });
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
  it(`exactly ${CONFIG_SNAPSHOT_MAX_ROWS} rows is fine; one more is a loud failure, never a truncation`, () => {
    const mk = (n: number) => Array.from({ length: n }, (_, i) => row(i + 1, { effectiveFrom: d(new Date(Date.UTC(2026, 0, 1 + i)).toISOString()) }));
    expect(build(mk(CONFIG_SNAPSHOT_MAX_ROWS)).rows).toHaveLength(CONFIG_SNAPSHOT_MAX_ROWS);
    expect(causeOf(() => build(mk(CONFIG_SNAPSHOT_MAX_ROWS + 1)))).toBe('TOO_MANY_ROWS');
  });
  it('the cap counts published rows only: filtered-out rows do not consume it', () => {
    expect(build([row(1), ...Array.from({ length: 50 }, (_, i) => row(i + 100, { status: 'SUPERSEDED' }))]).rows).toHaveLength(1);
  });
});

describe('buildMarketProfileSnapshot: fails loud on bad input (the publisher write rolls back)', () => {
  it.each([
    ['rows not an array', () => buildMarketProfileSnapshot({ market: 'EG', asOf: AS_OF, rows: null as never }), 'BAD_INPUT'],
    ['null input', () => buildMarketProfileSnapshot(null as never), 'BAD_INPUT'],
    ['empty market', () => build([row(1)], ''), 'BAD_MARKET'],
    ['non-string market', () => buildMarketProfileSnapshot({ market: undefined as never, asOf: AS_OF, rows: [row(1)] }), 'BAD_MARKET'],
    ['invalid asOf', () => build([row(1)], 'EG', new Date('nope')), 'BAD_AS_OF'],
    ['string asOf', () => buildMarketProfileSnapshot({ market: 'EG', asOf: '2026-06-01T00:00:00.000Z' as never, rows: [row(1)] }), 'BAD_AS_OF'],
    ['asOf year 10000', () => build([row(1)], 'EG', new Date(Date.UTC(10000, 0, 1))), 'BAD_AS_OF'],
    ['fractional version', () => build([row(1.5)]), 'BAD_ROW'],
    ['string version', () => build([row('1' as never)]), 'BAD_ROW'],
    ['zero version', () => build([row(0)]), 'BAD_ROW'],
    ['negative version', () => build([row(-1)]), 'BAD_ROW'],
    ['string date (only Date or null)', () => build([row(1, { effectiveFrom: '2026-01-01T00:00:00.000Z' as never })]), 'BAD_ROW'],
    ['invalid Date', () => build([row(1, { effectiveTo: new Date('nope') })]), 'BAD_ROW'],
    ['undefined date', () => build([row(1, { effectiveFrom: undefined as never })]), 'BAD_ROW'],
    ['undefined record (would vanish in JSON)', () => build([row(1, { record: undefined })]), 'BAD_ROW'],
    ['null row', () => build([null as never]), 'BAD_ROW'],
    ['duplicate version', () => build([row(1), row(1)]), 'DUPLICATE_VERSION'],
  ])('%s -> %s', (_n, fn, cause) => { expect(causeOf(fn)).toBe(cause); });

  it.each([['eg'], ['EG '], [' EG'], ['EG\n'], ['E'], ['EGY'], ['E G'], ['E1'], ['ÉG'], ['EG\u200b']])('market %j is BAD_MARKET', (m) => {
    expect(causeOf(() => buildMarketProfileSnapshot({ market: m, asOf: AS_OF, rows: [row(1)] }))).toBe('BAD_MARKET');
  });
  it.each([
    ['empty object', {}],
    ['an unknown top-level key', { ...profile(), extra: 1 }],
    ['an unknown regulation key', { ...profile(), regulation: { ...profile().regulation, extra: true } }],
    ['an invalid timezone', { ...profile(), timezone: 'Mars/Base' }],
    ['equal quiet-hour bounds', { ...profile(), quietHours: { start: '21:00', end: '21:00' } }],
    ['a missing regulation', (() => { const p: Record<string, unknown> = profile(); delete p.regulation; return p; })()],
  ])('a record the market-profile validator refuses is BAD_RECORD: %s', (_n, record) => {
    expect(causeOf(() => build([row(1, { record })]))).toBe('BAD_RECORD');
  });
  it('a record for another market is BAD_RECORD (the snapshot is bound to its market, like scopeId in the service)', () => {
    expect(causeOf(() => build([row(1, { record: profile('SA') })], 'EG'))).toBe('BAD_RECORD');
    expect(causeOf(() => build([row(1, { record: profile('EG') })], 'SA'))).toBe('BAD_RECORD');
    expect(build([row(1, { record: profile('SA') })], 'SA').market).toBe('SA');
  });
  it('a non-published row is not validated beyond its status (it is dropped before the strict checks)', () => {
    expect(build([row(1), { ...row(2), status: 'SUPERSEDED', effectiveFrom: 'junk' as never, record: undefined }]).rows).toHaveLength(1);
  });
  it('BigInt, cycles, throwing toJSON or getters, and records that serialise to nothing are typed BAD_ROW, never raw TypeErrors', () => {
    expect(causeOf(() => build([row(1, { record: { n: BigInt(1) } })]))).toBe('BAD_ROW');
    const a: Record<string, unknown> = {}; a.self = a;
    expect(causeOf(() => build([row(1, { record: a })]))).toBe('BAD_ROW');
    expect(causeOf(() => build([row(1, { record: { toJSON() { throw new Error('boom'); } } })]))).toBe('BAD_ROW');
    expect(causeOf(() => build([row(1, { record: { get x(): never { throw new Error('boom'); } } })]))).toBe('BAD_ROW');
    expect(causeOf(() => build([row(1, { record: () => 1 })]))).toBe('BAD_ROW');
    expect(causeOf(() => build([row(1, { record: { toJSON: () => undefined } })]))).toBe('BAD_ROW');
  });
  it('a getter is evaluated once: the published value is what was validated (not the second read)', () => {
    let n = 0;
    const p = { ...profile(), get currency() { n++; return n === 1 ? 'EGP' : 'BAD'; } };
    const s = build([row(1, { record: p })]);
    expect((s.rows[0].record as { currency: string }).currency).toBe('EGP');
    expect(n).toBe(1);
  });
  it(`record nesting: depth ${CONFIG_SNAPSHOT_MAX_RECORD_DEPTH} passes the copy and the validator, ${CONFIG_SNAPSHOT_MAX_RECORD_DEPTH + 1} is BAD_ROW, and 200000 deep is a typed BAD_ROW, never a RangeError`, () => {
    const nest = (depth: number): unknown => { let v: unknown = { leaf: 1 }; for (let i = 1; i < depth; i++) v = { n: v }; return v; };
    expect(CONFIG_SNAPSHOT_MAX_RECORD_DEPTH).toBe(32);
    // record root depth 1 -> name 2 -> `extra` inside name occupies absolute depth 2 + d (name validation accepts extra keys next to ar/en)
    const at = (absolute: number) => profile('EG', { name: { ar: 'سوق تجريبي', en: 'Fixture market', extra: nest(absolute - 2) } });
    expect(causeOf(() => build([row(1, { record: at(32) })]))).toBe('NO_THROW');
    expect(causeOf(() => build([row(1, { record: at(33) })]))).toBe('BAD_ROW');
    expect(causeOf(() => build([row(1, { record: nest(200000) })]))).toBe('BAD_ROW');
  });
  it('the error code does not shadow Error.cause', () => {
    try { build([row(1), row(1)]); } catch (e) { expect((e as Error).cause).toBeUndefined(); expect((e as MarketProfileSnapshotBuildError).code).toBe('DUPLICATE_VERSION'); return; }
    throw new Error('expected throw');
  });
});

describe('round trip: the output always passes parseMarketProfileSnapshot', () => {
  it('a plain snapshot parses back to the same rows (dates as Date) and the same asOf', () => {
    const s = build([row(2, { effectiveFrom: d('2026-02-01T00:00:00.000Z'), status: 'APPROVED' }), row(1)]);
    const p = parseMarketProfileSnapshot(JSON.parse(JSON.stringify(s)), 'EG');
    expect(p.ok).toBe(true);
    if (p.ok) {
      expect(p.asOf.toISOString()).toBe('2026-06-01T00:00:00.000Z');
      expect(p.rows.map((r) => [r.version, r.status, r.effectiveFrom?.toISOString() ?? null, r.effectiveTo?.toISOString() ?? null])).toEqual([
        [2, 'APPROVED', '2026-02-01T00:00:00.000Z', null], [1, 'ACTIVE', '2026-01-01T00:00:00.000Z', null],
      ]);
    }
  });
  it('an empty snapshot parses (zero rows)', () => { expect(parseMarketProfileSnapshot(build([]), 'EG')).toEqual({ ok: true, asOf: AS_OF, rows: [] }); });
  it('the parser is structural only: it does not validate the record payload (the Appendix A predicate skips an invalid row)', () => {
    const wire = JSON.parse(JSON.stringify(build([row(1)])));
    wire.rows[0].record = {};
    expect(parseMarketProfileSnapshot(wire, 'EG')).toMatchObject({ ok: true, rows: [{ version: 1, record: {} }] });
  });

  const good = () => JSON.parse(JSON.stringify(build([row(1)])));
  const bad = (mutate: (s: any) => void) => { const s = good(); mutate(s); return s; };
  it.each([
    ['raw null', () => null, 'BAD_SHAPE'],
    ['raw array', () => [], 'BAD_SHAPE'],
    ['raw string', () => 'EG', 'BAD_SHAPE'],
    ['extra envelope key', () => bad((s) => { s.createdBy = 'u1'; }), 'BAD_SHAPE'],
    ['missing envelope key', () => bad((s) => { delete s.market; }), 'BAD_SHAPE'],
    ['missing rows', () => bad((s) => { delete s.rows; }), 'BAD_SHAPE'],
    ['rows not an array', () => bad((s) => { s.rows = {}; }), 'BAD_SHAPE'],
    ['asOf not ISO (no offset)', () => bad((s) => { s.asOf = '2026-06-01'; }), 'BAD_SHAPE'],
    ['asOf not a date', () => bad((s) => { s.asOf = 'June 1'; }), 'BAD_SHAPE'],
    ['asOf null', () => bad((s) => { s.asOf = null; }), 'BAD_SHAPE'],
    ['more than 20 rows', () => bad((s) => { s.rows = Array.from({ length: CONFIG_SNAPSHOT_MAX_ROWS + 1 }, (_, i) => ({ ...s.rows[0], version: i + 1 })); }), 'TOO_MANY_ROWS'],
    ['extra row key', () => bad((s) => { s.rows[0].createdBy = 'u1'; }), 'BAD_ROW'],
    ['extra row key from the source table', () => bad((s) => { s.rows[0].ticket = 'PROPOSED_DEFAULT'; }), 'BAD_ROW'],
    ['missing row key record', () => bad((s) => { delete s.rows[0].record; }), 'BAD_ROW'],
    ['missing row key version', () => bad((s) => { delete s.rows[0].version; }), 'BAD_ROW'],
    ['row not an object', () => bad((s) => { s.rows[0] = 'x'; }), 'BAD_ROW'],
    ['fractional version', () => bad((s) => { s.rows[0].version = 1.5; }), 'BAD_ROW'],
    ['string version', () => bad((s) => { s.rows[0].version = '1'; }), 'BAD_ROW'],
    ['zero version', () => bad((s) => { s.rows[0].version = 0; }), 'BAD_ROW'],
    ['bad status SUPERSEDED', () => bad((s) => { s.rows[0].status = 'SUPERSEDED'; }), 'BAD_ROW'],
    ['bad status ROLLED_BACK', () => bad((s) => { s.rows[0].status = 'ROLLED_BACK'; }), 'BAD_ROW'],
    ['bad status WITHDRAWN', () => bad((s) => { s.rows[0].status = 'WITHDRAWN'; }), 'BAD_ROW'],
    ['bad status lowercase', () => bad((s) => { s.rows[0].status = 'active'; }), 'BAD_ROW'],
    ['effectiveFrom not ISO', () => bad((s) => { s.rows[0].effectiveFrom = '2026-01-01'; }), 'BAD_ROW'],
    ['effectiveTo not ISO', () => bad((s) => { s.rows[0].effectiveTo = 'June 1'; }), 'BAD_ROW'],
    ['effectiveFrom impossible date', () => bad((s) => { s.rows[0].effectiveFrom = '2026-13-01T00:00:00.000Z'; }), 'BAD_ROW'],
    ['effectiveTo numeric', () => bad((s) => { s.rows[0].effectiveTo = 5; }), 'BAD_ROW'],
  ])('parser refuses %s -> %s', (_n, raw, cause) => { expect(parseMarketProfileSnapshot(raw(), 'EG')).toEqual({ ok: false, cause }); });
  it('a market other than the one built is refused by the parser (market is bound into the payload)', () => {
    expect(parseMarketProfileSnapshot(build([row(1)], 'EG'), 'SA')).toEqual({ ok: false, cause: 'MARKET_MISMATCH' });
    expect(parseMarketProfileSnapshot(build([row(1)], 'EG'), 'eg')).toEqual({ ok: false, cause: 'MARKET_MISMATCH' });
  });

  // Deterministic generated property (no extra dependency): 1200 random inputs, every one either builds a snapshot the parser accepts or throws MarketProfileSnapshotBuildError; never anything else.
  it('property: 1200 generated inputs build-and-parse, and the published set, order and first in-force row match an independent evaluation', () => {
    let seed = 0x5eed1241;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
    const statuses = [...MARKET_PROFILE_SNAPSHOT_STATUSES, 'SUPERSEDED', 'ROLLED_BACK', 'WITHDRAWN', 'REJECTED', 'DRAFT', 'PENDING_APPROVAL'];
    const base = Date.UTC(2026, 0, 1);
    const dates = [null, ...Array.from({ length: 12 }, (_, i) => new Date(base + i * 30 * 86_400_000 + (i % 3) * 1))];
    let built = 0; let refused = 0;
    for (let n = 0; n < 1200; n++) {
      const count = Math.floor(rnd() * 140);
      const rows: MarketProfileSourceRow[] = Array.from({ length: count }, (_, i) => ({ version: i + 1, status: pick(statuses), effectiveFrom: pick(dates), effectiveTo: pick(dates), record: profile('EG', { name: { ar: 'سوق تجريبي', en: `Fixture market ${n}-${i}` } }), createdBy: 'x', approvedBy: 'y', reason: 'z' } as MarketProfileSourceRow));
      const at = new Date(base + Math.floor(rnd() * 400) * 86_400_000);
      let snap: ReturnType<typeof buildMarketProfileSnapshot>;
      try { snap = buildMarketProfileSnapshot({ market: 'EG', asOf: at, rows }); } catch (e) { expect(e).toBeInstanceOf(MarketProfileSnapshotBuildError); expect((e as MarketProfileSnapshotBuildError).code).toBe('TOO_MANY_ROWS'); refused++; continue; }
      built++;
      const wire = JSON.parse(JSON.stringify(snap));
      const p = parseMarketProfileSnapshot(wire, 'EG');
      expect(p.ok).toBe(true);
      if (!p.ok) continue;
      expect(p.rows.length).toBeLessThanOrEqual(CONFIG_SNAPSHOT_MAX_ROWS);
      expect(Object.keys(wire).sort()).toEqual([...MARKET_PROFILE_SNAPSHOT_TOP_KEYS].sort());
      for (const r of Object.values<Record<string, unknown>>(wire.rows)) expect(Object.keys(r).sort()).toEqual([...MARKET_PROFILE_SNAPSHOT_ROW_KEYS].sort());
      // independent evaluation straight from the source rows: published set and order
      const published = rows.filter((r) => MARKET_PROFILE_SNAPSHOT_STATUSES.includes(r.status) && (!r.effectiveTo || r.effectiveTo.getTime() > at.getTime()));
      expect(p.rows.map((r) => r.version).sort((a, b) => a - b)).toEqual(published.map((r) => r.version).sort((a, b) => a - b));
      const expectedOrder = [...published].sort((a, b) => { const fa = a.effectiveFrom ? a.effectiveFrom.getTime() : -Infinity; const fb = b.effectiveFrom ? b.effectiveFrom.getTime() : -Infinity; return fa === fb ? b.version - a.version : fb - fa; });
      expect(wire.rows.map((r: { version: number }) => r.version)).toEqual(expectedOrder.map((r) => r.version));
      for (const pr of p.rows) expect(pr.record).toEqual(rows.find((r) => r.version === pr.version)!.record);
      // independent first-in-force evaluation: statuses, effectiveFrom <= at, effectiveTo null or after at, newest effectiveFrom, ties higher version
      const inForce = (rr: readonly { version: number; status: string; effectiveFrom: Date | null; effectiveTo: Date | null }[]) => {
        let best: (typeof rr)[number] | null = null;
        for (const r of rr) { if (!MARKET_PROFILE_SNAPSHOT_STATUSES.includes(r.status) || !r.effectiveFrom || r.effectiveFrom.getTime() > at.getTime()) continue; if (r.effectiveTo && r.effectiveTo.getTime() <= at.getTime()) continue; if (!best || r.effectiveFrom.getTime() > best.effectiveFrom!.getTime() || (r.effectiveFrom.getTime() === best.effectiveFrom!.getTime() && r.version > best.version)) best = r; }
        return best ? best.version : null;
      };
      expect(inForce(p.rows) === inForce(published)).toBe(true);
    }
    expect(built).toBeGreaterThan(800);
    expect(refused).toBeGreaterThan(0);
  });
});

describe('public entry point', () => {
  it('market-core-public exports the builder and parser next to the market-profile validator', () => {
    expect(publicEntry.buildMarketProfileSnapshot).toBe(buildMarketProfileSnapshot);
    expect(publicEntry.parseMarketProfileSnapshot).toBe(parseMarketProfileSnapshot);
    expect(publicEntry.MarketProfileSnapshotBuildError).toBe(MarketProfileSnapshotBuildError);
    expect(publicEntry.MARKET_PROFILE_SNAPSHOT_ROW_KEYS).toEqual(MARKET_PROFILE_SNAPSHOT_ROW_KEYS);
    expect(publicEntry.validateMarketProfile).toBe(validateMarketProfile);
  });
});
