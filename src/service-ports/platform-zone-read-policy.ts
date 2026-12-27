/**
 * AH-C2 P12-10 (W912): the owner-side read policy of a PLATFORM model behind `owner-read-platform.zoneRead`. Pure: no Nest, no Prisma, no I/O.
 *
 * `args` from the wire are never forwarded: the owner rebuilds fresh Prisma args from this allow-list (never a wildcard). A PLATFORM model with no
 * policy here is refused (fail closed). Nothing the caller sent is echoed (a key or value may itself be a personal string): errors carry a fixed rule message only.
 *
 * PatientProfile returns ONLY `sub`, `market` and `preferredLocale`: the fields the existing `patient-identity` port contract already names
 * (`resolveSubject`: `sub`, `market`, and `locale`, which is this `preferredLocale` column). Every other column (names, phone, email, birth date, gender,
 * national id ciphertext and hash, counters, ids, timestamps) is NOT in the subset: it needs its own class F decision and is refused here, in `select`
 * and in `where` (a `where` on a column that is not returned would be an existence oracle for it).
 */
import { PortError } from './port-contract';

export type PlatformReadOp = 'findUnique' | 'findFirst' | 'findMany' | 'count';

export interface PlatformModelReadPolicy {
  ops: readonly PlatformReadOp[];
  /** scalar keys a caller may select and the owner may return; never a relation, never a national id column */
  selectFields: readonly string[];
  /** applied when the caller omits `select` (non-empty subset of selectFields) */
  defaultSelect: readonly string[];
  /** the only top-level `where` keys; a key listed in `requiredWhere` must be present */
  whereFields: readonly string[];
  requiredWhere: readonly string[];
  /** `in` list bound and findMany `take` cap */
  maxIn: number;
  maxTake: number;
  /** AH-C2 P12-13a: present only on a model read through `sanitizeScopedPlatformZoneRead` (never through `sanitizePlatformZoneRead`) */
  scoped?: ScopedReadConfig;
}

/** Closed grammar of a scoped read: the `where` field types, and the row keys the owner checks against the caller's `ENTITY_SET` ids. */
export type ScopedFieldType = { type: 'string' | 'date' | 'stringList'; nullable?: boolean };
export interface ScopedReadConfig {
  kinds: readonly 'ENTITY_SET'[];
  /** a returned row must have one of these keys inside the scope ids, or the whole response is refused */
  scopeKeys: readonly string[];
  /** one entry per `whereFields` key */
  fieldTypes: Readonly<Record<string, ScopedFieldType>>;
}

export const PLATFORM_ZONE_READ_POLICY: Readonly<Record<string, PlatformModelReadPolicy>> = Object.freeze({
  PatientProfile: Object.freeze({
    ops: ['findUnique', 'findFirst', 'findMany', 'count'] as const,
    selectFields: ['sub', 'market', 'preferredLocale'] as const,
    defaultSelect: ['sub', 'market', 'preferredLocale'] as const,
    whereFields: ['sub'] as const,
    requiredWhere: ['sub'] as const,
    maxIn: 100,
    maxTake: 100,
  }),
  /**
   * AH-C2 P12-13a (W987). The 14 columns the 9 generic-reader sites of W954 section 4.3 consume (the 13 `GrantFact` columns plus `evidenceRef`); the 11 others
   * (`market`, `agreementRef`, `version`, `requestedBy`, `requestedSide`, `decidedBy`, `decidedAt`, `suspendedBy`, `reason`, `createdAt`, `updatedAt`) stay at the owner.
   * `version` is used only by the optimistic-lock writes, so it is neither returned nor filterable (a where on a column that is not returned is an existence oracle).
   * `findMany` only: the findUnique, findFirst and write sites are owner-run named ops. `maxIn`, `maxTake` are PROPOSAL values (ESTIMATE, not measured).
   * Not registered in `ZONE_READ_OWNER` or the allow-list: nothing is served from this entry until a later wiring PR adds it.
   */
  IdentityRelationship: Object.freeze({
    ops: ['findMany'] as const,
    selectFields: ['id', 'type', 'sourceKind', 'sourceId', 'targetKind', 'targetId', 'branchId', 'allBranches', 'permissions', 'restrictions', 'status', 'validFrom', 'validTo', 'evidenceRef'] as const,
    defaultSelect: ['id', 'type', 'sourceKind', 'sourceId', 'targetKind', 'targetId', 'branchId', 'allBranches', 'permissions', 'restrictions', 'status', 'validFrom', 'validTo', 'evidenceRef'] as const,
    whereFields: ['id', 'type', 'sourceKind', 'sourceId', 'targetKind', 'targetId', 'status', 'permissions', 'validFrom', 'validTo'] as const,
    requiredWhere: [] as const,
    maxIn: 100,
    maxTake: 200,
    scoped: Object.freeze({
      kinds: ['ENTITY_SET'] as const,
      scopeKeys: ['sourceId', 'targetId'] as const,
      fieldTypes: Object.freeze<Record<string, ScopedFieldType>>({
        id: { type: 'string' }, type: { type: 'string' }, sourceKind: { type: 'string' }, sourceId: { type: 'string' }, targetKind: { type: 'string' }, targetId: { type: 'string' },
        status: { type: 'string' }, permissions: { type: 'stringList' }, validFrom: { type: 'date' }, validTo: { type: 'date', nullable: true },
      }),
    }),
  }),
});

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
const deny = (code: string, rule: string) => new PortError(code === 'INVALID_INPUT' ? 400 : 403, code, rule);
const subValue = (v: unknown): string => { if (typeof v !== 'string' || !v.trim() || v.length > 200) throw deny('INVALID_INPUT', 'where.sub must be a non-empty string'); return v; };

