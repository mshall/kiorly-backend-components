import { describe, expect, it } from '@jest/globals';
import {
  PLATFORM_ZONE_READ_POLICY,
  enforceEntitySetScope,
  projectPlatformRow,
  sanitizePlatformZoneRead,
  sanitizeScopedPlatformZoneRead,
} from './platform-zone-read-policy';

/**
 * AH-C2 P12-13a (W987): the owner read policy of `IdentityRelationship` (14 columns) and the scoped read sanitiser (`ENTITY_SET` post-check).
 * FIXTURE_TESTED: synthetic ids only (o-synth-N, a-synth-N), no database, no network, no real data. Additive: PatientProfile behaviour is pinned by
 * `patient-identity-read-ops.unit.spec.ts` and must stay as it is.
 */
const M = 'IdentityRelationship';
const POLICY = PLATFORM_ZONE_READ_POLICY[M];
const FOURTEEN = ['id', 'type', 'sourceKind', 'sourceId', 'targetKind', 'targetId', 'branchId', 'allBranches', 'permissions', 'restrictions', 'status', 'validFrom', 'validTo', 'evidenceRef'];
// W954 section 4.3: never read through the generic reader, so never on the wire.
const ELEVEN_OFF_THE_WIRE = ['market', 'agreementRef', 'version', 'requestedBy', 'requestedSide', 'decidedBy', 'decidedAt', 'suspendedBy', 'reason', 'createdAt', 'updatedAt'];
const SCOPE = { kind: 'ENTITY_SET', ids: ['o-synth-1'] };
const refused = (fn: () => unknown, status: number, code: string) => { try { fn(); } catch (e) { expect(e).toMatchObject({ status, code }); return; } throw new Error('expected a refusal'); };
const ok = (raw: unknown, scope: unknown = SCOPE, op = 'findMany') => sanitizeScopedPlatformZoneRead(M, op, raw, scope);

describe('IdentityRelationship policy: the 14-column subset', () => {
  it('selectFields and defaultSelect are exactly the 14 columns; the 11 others are absent', () => {
    expect([...POLICY.selectFields].sort()).toEqual([...FOURTEEN].sort());
    expect([...POLICY.defaultSelect].sort()).toEqual([...FOURTEEN].sort());
    for (const f of ELEVEN_OFF_THE_WIRE) { expect(POLICY.selectFields).not.toContain(f); expect(POLICY.whereFields).not.toContain(f); }
  });
  it('whereFields are a subset of selectFields (a where on a column that is not returned is an existence oracle); no wildcard; findMany only', () => {
    for (const f of POLICY.whereFields) { expect(POLICY.selectFields).toContain(f); expect(f).not.toContain('*'); }
    expect(POLICY.ops).toEqual(['findMany']);
    expect(POLICY.scoped?.kinds).toEqual(['ENTITY_SET']);
    expect([...(POLICY.scoped?.scopeKeys ?? [])].sort()).toEqual(['sourceId', 'targetId']);
  });
  it('every where field has a type, and nothing else does (the grammar and the allow-list cannot drift)', () => {
    expect(Object.keys(POLICY.scoped!.fieldTypes).sort()).toEqual([...POLICY.whereFields].sort());
    expect(Object.keys(POLICY.scoped!.fieldTypes).filter((k) => POLICY.scoped!.fieldTypes[k].nullable)).toEqual(['validTo']);
  });
  it('the unscoped sanitiser refuses a scoped model, and the scoped sanitiser refuses an unscoped model (fail closed both ways)', () => {
    refused(() => sanitizePlatformZoneRead(M, 'findMany', { where: { sub: 'x' } }), 403, 'OP_NOT_ALLOWED');
    refused(() => sanitizeScopedPlatformZoneRead('PatientProfile', 'findMany', { where: { sub: 'x' } }, SCOPE), 403, 'OP_NOT_ALLOWED');
    refused(() => sanitizeScopedPlatformZoneRead('NoSuchModel', 'findMany', { where: {} }, SCOPE), 403, 'OP_NOT_ALLOWED');
  });
  it('projectPlatformRow drops the 11 columns even when a reader over-returns', () => {
    const full = Object.fromEntries([...FOURTEEN, ...ELEVEN_OFF_THE_WIRE].map((k) => [k, 'v']));
    const out = projectPlatformRow(M, [full]) as Record<string, unknown>[];
    expect(Object.keys(out[0]).sort()).toEqual([...FOURTEEN].sort());
  });
});

