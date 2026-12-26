import * as publicEntry from '../pay-control-plane-public';
import { CONFIG_SNAPSHOT_MAX_RECORD_DEPTH, CONFIG_SNAPSHOT_MAX_ROWS } from '../../common/config-snapshot-allowlist';
import { EMPTY_CONTROL_PLANE, type PayControlPlaneDoc } from './types';
import {
  PAY_CONTROL_PLANE_PROPOSED_DEFAULT_TICKET, PAY_CONTROL_PLANE_RECORD_ID, PAY_CONTROL_PLANE_REPLICA_MODEL, PAY_CONTROL_PLANE_SNAPSHOT_ROW_KEYS, PAY_CONTROL_PLANE_SNAPSHOT_SCOPE, PAY_CONTROL_PLANE_SNAPSHOT_STATUSES,
  PAY_CONTROL_PLANE_SNAPSHOT_TOP_KEYS, PayControlPlaneSnapshotBuildError, buildPayControlPlaneSnapshot, parsePayControlPlaneSnapshot, type PayControlPlaneSourceRow,
} from './pay-control-plane-snapshot';

// P12-24: the PAY_CONTROL_PLANE publisher-side allow-list (merged design AH_C2_P12_24 section 3.1). FIXTURE values only: no real route, merchant, account or amount.
const AS_OF = new Date('2026-06-01T00:00:00.000Z');
const d = (iso: string) => new Date(iso);
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const doc = (over: Partial<PayControlPlaneDoc> = {}): PayControlPlaneDoc => clone({ ...EMPTY_CONTROL_PLANE, ...over }) as PayControlPlaneDoc;
// A valid document that legitimately carries `reason` on two scoped entries: the allow-list must not strip or refuse control-plane keys.
const FIXTURE_DOC = doc({ restrictions: [{ scope: { country: 'EG' }, reason: 'Fixture restriction reason' }], overrides: [{ scope: { country: 'EG' }, settings: { captureMode: 'AUTO' }, reason: 'Fixture override reason' }] });
const row = (version: number, over: Partial<PayControlPlaneSourceRow> = {}): PayControlPlaneSourceRow => ({ id: `cfg_${version}`, version, status: 'ACTIVE', effectiveFrom: d('2026-01-01T00:00:00.000Z'), effectiveTo: null, ticket: null, record: doc(), ...over });
const build = (rows: readonly PayControlPlaneSourceRow[], asOf = AS_OF) => buildPayControlPlaneSnapshot({ asOf, rows });
const causeOf = (fn: () => unknown): string => { try { fn(); } catch (e) { if (e instanceof PayControlPlaneSnapshotBuildError) return e.code; throw e; } return 'NO_THROW'; };