export interface SanitizedPlatformRead { args: Record<string, unknown> }

/**
 * Builds the Prisma args the owner will run. Closed key sets: `where`, `select`, and for findMany `take`. Anything else (`include`, `orderBy`, `skip`,
 * `cursor`, `distinct`, `having`, nested operators, relation filters) is OP_NOT_ALLOWED. Idempotent: sanitising a sanitised call returns equal args.
 */
export function sanitizePlatformZoneRead(model: string, op: string, raw: unknown): SanitizedPlatformRead {
  const policy = has(PLATFORM_ZONE_READ_POLICY, model) ? PLATFORM_ZONE_READ_POLICY[model] : undefined;
  if (!policy) throw deny('OP_NOT_ALLOWED', 'model has no platform read policy');
  if (policy.scoped) throw deny('OP_NOT_ALLOWED', 'model is read through a scope');
  if (!(policy.ops as readonly string[]).includes(op)) throw deny('OP_NOT_ALLOWED', 'operation is not allowed on this model');
  if (raw === undefined || raw === null) throw deny('INVALID_INPUT', 'args are required');
  if (!plain(raw)) throw deny('INVALID_INPUT', 'args must be a plain object');
  const allowedTop = op === 'count' ? ['where'] : op === 'findMany' ? ['where', 'select', 'take'] : ['where', 'select'];
  for (const k of Object.keys(raw)) if (!allowedTop.includes(k)) throw deny('OP_NOT_ALLOWED', 'args key is not allowed');

  const rawWhere = raw.where;
  if (!plain(rawWhere)) throw deny('INVALID_INPUT', 'where is required');
  for (const k of Object.keys(rawWhere)) if (!policy.whereFields.includes(k)) throw deny('OP_NOT_ALLOWED', 'where key is not allowed');
  for (const k of policy.requiredWhere) if (!has(rawWhere, k)) throw deny('INVALID_INPUT', 'a required where key is missing');
  const where: Record<string, unknown> = {};
  const s = rawWhere.sub;
  if (plain(s)) {
    const keys = Object.keys(s);
    if (keys.some((k) => k !== 'equals' && k !== 'in') || keys.length !== 1) throw deny('OP_NOT_ALLOWED', 'where.sub operator is not allowed');
    if (has(s, 'equals')) where.sub = subValue(s.equals);
    else {
      const list = s.in;
      if (!Array.isArray(list) || list.length === 0 || list.length > policy.maxIn) throw deny('INVALID_INPUT', `where.sub.in must hold 1 to ${policy.maxIn} items`);
      where.sub = { in: list.map(subValue) };
    }
  } else where.sub = subValue(s);
  if (op === 'findUnique' && plain(where.sub)) throw deny('INVALID_INPUT', 'findUnique needs a single sub');
  if (op === 'count') return { args: { where } };

  let select: Record<string, true>;
  if (raw.select === undefined) select = Object.fromEntries(policy.defaultSelect.map((f) => [f, true as const]));
  else {
    if (!plain(raw.select) || Object.keys(raw.select).length === 0) throw deny('INVALID_INPUT', 'select must be a non-empty object');
    select = {};
    for (const [k, v] of Object.entries(raw.select)) {
      if (!policy.selectFields.includes(k)) throw deny('OP_NOT_ALLOWED', 'select field is not allowed');
      if (v !== true) throw deny('INVALID_INPUT', 'select values must be true');
      select[k] = true;
    }
  }
  const args: Record<string, unknown> = { where, select };
  if (op === 'findMany') {
    const t = raw.take;
    if (t === undefined) args.take = policy.maxTake;
    else if (typeof t !== 'number' || !Number.isInteger(t) || t < 1 || t > policy.maxTake) throw deny('INVALID_INPUT', `take must be an integer from 1 to ${policy.maxTake}`);
    else args.take = t;
  }
  return { args };
}