describe('review W990 (08f216fb): guard, node count, strict dates', () => {
  it('T1: the unscoped sanitiser refuses a scoped model even for a VALID where (kills the deleted-guard mutant)', () => {
    for (const op of ['findMany', 'findFirst', 'findUnique', 'count']) {
      refused(() => sanitizePlatformZoneRead(M, op, { where: { id: 'r1' } }), 403, 'OP_NOT_ALLOWED');
      refused(() => sanitizePlatformZoneRead(M, op, { where: { sourceId: 'o-synth-1' }, select: { id: true } }), 403, 'OP_NOT_ALLOWED');
    }
  });
  it('N1: empty logical nodes count: 4 levels of OR x 10 of {} is refused, a small empty tree is accepted', () => {
    const lvl = (inner: unknown) => ({ OR: Array.from({ length: 10 }, () => inner) });
    refused(() => ok({ where: lvl(lvl(lvl(lvl({})))) }), 400, 'INVALID_INPUT');
    expect(ok({ where: { OR: [{}, {}] } }).args.where).toEqual({ OR: [{}, {}] });
  });
  it('N2: dates are strict ISO 8601; rolled-over, partial and free-form strings are refused', () => {
    for (const d of ['12', 'Dec 1', '2026-02-31', '2026-13-01', '2026-12-27 10:00', '2026-12-27T25:00:00Z', '2026-12-27T10:61:00Z', '2026-12-27T10:00:00', '1e3', ' 2026-12-27']) refused(() => ok({ where: { validFrom: { gt: d } } }), 400, 'INVALID_INPUT');
    for (const d of ['2026-12-27', '2026-12-27T10:00Z', '2026-12-27T10:00:00Z', '2026-12-27T10:00:00.123+04:00', '2028-02-29']) expect(ok({ where: { validFrom: { gt: d } } }).args.where).toEqual({ validFrom: { gt: new Date(d) } });
    expect(ok({ where: { validFrom: new Date('2026-12-27T10:00:00Z') } }).args.where).toEqual({ validFrom: new Date('2026-12-27T10:00:00Z') });
    refused(() => ok({ where: { validFrom: new Date('x') } }), 400, 'INVALID_INPUT');
  });
});

describe('scope validation', () => {
  it('accepts ENTITY_SET with 1 to 50 ids that match the id pattern, deduplicated', () => {
    expect(ok({ where: { sourceId: 'o-synth-1' } }, { kind: 'ENTITY_SET', ids: ['o-synth-1', 'o-synth-1', 'a-synth:2'] }).scope).toEqual({ kind: 'ENTITY_SET', ids: ['o-synth-1', 'a-synth:2'] });
    expect(ok({ where: {} }, { kind: 'ENTITY_SET', ids: Array.from({ length: 50 }, (_, i) => `o-${i}`) }).scope.ids).toHaveLength(50);
  });
  it('refuses a missing scope, another kind, a non-object, empty, more than 50, a bad id, a non-string id (400 or 403)', () => {
    refused(() => sanitizeScopedPlatformZoneRead(M, 'findMany', { where: {} }, undefined), 400, 'INVALID_INPUT');
    refused(() => ok({ where: {} }, null), 400, 'INVALID_INPUT');
    refused(() => ok({ where: {} }, 'ENTITY_SET'), 400, 'INVALID_INPUT');
    for (const kind of ['SUBJECT', 'TENANT_MARKET', '*', '']) refused(() => ok({ where: {} }, { kind, ids: ['o-1'] }), 403, 'OP_NOT_ALLOWED');
    refused(() => ok({ where: {} }, { kind: 'ENTITY_SET', ids: [] }), 400, 'INVALID_INPUT');
    refused(() => ok({ where: {} }, { kind: 'ENTITY_SET' }), 400, 'INVALID_INPUT');
    refused(() => ok({ where: {} }, { kind: 'ENTITY_SET', ids: Array.from({ length: 51 }, (_, i) => `o-${i}`) }), 400, 'INVALID_INPUT');
    refused(() => ok({ where: {} }, { kind: 'ENTITY_SET', ids: ['has space'] }), 400, 'INVALID_INPUT');
    refused(() => ok({ where: {} }, { kind: 'ENTITY_SET', ids: ['x'.repeat(129)] }), 400, 'INVALID_INPUT');
    refused(() => ok({ where: {} }, { kind: 'ENTITY_SET', ids: [1] }), 400, 'INVALID_INPUT');
    refused(() => ok({ where: {} }, { kind: 'ENTITY_SET', ids: ['o-1'], extra: true }), 403, 'OP_NOT_ALLOWED');
  });
  it('the refusal never echoes a caller value', () => {
    try { ok({ where: {} }, { kind: 'ENTITY_SET', ids: ['bad id with secret-xyz'] }); } catch (e) { expect(JSON.stringify(e) + String((e as Error).message)).not.toContain('secret-xyz'); return; }
    throw new Error('expected a refusal');
  });
});