describe('buildPayControlPlaneSnapshot: shape and allow-list', () => {
  it('emits exactly { scope, asOf, rows } with exactly the seven row keys, and pins the replica names of the design', () => {
    const s = build([row(1)]);
    expect(Object.keys(s).sort()).toEqual([...PAY_CONTROL_PLANE_SNAPSHOT_TOP_KEYS].sort());
    expect(Object.keys(s.rows[0]).sort()).toEqual([...PAY_CONTROL_PLANE_SNAPSHOT_ROW_KEYS].sort());
    expect(s.scope).toBe('GLOBAL');
    expect(PAY_CONTROL_PLANE_SNAPSHOT_SCOPE).toBe('GLOBAL');
    expect(PAY_CONTROL_PLANE_REPLICA_MODEL).toBe('PayControlPlane');
    expect(PAY_CONTROL_PLANE_RECORD_ID).toBe('GLOBAL');
    expect(s.asOf).toBe('2026-06-01T00:00:00.000Z');
    expect(s.rows[0]).toMatchObject({ id: 'cfg_1', version: 1, status: 'ACTIVE', proposedDefault: false });
  });
  it('drops every non-allow-listed field of the source row (createdBy, approvedBy, approvedAt, reason, ticket, announcement, checksum, supersedesId, history, audit, anything)', () => {
    const dirty = { ...row(2), createdBy: 'u1', approvedBy: 'u2', approvedAt: 'AT_VALUE', reason: 'WHY_VALUE', ticket: 'TICKET_VALUE', announcement: 'ANNOUNCEMENT_VALUE', checksum: 'CHECKSUM_VALUE', supersedesId: 'SUPERSEDES_VALUE', history: [{ v: 1 }], audit: [{ a: 1 }], id2: 'x', kind: 'PAY_CONTROL_PLANE', scope: 'GLOBAL', extra: { deep: 1 } } as PayControlPlaneSourceRow;
    const s = build([dirty]);
    expect(Object.keys(s.rows[0]).sort()).toEqual([...PAY_CONTROL_PLANE_SNAPSHOT_ROW_KEYS].sort());
    const text = JSON.stringify(s);
    for (const k of ['createdBy', 'approvedBy', 'approvedAt', 'ticket', 'announcement', 'checksum', 'supersedesId', 'history', 'audit', 'u1', 'u2', 'AT_VALUE', 'WHY_VALUE', 'TICKET_VALUE', 'ANNOUNCEMENT_VALUE', 'CHECKSUM_VALUE', 'SUPERSEDES_VALUE']) expect(text).not.toContain(k);
  });
  it('proposedDefault is derived from ticket === PROPOSED_DEFAULT only, and the ticket text itself never travels', () => {
    expect(PAY_CONTROL_PLANE_PROPOSED_DEFAULT_TICKET).toBe('PROPOSED_DEFAULT');
    const s = build([row(1, { ticket: PAY_CONTROL_PLANE_PROPOSED_DEFAULT_TICKET }), row(2, { ticket: 'OTHER' }), row(3, { ticket: null }), row(4, { ticket: undefined })]);
    const byV = Object.fromEntries(s.rows.map((r) => [r.version, r]));
    expect(byV[1].proposedDefault).toBe(true);
    for (const v of [2, 3, 4]) expect(byV[v].proposedDefault).toBe(false);
    const text = JSON.stringify(build([row(1, { ticket: PAY_CONTROL_PLANE_PROPOSED_DEFAULT_TICKET })]));
    expect(text).not.toContain('ticket');
    expect(text).not.toContain('PROPOSED_DEFAULT');
  });
  it('dates are ISO-8601 from Date#toISOString; null stays null', () => {
    const s = build([row(1, { effectiveFrom: d('2026-01-01T00:00:00.000Z'), effectiveTo: d('2027-01-01T00:00:00.000Z') }), row(2, { effectiveFrom: null })]);
    expect(s.rows.find((r) => r.version === 1)).toMatchObject({ effectiveFrom: '2026-01-01T00:00:00.000Z', effectiveTo: '2027-01-01T00:00:00.000Z' });
    expect(s.rows.find((r) => r.version === 2)).toMatchObject({ effectiveFrom: null, effectiveTo: null });
  });
  it('is value-blind: the whole control-plane document round-trips unchanged, including legitimate reason keys and array order; nothing is defaulted or invented', () => {
    const s = build([row(1, { record: FIXTURE_DOC }), row(2, { record: doc({ routing: { label: 'fixture-route', defaultStrategy: 'PRIORITY', rules: [] } }) })]);
    expect(s.rows.find((r) => r.version === 1)!.record).toEqual(FIXTURE_DOC);
    expect((s.rows.find((r) => r.version === 1)!.record as PayControlPlaneDoc).restrictions[0]).toEqual({ scope: { country: 'EG' }, reason: 'Fixture restriction reason' });
    expect((s.rows.find((r) => r.version === 2)!.record as PayControlPlaneDoc).routing.label).toBe('fixture-route');
    expect(build([]).rows).toEqual([]);
  });
  it('canonicalises record key order at every level but never reorders arrays', () => {
    const reverseKeys = (v: unknown): unknown => Array.isArray(v) ? v.map(reverseKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).reverse().map((k) => [k, reverseKeys((v as Record<string, unknown>)[k])])) : v;
    const two = doc({ restrictions: [{ scope: { country: 'EG' }, reason: 'First fixture restriction' }, { scope: { country: 'SA' }, reason: 'Second fixture restriction' }] });
    const a = build([row(1, { record: two })]);
    const b = build([row(1, { record: reverseKeys(two) })]);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    expect((a.rows[0].record as PayControlPlaneDoc).restrictions.map((r) => r.reason)).toEqual(['First fixture restriction', 'Second fixture restriction']);
  });
  it('does not mutate its input and is deterministic', () => {
    const input = [row(2, { effectiveFrom: d('2026-02-01T00:00:00.000Z'), record: FIXTURE_DOC }), row(1)];
    const copy = JSON.stringify(input);
    const a = build(input);
    expect(JSON.stringify(input)).toBe(copy);
    expect(build(input)).toEqual(a);
  });
  it('shares nothing with the input and is deeply frozen', () => {
    const r = doc();
    const s = build([row(1, { record: r })]);
    expect(s.rows[0].record).not.toBe(r);
    r.routing.label = 'changed-after-build';
    expect((s.rows[0].record as PayControlPlaneDoc).routing.label).toBe('none');
    expect(Object.isFrozen(s)).toBe(true); expect(Object.isFrozen(s.rows)).toBe(true); expect(Object.isFrozen(s.rows[0])).toBe(true); expect(Object.isFrozen(s.rows[0].record)).toBe(true);
  });
});