/** Defence in depth: keeps only the policy's select fields of a returned row (a reader that over-returns can never leak a column). Counts and null pass through. */
export function projectPlatformRow(model: string, value: unknown): unknown {
  const policy = has(PLATFORM_ZONE_READ_POLICY, model) ? PLATFORM_ZONE_READ_POLICY[model] : undefined;
  if (!policy) throw deny('OP_NOT_ALLOWED', 'model has no platform read policy');
  const one = (r: unknown) => {
    if (!plain(r) && !(r && typeof r === 'object' && !Array.isArray(r))) throw new PortError(503, 'ZONE_READ_UNAVAILABLE', 'unreadable result');
    const o = r as Record<string, unknown>;
    return Object.fromEntries(policy.selectFields.filter((f) => has(o, f)).map((f) => [f, o[f]]));
  };
  if (value === null || value === undefined || typeof value === 'number') return value ?? null;
  return Array.isArray(value) ? value.map(one) : one(value);
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------
// AH-C2 P12-13a (W987): scoped reads. Same rules as above (fresh args, closed key sets, fixed refusal messages that echo nothing), plus a caller scope.
// ---------------------------------------------------------------------------------------------------------------------------------------------------

import type { EntitySetScope } from '../common/ports/entity-set-scope';
export type { EntitySetScope };
export interface SanitizedScopedRead { args: Record<string, unknown>; scope: EntitySetScope; /** scope keys added to `select` for the owner check; remove them after `enforceEntitySetScope` */ stripKeys: string[] }

const SCOPE_IDS_MAX = 50;
const SCOPE_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const LOGICAL_MAX_ITEMS = 10;
const LOGICAL_MAX_DEPTH = 4;
const WHERE_MAX_LEAVES = 50;
const WHERE_MAX_NODES = 200; // every where object counts, empty logical nodes included
const VALUE_MAX = 200;
const LIST_VALUE_MAX = 128;

const scopedPolicy = (model: string): PlatformModelReadPolicy & { scoped: ScopedReadConfig } => {
  const policy = has(PLATFORM_ZONE_READ_POLICY, model) ? PLATFORM_ZONE_READ_POLICY[model] : undefined;
  if (!policy || !policy.scoped) throw deny('OP_NOT_ALLOWED', 'model has no scoped read policy');
  return policy as PlatformModelReadPolicy & { scoped: ScopedReadConfig };
};

function parseScope(policy: { scoped: ScopedReadConfig }, raw: unknown): EntitySetScope {
  if (!plain(raw)) throw deny('INVALID_INPUT', 'scope is required');
  if (typeof raw.kind !== 'string' || !(policy.scoped.kinds as readonly string[]).includes(raw.kind)) throw deny('OP_NOT_ALLOWED', 'scope kind is not allowed');
  for (const k of Object.keys(raw)) if (k !== 'kind' && k !== 'ids') throw deny('OP_NOT_ALLOWED', 'scope key is not allowed');
  const ids = raw.ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > SCOPE_IDS_MAX) throw deny('INVALID_INPUT', `scope.ids must hold 1 to ${SCOPE_IDS_MAX} items`);
  for (const id of ids) if (typeof id !== 'string' || !SCOPE_ID.test(id)) throw deny('INVALID_INPUT', 'scope.ids holds an invalid id');
  return { kind: 'ENTITY_SET', ids: [...new Set(ids as string[])] };
}

const str = (v: unknown, max: number, what: string): string => {
  if (typeof v !== 'string' || !v.trim() || v.length > max) throw deny('INVALID_INPUT', `${what} must be a non-empty string of at most ${max} characters`);
  return v;
};
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-](\d{2}):(\d{2})))?$/;
const dateValue = (v: unknown): Date => {
  if (v instanceof Date) { if (Number.isNaN(v.getTime())) throw deny('INVALID_INPUT', 'a date value must be a valid ISO date'); return v; }
  const m = typeof v === 'string' && v.length <= 40 ? ISO_DATE.exec(v) : null;
  if (m) {
    const [y, mo, d, h, mi, se, oh, om] = [m[1], m[2], m[3], m[4], m[5], m[6], m[7], m[8]].map((n) => (n === undefined ? 0 : Number(n)));
    const dim = new Date(Date.UTC(y, mo, 0)).getUTCDate(); // days in month `mo` (1 to 12)
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= dim && h < 24 && mi < 60 && se < 60 && oh < 24 && om < 60) {
      const out = new Date(v as string);
      if (!Number.isNaN(out.getTime())) return out;
    }
  }
  throw deny('INVALID_INPUT', 'a date value must be a valid ISO date');
};