describe('sanitizeScopedPlatformZoneRead', () => {
  it('builds fresh args: default 14-column select plus take cap, scope keys already selected so nothing is stripped', () => {
    const r = ok({ where: { sourceKind: 'ORGANIZATION', sourceId: 'o-synth-1' } });
    expect(r.args).toEqual({ where: { sourceKind: 'ORGANIZATION', sourceId: 'o-synth-1' }, select: Object.fromEntries(FOURTEEN.map((f) => [f, true])), take: POLICY.maxTake });
    expect(r.stripKeys).toEqual([]);
  });
  it('adds the two scope keys to a narrower select and reports them to strip back out', () => {
    const r = ok({ where: { targetId: 'o-synth-1' }, select: { type: true, status: true } });
    expect(r.args.select).toEqual({ type: true, status: true, sourceId: true, targetId: true });
    expect([...r.stripKeys].sort()).toEqual(['sourceId', 'targetId']);
    const r2 = ok({ where: { targetId: 'o-synth-1' }, select: { type: true, sourceId: true } });
    expect(r2.stripKeys).toEqual(['targetId']);
  });
  it('is idempotent over the args it builds', () => {
    const once = ok({ where: { type: { in: ['OPERATES', 'DELEGATED_ACCESS'] }, validTo: null }, select: { type: true }, take: 7 });
    expect(ok(once.args).args).toEqual(once.args);
  });
  it('supports the measured operators: equals, in, notIn, date ranges and null on validTo, has on permissions', () => {
    const at = '2026-12-27T10:00:00.000Z';
    const r = ok({ where: {
      type: { in: ['OPERATES'] }, status: { notIn: ['REVOKED'] }, sourceId: { equals: 'o-synth-1' },
      validFrom: { lte: at }, validTo: { gt: at }, permissions: { has: 'read' },
    } });
    expect(r.args.where).toEqual({
      type: { in: ['OPERATES'] }, status: { notIn: ['REVOKED'] }, sourceId: 'o-synth-1',
      validFrom: { lte: new Date(at) }, validTo: { gt: new Date(at) }, permissions: { has: 'read' },
    });
    expect(ok({ where: { validTo: null } }).args.where).toEqual({ validTo: null });
  });
  it('supports OR, AND and NOT within the measured bounds (OR of 2 on validTo as in persona.grants)', () => {
    const at = '2026-12-27T10:00:00.000Z';
    const w = ok({ where: { sourceKind: 'ACCOUNT', OR: [{ validTo: null }, { validTo: { gt: at } }], AND: [{ status: 'ACTIVE' }], NOT: { type: 'OPERATES' } } }).args.where as Record<string, unknown>;
    expect(w.OR).toEqual([{ validTo: null }, { validTo: { gt: new Date(at) } }]);
    expect(w.AND).toEqual([{ status: 'ACTIVE' }]);
    expect(w.NOT).toEqual({ type: 'OPERATES' });
    expect(ok({ where: { AND: { status: 'ACTIVE' } } }).args.where).toEqual({ AND: [{ status: 'ACTIVE' }] });
  });
  it('bounds the logical tree: OR and AND 1 to 10 items, NOT one object, depth at most 4, at most 50 leaves', () => {
    const leaf = { status: 'ACTIVE' };
    refused(() => ok({ where: { OR: [] } }), 400, 'INVALID_INPUT');
    refused(() => ok({ where: { OR: Array.from({ length: 11 }, () => leaf) } }), 400, 'INVALID_INPUT');
    expect(ok({ where: { OR: Array.from({ length: 10 }, () => leaf) } }).args.where).toBeDefined();
    refused(() => ok({ where: { NOT: [leaf] } }), 400, 'INVALID_INPUT');
    let deep: Record<string, unknown> = leaf; for (let i = 0; i < 4; i++) deep = { NOT: deep };
    expect(ok({ where: deep }).args.where).toBeDefined();
    deep = { NOT: deep };
    refused(() => ok({ where: deep }), 400, 'INVALID_INPUT');
    refused(() => ok({ where: { AND: Array.from({ length: 6 }, () => ({ OR: Array.from({ length: 10 }, () => leaf) })) } }), 400, 'INVALID_INPUT');
  });
  it('refuses every column outside the 14 in where and select, and the 11 by name', () => {
    for (const f of [...ELEVEN_OFF_THE_WIRE, 'permissionsX', '__proto__', 'constructor']) {
      refused(() => ok({ where: { [f]: 'x' } }), 403, 'OP_NOT_ALLOWED');
      refused(() => ok({ where: {}, select: { [f]: true } }), 403, 'OP_NOT_ALLOWED');
      refused(() => ok({ where: { OR: [{ [f]: 'x' }] } }), 403, 'OP_NOT_ALLOWED');
      refused(() => ok({ where: { NOT: { [f]: 'x' } } }), 403, 'OP_NOT_ALLOWED');
    }
  });
  it('refuses operators outside the field type, relation filters, raw and wildcard shapes', () => {
    for (const bad of [
      { type: { contains: 'OP' } }, { type: { startsWith: 'O' } }, { type: { gt: 'a' } }, { type: { equals: 'a', in: ['b'] } }, { type: {} },
      { sourceId: { not: 'x' } }, { validTo: { in: ['2026-12-27T10:00:00.000Z'] } }, { permissions: { hasSome: ['a'] } }, { permissions: 'read' },
      { restrictions: { path: ['familyScope'], equals: 'PAY' } }, { evidenceRef: 'x' }, { branchId: 'b' }, { allBranches: true },
      { type: { is: { id: 'x' } } }, { type: { mode: 'insensitive', equals: 'x' } },
    ]) refused(() => ok({ where: bad }), 403, 'OP_NOT_ALLOWED');
  });
  it('refuses bad values (400): non-strings, blank, too long, bad dates, null on a non-nullable field, empty or oversize in lists', () => {
    for (const bad of [
      { type: 1 }, { type: '' }, { type: '   ' }, { sourceId: 'x'.repeat(201) }, { type: { in: [] } }, { type: { in: Array.from({ length: 101 }, (_, i) => `t${i}`) } },
      { type: { in: [1] } }, { validFrom: 'not-a-date' }, { validFrom: { gt: 5 } }, { validFrom: null }, { status: null }, { permissions: { has: '' } }, { permissions: { has: 'x'.repeat(129) } },
    ]) refused(() => ok({ where: bad }), 400, 'INVALID_INPUT');
  });
  it('refuses include, orderBy, skip, cursor, distinct and any other top-level key; select must be a non-empty object of true', () => {
    for (const k of ['include', 'orderBy', 'skip', 'cursor', 'distinct', 'having', '_count', 'by', 'relationLoadStrategy']) refused(() => ok({ where: {}, [k]: {} }), 403, 'OP_NOT_ALLOWED');
    refused(() => ok({ where: {}, select: {} }), 400, 'INVALID_INPUT');
    refused(() => ok({ where: {}, select: { type: false } }), 400, 'INVALID_INPUT');
    refused(() => ok({ where: {}, select: [] }), 400, 'INVALID_INPUT');
    refused(() => ok(undefined), 400, 'INVALID_INPUT');
    refused(() => ok([]), 400, 'INVALID_INPUT');
    refused(() => ok({}), 400, 'INVALID_INPUT'); // where is required (may be empty only as an explicit object)
  });
  it('allows findMany only; take is an integer from 1 to the cap', () => {
    for (const op of ['findUnique', 'findFirst', 'count', 'aggregate', 'groupBy', 'create', 'update', 'updateMany', 'delete', '*', '']) refused(() => ok({ where: {} }, SCOPE, op), 403, 'OP_NOT_ALLOWED');
    expect(ok({ where: {}, take: 1 }).args.take).toBe(1);
    expect(ok({ where: {}, take: POLICY.maxTake }).args.take).toBe(POLICY.maxTake);
    for (const t of [0, -1, 1.5, POLICY.maxTake + 1, '5', null]) refused(() => ok({ where: {}, take: t }), 400, 'INVALID_INPUT');
  });
});