describe('buildPayControlPlaneSnapshot: which rows are published', () => {
  it('publishes APPROVED, ACTIVE, SUPERSEDED, ROLLED_BACK and nothing else (statuses come from the parser list)', () => {
    const statuses = ['APPROVED', 'ACTIVE', 'SUPERSEDED', 'ROLLED_BACK', 'WITHDRAWN', 'REJECTED', 'DRAFT', 'PENDING', 'PENDING_APPROVAL', 'approved', ''];
    const s = build(statuses.map((st, i) => row(i + 1, { status: st })));
    expect(s.rows.map((r) => r.status).sort()).toEqual([...PAY_CONTROL_PLANE_SNAPSHOT_STATUSES].sort());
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
  it(`exactly ${CONFIG_SNAPSHOT_MAX_ROWS} rows is fine; one more is a loud failure, never a truncation`, () => {
    const mk = (n: number) => Array.from({ length: n }, (_, i) => row(i + 1, { effectiveFrom: d(new Date(Date.UTC(2026, 0, 1 + i)).toISOString()) }));
    expect(build(mk(CONFIG_SNAPSHOT_MAX_ROWS)).rows).toHaveLength(CONFIG_SNAPSHOT_MAX_ROWS);
    expect(causeOf(() => build(mk(CONFIG_SNAPSHOT_MAX_ROWS + 1)))).toBe('TOO_MANY_ROWS');
  });
  it('the cap counts published rows only: filtered-out rows do not consume it', () => {
    expect(build([row(1), ...Array.from({ length: 50 }, (_, i) => row(i + 100, { status: 'WITHDRAWN' }))]).rows).toHaveLength(1);
  });
  it('the materialised default row travels like any ACTIVE row, flagged proposedDefault, with the epoch effectiveFrom', () => {
    const s = build([row(1, { status: 'ACTIVE', effectiveFrom: new Date(0), ticket: PAY_CONTROL_PLANE_PROPOSED_DEFAULT_TICKET, record: clone(EMPTY_CONTROL_PLANE) })]);
    expect(s.rows[0]).toMatchObject({ version: 1, status: 'ACTIVE', effectiveFrom: '1970-01-01T00:00:00.000Z', proposedDefault: true });
    expect(s.rows[0].record).toEqual(EMPTY_CONTROL_PLANE);
  });
});

describe('buildPayControlPlaneSnapshot: fails loud on bad input (the publisher write rolls back)', () => {
  it.each([
    ['rows not an array', () => buildPayControlPlaneSnapshot({ asOf: AS_OF, rows: null as never }), 'BAD_INPUT'],
    ['null input', () => buildPayControlPlaneSnapshot(null as never), 'BAD_INPUT'],
    ['invalid asOf', () => build([row(1)], new Date('nope')), 'BAD_AS_OF'],
    ['string asOf', () => buildPayControlPlaneSnapshot({ asOf: '2026-06-01T00:00:00.000Z' as never, rows: [row(1)] }), 'BAD_AS_OF'],
    ['asOf year 10000', () => build([row(1)], new Date(Date.UTC(10000, 0, 1))), 'BAD_AS_OF'],
    ['asOf year 0', () => build([row(1)], new Date('0000-01-01T00:00:00.000Z')), 'BAD_AS_OF'],
    ['fractional version', () => build([row(1.5)]), 'BAD_ROW'],
    ['string version', () => build([row('1' as never)]), 'BAD_ROW'],
    ['zero version', () => build([row(0)]), 'BAD_ROW'],
    ['negative version', () => build([row(-1)]), 'BAD_ROW'],
    ['string date (only Date or null)', () => build([row(1, { effectiveFrom: '2026-01-01T00:00:00.000Z' as never })]), 'BAD_ROW'],
    ['invalid Date', () => build([row(1, { effectiveTo: new Date('nope') })]), 'BAD_ROW'],
    ['undefined date', () => build([row(1, { effectiveFrom: undefined as never })]), 'BAD_ROW'],
    ['missing id', () => build([row(1, { id: undefined as never })]), 'BAD_ROW'],
    ['empty id', () => build([row(1, { id: '' })]), 'BAD_ROW'],
    ['numeric id', () => build([row(1, { id: 1 as never })]), 'BAD_ROW'],
    ['id with a space', () => build([row(1, { id: 'cfg 1' })]), 'BAD_ROW'],
    ['id over 128 characters', () => build([row(1, { id: 'x'.repeat(129) })]), 'BAD_ROW'],
    ['undefined record (would vanish in JSON)', () => build([row(1, { record: undefined })]), 'BAD_ROW'],
    ['null row', () => build([null as never]), 'BAD_ROW'],
    ['duplicate version', () => build([row(1), row(1, { id: 'cfg_other' })]), 'DUPLICATE_VERSION'],
  ])('%s -> %s', (_n, fn, cause) => { expect(causeOf(fn)).toBe(cause); });

  it.each([
    ['empty object', {}],
    ['wrong schemaVersion', { ...clone(EMPTY_CONTROL_PLANE), schemaVersion: 2 }],
    ['providers not an array', { ...clone(EMPTY_CONTROL_PLANE), providers: {} }],
    ['a restriction without its reason', { ...clone(EMPTY_CONTROL_PLANE), restrictions: [{ scope: { country: 'EG' } }] }],
  ])('a record the control-plane validator refuses is BAD_RECORD: %s', (_n, record) => {
    expect(causeOf(() => build([row(1, { record })]))).toBe('BAD_RECORD');
  });
  it('a non-published row is not validated beyond its status (it is dropped before the strict checks)', () => {
    expect(build([row(1), { ...row(2), status: 'WITHDRAWN', effectiveFrom: 'junk' as never, id: '' as never, record: undefined }]).rows).toHaveLength(1);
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
    const base = clone(EMPTY_CONTROL_PLANE) as unknown as Record<string, unknown>;
    const r = { ...base, get schemaVersion() { n++; return n === 1 ? 1 : 2; } };
    const s = build([row(1, { record: r })]);
    expect((s.rows[0].record as PayControlPlaneDoc).schemaVersion).toBe(1);
    expect(n).toBe(1);
  });
  it(`record nesting: depth ${CONFIG_SNAPSHOT_MAX_RECORD_DEPTH} is accepted by the copy (validator still decides the payload), ${CONFIG_SNAPSHOT_MAX_RECORD_DEPTH + 1} is BAD_ROW, and 200000 deep is a typed BAD_ROW, never a RangeError`, () => {
    const nest = (depth: number): unknown => { let v: unknown = { leaf: 1 }; for (let i = 1; i < depth; i++) v = { n: v }; return v; };
    expect(CONFIG_SNAPSHOT_MAX_RECORD_DEPTH).toBe(32);
    // record root depth 1 -> restrictions 2 -> [0] 3 -> scope 4 -> country 5 -> nest(d) occupies absolute depth 4 + d
    const at = (absolute: number) => doc({ restrictions: [{ scope: { country: nest(absolute - 4) as never }, reason: 'Fixture restriction reason' }] });
    expect(validateAt32(at(32))).toBe(true);
    expect(causeOf(() => build([row(1, { record: at(33) })]))).toBe('BAD_ROW');
    expect(causeOf(() => build([row(1, { record: nest(200000) })]))).toBe('BAD_ROW');
    function validateAt32(record: unknown): boolean { try { build([row(1, { record })]); return true; } catch (e) { if (e instanceof PayControlPlaneSnapshotBuildError && e.code === 'BAD_RECORD') return true; throw e; } }
  });
  it('the error code does not shadow Error.cause', () => {
    try { build([row(1), row(1)]); } catch (e) { expect((e as Error).cause).toBeUndefined(); expect((e as PayControlPlaneSnapshotBuildError).code).toBe('DUPLICATE_VERSION'); return; }
    throw new Error('expected throw');
  });
});

describe('round trip: the output always passes parsePayControlPlaneSnapshot', () => {
  it('a plain snapshot parses back to the same rows (dates as Date) and the same asOf', () => {
    const s = build([row(2, { effectiveFrom: d('2026-02-01T00:00:00.000Z'), ticket: PAY_CONTROL_PLANE_PROPOSED_DEFAULT_TICKET }), row(1)]);
    const p = parsePayControlPlaneSnapshot(JSON.parse(JSON.stringify(s)));
    expect(p.ok).toBe(true);
    if (p.ok) {
      expect(p.asOf.toISOString()).toBe('2026-06-01T00:00:00.000Z');
      expect(p.rows.map((r) => [r.id, r.version, r.status, r.effectiveFrom?.toISOString() ?? null, r.effectiveTo?.toISOString() ?? null, r.proposedDefault])).toEqual([
        ['cfg_2', 2, 'ACTIVE', '2026-02-01T00:00:00.000Z', null, true], ['cfg_1', 1, 'ACTIVE', '2026-01-01T00:00:00.000Z', null, false],
      ]);
    }
  });
  it('an empty snapshot parses (zero rows)', () => { expect(parsePayControlPlaneSnapshot(build([]))).toEqual({ ok: true, asOf: AS_OF, rows: [] }); });
  it('the parser is structural only: it does not validate the record payload (runtime validation stays with inForce)', () => {
    const wire = JSON.parse(JSON.stringify(build([row(1)])));
    wire.rows[0].record = {};
    expect(parsePayControlPlaneSnapshot(wire)).toMatchObject({ ok: true, rows: [{ id: 'cfg_1', version: 1, record: {} }] });
  });

  const good = () => JSON.parse(JSON.stringify(build([row(1)])));
  const bad = (mutate: (s: any) => void) => { const s = good(); mutate(s); return s; };
  it.each([
    ['raw null', () => null, 'BAD_SHAPE'],
    ['raw array', () => [], 'BAD_SHAPE'],
    ['raw string', () => 'GLOBAL', 'BAD_SHAPE'],
    ['extra envelope key', () => bad((s) => { s.createdBy = 'u1'; }), 'BAD_SHAPE'],
    ['missing envelope key', () => bad((s) => { delete s.scope; }), 'BAD_SHAPE'],
    ['missing rows', () => bad((s) => { delete s.rows; }), 'BAD_SHAPE'],
    ['rows not an array', () => bad((s) => { s.rows = {}; }), 'BAD_SHAPE'],
    ['asOf not ISO (no offset)', () => bad((s) => { s.asOf = '2026-06-01'; }), 'BAD_SHAPE'],
    ['asOf not a date', () => bad((s) => { s.asOf = 'June 1'; }), 'BAD_SHAPE'],
    ['asOf null', () => bad((s) => { s.asOf = null; }), 'BAD_SHAPE'],
    ['wrong scope PLATFORM', () => bad((s) => { s.scope = 'PLATFORM'; }), 'SCOPE_MISMATCH'],
    ['wrong scope lowercase', () => bad((s) => { s.scope = 'global'; }), 'SCOPE_MISMATCH'],
    ['wrong scope empty', () => bad((s) => { s.scope = ''; }), 'SCOPE_MISMATCH'],
    ['more than 20 rows', () => bad((s) => { s.rows = Array.from({ length: CONFIG_SNAPSHOT_MAX_ROWS + 1 }, (_, i) => ({ ...s.rows[0], version: i + 1, id: `cfg_${i + 1}` })); }), 'TOO_MANY_ROWS'],
    ['extra row key', () => bad((s) => { s.rows[0].createdBy = 'u1'; }), 'BAD_ROW'],
    ['extra row key from the source table', () => bad((s) => { s.rows[0].ticket = 'PROPOSED_DEFAULT'; }), 'BAD_ROW'],
    ['missing row key proposedDefault', () => bad((s) => { delete s.rows[0].proposedDefault; }), 'BAD_ROW'],
    ['missing row key record', () => bad((s) => { delete s.rows[0].record; }), 'BAD_ROW'],
    ['row not an object', () => bad((s) => { s.rows[0] = 'x'; }), 'BAD_ROW'],
    ['bad id empty', () => bad((s) => { s.rows[0].id = ''; }), 'BAD_ROW'],
    ['bad id numeric', () => bad((s) => { s.rows[0].id = 5; }), 'BAD_ROW'],
    ['bad id with a space', () => bad((s) => { s.rows[0].id = 'a b'; }), 'BAD_ROW'],
    ['bad id too long', () => bad((s) => { s.rows[0].id = 'x'.repeat(129); }), 'BAD_ROW'],
    ['fractional version', () => bad((s) => { s.rows[0].version = 1.5; }), 'BAD_ROW'],
    ['string version', () => bad((s) => { s.rows[0].version = '1'; }), 'BAD_ROW'],
    ['zero version', () => bad((s) => { s.rows[0].version = 0; }), 'BAD_ROW'],
    ['bad status WITHDRAWN', () => bad((s) => { s.rows[0].status = 'WITHDRAWN'; }), 'BAD_ROW'],
    ['bad status DRAFT', () => bad((s) => { s.rows[0].status = 'DRAFT'; }), 'BAD_ROW'],
    ['bad status lowercase', () => bad((s) => { s.rows[0].status = 'active'; }), 'BAD_ROW'],
    ['effectiveFrom not ISO', () => bad((s) => { s.rows[0].effectiveFrom = '2026-01-01'; }), 'BAD_ROW'],
    ['effectiveTo not ISO', () => bad((s) => { s.rows[0].effectiveTo = 'June 1'; }), 'BAD_ROW'],
    ['effectiveFrom impossible date', () => bad((s) => { s.rows[0].effectiveFrom = '2026-13-01T00:00:00.000Z'; }), 'BAD_ROW'],
    ['effectiveTo numeric', () => bad((s) => { s.rows[0].effectiveTo = 5; }), 'BAD_ROW'],
    ['proposedDefault string', () => bad((s) => { s.rows[0].proposedDefault = 'true'; }), 'BAD_ROW'],
    ['proposedDefault missing value', () => bad((s) => { s.rows[0].proposedDefault = null; }), 'BAD_ROW'],
  ])('parser refuses %s -> %s', (_n, raw, cause) => { expect(parsePayControlPlaneSnapshot(raw())).toEqual({ ok: false, cause }); });

  // Deterministic generated property (no extra dependency): 1500 random inputs, every one either builds a snapshot the parser accepts or throws PayControlPlaneSnapshotBuildError; never anything else.
  it('property: 1500 generated inputs build-and-parse, and the in-force row / order / proposedDefault match an independent evaluation', () => {
    let seed = 0x5eed1240;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
    const statuses = [...PAY_CONTROL_PLANE_SNAPSHOT_STATUSES, 'WITHDRAWN', 'REJECTED', 'DRAFT', 'PENDING_APPROVAL'];
    const tickets = [null, PAY_CONTROL_PLANE_PROPOSED_DEFAULT_TICKET, 'T-1'];
    const base = Date.UTC(2026, 0, 1);
    const dates = [null, ...Array.from({ length: 12 }, (_, i) => new Date(base + i * 30 * 86_400_000 + (i % 3) * 1))];
    let built = 0; let refused = 0;
    for (let n = 0; n < 1500; n++) {
      const count = Math.floor(rnd() * 45);
      const rows: PayControlPlaneSourceRow[] = Array.from({ length: count }, (_, i) => ({ id: `cfg_${n}_${i}`, version: i + 1, status: pick(statuses), effectiveFrom: pick(dates), effectiveTo: pick(dates), ticket: pick(tickets), record: doc({ routing: { label: `fixture-${n}-${i}`, defaultStrategy: 'PRIORITY', rules: [] } }), createdBy: 'x', approvedBy: 'y', reason: 'z' } as PayControlPlaneSourceRow));
      const at = new Date(base + Math.floor(rnd() * 400) * 86_400_000);
      let snap: ReturnType<typeof buildPayControlPlaneSnapshot>;
      try { snap = buildPayControlPlaneSnapshot({ asOf: at, rows }); } catch (e) { expect(e).toBeInstanceOf(PayControlPlaneSnapshotBuildError); expect((e as PayControlPlaneSnapshotBuildError).code).toBe('TOO_MANY_ROWS'); refused++; continue; }
      built++;
      const wire = JSON.parse(JSON.stringify(snap));
      const p = parsePayControlPlaneSnapshot(wire);
      expect(p.ok).toBe(true);
      if (!p.ok) continue;
      expect(p.rows.length).toBeLessThanOrEqual(CONFIG_SNAPSHOT_MAX_ROWS);
      expect(Object.keys(wire).sort()).toEqual([...PAY_CONTROL_PLANE_SNAPSHOT_TOP_KEYS].sort());
      for (const r of Object.values<Record<string, unknown>>(wire.rows)) expect(Object.keys(r).sort()).toEqual([...PAY_CONTROL_PLANE_SNAPSHOT_ROW_KEYS].sort());
      // independent evaluation straight from the source rows: published set, order, proposedDefault
      const published = rows.filter((r) => PAY_CONTROL_PLANE_SNAPSHOT_STATUSES.includes(r.status) && (!r.effectiveTo || r.effectiveTo.getTime() > at.getTime()));
      expect(p.rows.map((r) => r.version).sort((a, b) => a - b)).toEqual(published.map((r) => r.version).sort((a, b) => a - b));
      const expectedOrder = [...published].sort((a, b) => { const fa = a.effectiveFrom ? a.effectiveFrom.getTime() : -Infinity; const fb = b.effectiveFrom ? b.effectiveFrom.getTime() : -Infinity; return fa === fb ? b.version - a.version : fb - fa; });
      expect(wire.rows.map((r: { version: number }) => r.version)).toEqual(expectedOrder.map((r) => r.version));
      for (const pr of p.rows) { expect(pr.proposedDefault).toBe(rows.find((r) => r.version === pr.version)!.ticket === PAY_CONTROL_PLANE_PROPOSED_DEFAULT_TICKET); expect(pr.record).toEqual(rows.find((r) => r.version === pr.version)!.record); }
      // independent in-force evaluation: statuses, effectiveFrom <= at, effectiveTo null or after at, newest effectiveFrom, ties higher version
      const inForce = (rr: readonly { version: number; status: string; effectiveFrom: Date | null; effectiveTo: Date | null }[]) => {
        let best: (typeof rr)[number] | null = null;
        for (const r of rr) { if (!PAY_CONTROL_PLANE_SNAPSHOT_STATUSES.includes(r.status) || !r.effectiveFrom || r.effectiveFrom.getTime() > at.getTime()) continue; if (r.effectiveTo && r.effectiveTo.getTime() <= at.getTime()) continue; if (!best || r.effectiveFrom.getTime() > best.effectiveFrom!.getTime() || (r.effectiveFrom.getTime() === best.effectiveFrom!.getTime() && r.version > best.version)) best = r; }
        return best ? best.version : null;
      };
      expect(inForce(p.rows) === inForce(published)).toBe(true);
    }
    expect(built).toBeGreaterThan(1000);
    expect(refused).toBeGreaterThan(0);
  });
});

describe('public entry point', () => {
  it('pay-control-plane-public exports the builder and parser next to the validator', () => {
    expect(publicEntry.buildPayControlPlaneSnapshot).toBe(buildPayControlPlaneSnapshot);
    expect(publicEntry.parsePayControlPlaneSnapshot).toBe(parsePayControlPlaneSnapshot);
    expect(publicEntry.PayControlPlaneSnapshotBuildError).toBe(PayControlPlaneSnapshotBuildError);
    expect(publicEntry.PAY_CONTROL_PLANE_SNAPSHOT_ROW_KEYS).toEqual(PAY_CONTROL_PLANE_SNAPSHOT_ROW_KEYS);
  });
});