const STRING_OPS = ['equals', 'in', 'notIn'];
const DATE_OPS = ['equals', 'lt', 'lte', 'gt', 'gte'];

function parseField(name: string, spec: ScopedFieldType, v: unknown, maxIn: number): unknown {
  if (v === null) { if (!spec.nullable) throw deny('INVALID_INPUT', 'null is not allowed on this field'); return null; }
  if (spec.type === 'stringList') {
    if (!plain(v) || Object.keys(v).length !== 1 || !has(v, 'has')) throw deny('OP_NOT_ALLOWED', 'where operator is not allowed');
    return { has: str(v.has, LIST_VALUE_MAX, `where.${name}.has`) };
  }
  const one = (x: unknown) => (spec.type === 'date' ? dateValue(x) : str(x, VALUE_MAX, `where.${name}`));
  if (!plain(v)) {
    if (v instanceof Date && spec.type === 'date') return dateValue(v);
    return one(v);
  }
  const keys = Object.keys(v);
  const allowed = spec.type === 'date' ? DATE_OPS : STRING_OPS;
  if (keys.length === 0 || keys.some((k) => !allowed.includes(k))) throw deny('OP_NOT_ALLOWED', 'where operator is not allowed');
  if (spec.type === 'string' && keys.length !== 1) throw deny('OP_NOT_ALLOWED', 'where operator is not allowed');
  if (spec.type === 'date' && has(v, 'equals') && keys.length !== 1) throw deny('OP_NOT_ALLOWED', 'where operator is not allowed');
  if (keys.length === 1 && keys[0] === 'equals') return one(v.equals);
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    if (k === 'in' || k === 'notIn') {
      const list = v[k];
      if (!Array.isArray(list) || list.length === 0 || list.length > maxIn) throw deny('INVALID_INPUT', `where.${name}.${k} must hold 1 to ${maxIn} items`);
      out[k] = list.map(one);
    } else out[k] = one(v[k]);
  }
  return out;
}

function parseWhere(policy: PlatformModelReadPolicy & { scoped: ScopedReadConfig }, node: unknown, depth: number, leaves: { n: number; nodes: number }): Record<string, unknown> {
  if (!plain(node)) throw deny('INVALID_INPUT', 'where must be a plain object');
  if (++leaves.nodes > WHERE_MAX_NODES) throw deny('INVALID_INPUT', `where holds more than ${WHERE_MAX_NODES} nodes`);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (k === 'OR' || k === 'AND') {
      if (depth >= LOGICAL_MAX_DEPTH) throw deny('INVALID_INPUT', `where nests more than ${LOGICAL_MAX_DEPTH} logical levels`);
      const items = k === 'AND' && plain(v) ? [v] : v;
      if (!Array.isArray(items) || items.length === 0 || items.length > LOGICAL_MAX_ITEMS) throw deny('INVALID_INPUT', `where.${k} must hold 1 to ${LOGICAL_MAX_ITEMS} objects`);
      out[k] = items.map((i) => parseWhere(policy, i, depth + 1, leaves));
    } else if (k === 'NOT') {
      if (depth >= LOGICAL_MAX_DEPTH) throw deny('INVALID_INPUT', `where nests more than ${LOGICAL_MAX_DEPTH} logical levels`);
      if (!plain(v)) throw deny('INVALID_INPUT', 'where.NOT must be one object');
      out[k] = parseWhere(policy, v, depth + 1, leaves);
    } else {
      if (!policy.whereFields.includes(k) || !has(policy.scoped.fieldTypes, k)) throw deny('OP_NOT_ALLOWED', 'where key is not allowed');
      if (++leaves.n > WHERE_MAX_LEAVES) throw deny('INVALID_INPUT', `where holds more than ${WHERE_MAX_LEAVES} conditions`);
      out[k] = parseField(k, policy.scoped.fieldTypes[k], v, policy.maxIn);
    }
  }
  return out;
}

/**
 * Builds the Prisma args for a scoped read of a model whose policy has `scoped`. `findMany` only on `IdentityRelationship`. The scope is not a filter: the owner runs
 * `enforceEntitySetScope` over the rows and refuses the whole response when one row is outside it. Idempotent over its own `args`.
 */
