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
import { PortError } from '../../service-ports/service-ports-public';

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