describe('enforceEntitySetScope: the owner post-check', () => {
  const row = (sourceId: string, targetId: string, extra: object = {}) => ({ id: 'r1', type: 'OPERATES', sourceId, targetId, ...extra });
  const scope = { kind: 'ENTITY_SET' as const, ids: ['o-synth-1'] };
  it('passes rows whose sourceId or targetId is in the scope and strips the keys added for the check', () => {
    const rows = [row('o-synth-1', 'x-1'), row('x-2', 'o-synth-1')];
    expect(enforceEntitySetScope(M, rows, scope, ['sourceId', 'targetId'])).toEqual([{ id: 'r1', type: 'OPERATES' }, { id: 'r1', type: 'OPERATES' }]);
    expect(enforceEntitySetScope(M, rows, scope, ['targetId'])).toEqual([{ id: 'r1', type: 'OPERATES', sourceId: 'o-synth-1' }, { id: 'r1', type: 'OPERATES', sourceId: 'x-2' }]);
    expect(enforceEntitySetScope(M, rows, scope, [])).toEqual(rows);
  });
  it('one row outside the scope refuses the WHOLE response with 403 TENANT_SCOPE_MISMATCH (never silent filtering) and echoes nothing', () => {
    const rows = [row('o-synth-1', 'x-1'), row('other-org-secret', 'other-2')];
    refused(() => enforceEntitySetScope(M, rows, scope, []), 403, 'TENANT_SCOPE_MISMATCH');
    try { enforceEntitySetScope(M, rows, scope, []); } catch (e) { expect(JSON.stringify(e) + String((e as Error).message)).not.toContain('other-org-secret'); }
  });
  it('a row without the scope keys cannot prove membership and is refused', () => {
    refused(() => enforceEntitySetScope(M, [{ id: 'r1' }], scope, []), 403, 'TENANT_SCOPE_MISMATCH');
    refused(() => enforceEntitySetScope(M, [row(null as unknown as string, 5 as unknown as string)], scope, []), 403, 'TENANT_SCOPE_MISMATCH');
  });
  it('an empty result passes; a non-array or a non-object row is a typed 503, never an empty read', () => {
    expect(enforceEntitySetScope(M, [], scope, [])).toEqual([]);
    refused(() => enforceEntitySetScope(M, null as never, scope, []), 503, 'ZONE_READ_UNAVAILABLE');
    refused(() => enforceEntitySetScope(M, [1] as never, scope, []), 503, 'ZONE_READ_UNAVAILABLE');
  });
  it('refuses an unscoped model or a scope of another kind (fail closed)', () => {
    refused(() => enforceEntitySetScope('PatientProfile', [], scope, []), 403, 'OP_NOT_ALLOWED');
    refused(() => enforceEntitySetScope(M, [], { kind: 'SUBJECT', ids: ['x'] } as never, []), 403, 'OP_NOT_ALLOWED');
  });
});