export function sanitizeScopedPlatformZoneRead(model: string, op: string, raw: unknown, rawScope: unknown): SanitizedScopedRead {
  const policy = scopedPolicy(model);
  if (!(policy.ops as readonly string[]).includes(op)) throw deny('OP_NOT_ALLOWED', 'operation is not allowed on this model');
  const scope = parseScope(policy, rawScope);
  if (raw === undefined || raw === null) throw deny('INVALID_INPUT', 'args are required');
  if (!plain(raw)) throw deny('INVALID_INPUT', 'args must be a plain object');
  for (const k of Object.keys(raw)) if (!['where', 'select', 'take'].includes(k)) throw deny('OP_NOT_ALLOWED', 'args key is not allowed');
  if (!has(raw, 'where')) throw deny('INVALID_INPUT', 'where is required');
  const where = parseWhere(policy, raw.where, 0, { n: 0, nodes: 0 });

  let select: Record<string, true>;
  if (raw.select === undefined) select = Object.fromEntries(policy.defaultSelect.map((f) => [f, true as const]));
  else {
    if (!plain(raw.select) || Object.keys(raw.select).length === 0) throw deny('INVALID_INPUT', 'select must be a non-empty object');
    select = {};
    for (const [k, v] of Object.entries(raw.select)) {
      if (!policy.selectFields.includes(k)) throw deny('OP_NOT_ALLOWED', 'select field is not allowed');
      if (v !== true) throw deny('INVALID_INPUT', 'select values must be true');
      select[k] = true;
    }
  }
  const stripKeys: string[] = [];
  for (const k of policy.scoped.scopeKeys) if (!has(select, k)) { select[k] = true; stripKeys.push(k); }

  const t = raw.take;
  let take = policy.maxTake;
  if (t !== undefined) {
    if (typeof t !== 'number' || !Number.isInteger(t) || t < 1 || t > policy.maxTake) throw deny('INVALID_INPUT', `take must be an integer from 1 to ${policy.maxTake}`);
    take = t;
  }
  return { args: { where, select, take }, scope, stripKeys };
}

/**
 * The owner post-check: every row must have a scope key (`sourceId` or `targetId`) inside the scope ids, else the WHOLE response is refused with 403
 * `TENANT_SCOPE_MISMATCH` (never silent row filtering, never an echo of the id). Then removes the keys `sanitizeScopedPlatformZoneRead` added to `select`.
 */
export function enforceEntitySetScope(model: string, rows: unknown, rawScope: unknown, stripKeys: readonly string[]): Record<string, unknown>[] {
  const policy = scopedPolicy(model);
  const scope = parseScope(policy, rawScope);
  if (!Array.isArray(rows)) throw new PortError(503, 'ZONE_READ_UNAVAILABLE', 'unreadable result');
  const ids = new Set(scope.ids);
  return rows.map((r) => {
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw new PortError(503, 'ZONE_READ_UNAVAILABLE', 'unreadable result');
    const o = r as Record<string, unknown>;
    const inScope = policy.scoped.scopeKeys.some((k) => typeof o[k] === 'string' && ids.has(o[k] as string));
    if (!inScope) throw deny('TENANT_SCOPE_MISMATCH', 'a row is outside the requested scope');
    return Object.fromEntries(Object.entries(o).filter(([k]) => !stripKeys.includes(k)));
  });
}

/**
 * AH-C2 P12-13b: one scoped read end to end for an owner: sanitise fresh args and scope, run the caller-supplied raw `findMany`, refuse any row outside
 * the scope (`enforceEntitySetScope`, which also drops the scope keys it added for the check), project to policy columns and narrow to the caller's select.
 */
export async function runScopedPlatformRead(
  findRows: (args: Record<string, unknown>) => Promise<unknown>,
  model: string,
  op: string,
  rawArgs: unknown,
  rawScope: unknown,
): Promise<Record<string, unknown>[]> {
  const s = sanitizeScopedPlatformZoneRead(model, op, rawArgs, rawScope);
  const rows = await findRows(s.args);
  const projected = projectPlatformRow(model, enforceEntitySetScope(model, rows, s.scope, s.stripKeys));
  const list = Array.isArray(projected) ? (projected as Record<string, unknown>[]) : [];
  const wanted = Object.keys((s.args.select ?? {}) as Record<string, true>);
  return list.map((r) => Object.fromEntries(wanted.filter((k) => has(r, k)).map((k) => [k, r[k]])));
}
