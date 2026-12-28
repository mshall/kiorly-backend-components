import { isPortRemote } from './port-config';

/** Pure contract for typed owner dashboard reads on the existing `owner-read-platform` port (`dashboardRead` op). Zero Nest and zero Prisma runtime imports. */
export const DASHBOARD_READ_PORT = 'owner-read-platform' as const;
export const DASHBOARD_READ_OP = 'dashboardRead' as const;
export const DASHBOARD_READ_ERROR = {
  BAD_INPUT: 'DASHBOARD_READ_BAD_INPUT',
  UNAVAILABLE: 'DASHBOARD_READ_UNAVAILABLE',
} as const;

/** Plain Error (not HttpException/ApiError) carrying own status/code and a fixed non-echoing message. */
export class DashboardReadInputError extends Error {
  readonly status = 400;
  readonly code: string = DASHBOARD_READ_ERROR.BAD_INPUT;
  constructor(message = 'Dashboard read query is invalid') {
    super(message);
    this.name = 'DashboardReadInputError';
  }
}

/** Plain Error (not HttpException/ApiError) carrying own status/code and a fixed non-echoing message. */
export class DashboardReadUnavailableError extends Error {
  readonly status = 503;
  readonly code: string = DASHBOARD_READ_ERROR.UNAVAILABLE;
  constructor(message = 'Dashboard read source is unavailable') {
    super(message);
    this.name = 'DashboardReadUnavailableError';
  }
}

export type DashboardQuery =
  | { kind: 'communicationFailedCount'; productStartsWith: string; productNotStartsWith?: never; states: string[]; createdAtAfter: Date }
  | { kind: 'communicationFailedCount'; productNotStartsWith: string; productStartsWith?: never; states: string[]; createdAtAfter: Date }
  | { kind: 'inboundCountByOrg'; orgIds: string[]; states: string[]; since?: Date }
  | { kind: 'inboundFirstAtByOrg'; orgIds: string[]; state?: string }
  | { kind: 'inboundLatestUpdatedAt' }
  | { kind: 'inboundFailedCount'; states: string[] };

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isValidDate = (v: unknown): v is Date => v instanceof Date && !Number.isNaN(v.getTime());
const isNonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const isStrIn = (v: unknown, min: number, max: number): v is string => typeof v === 'string' && v.length >= min && v.length <= max;
const isStates = (v: unknown): v is string[] => Array.isArray(v) && v.length >= 1 && v.length <= 10 && v.every((s) => isStrIn(s, 1, 40));
const isOrgIds = (v: unknown): v is string[] => Array.isArray(v) && v.length >= 1 && v.length <= 500 && v.every((s) => isStrIn(s, 1, 128));

function keysExact(o: Record<string, unknown>, allowed: readonly string[], required: readonly string[]): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw new DashboardReadInputError();
  for (const k of required) if (!(k in o) || o[k] === undefined) throw new DashboardReadInputError();
}

/** Validates a closed dashboard query and returns a defensive normalized copy (fresh arrays and Dates, no caller keys). */
export function assertDashboardQuery(q: unknown): DashboardQuery {
  if (!isObj(q) || typeof q.kind !== 'string') throw new DashboardReadInputError();
  switch (q.kind) {
    case 'communicationFailedCount': {
      keysExact(q, ['kind', 'productStartsWith', 'productNotStartsWith', 'states', 'createdAtAfter'], ['kind', 'states', 'createdAtAfter']);
      const hasStarts = 'productStartsWith' in q;
      const hasNotStarts = 'productNotStartsWith' in q;
      if (hasStarts === hasNotStarts) throw new DashboardReadInputError();
      if (!isStates(q.states) || !isValidDate(q.createdAtAfter)) throw new DashboardReadInputError();
      const states = [...q.states];
      const createdAtAfter = new Date(q.createdAtAfter.getTime());
      if (hasStarts) {
        if (!isStrIn(q.productStartsWith, 1, 100)) throw new DashboardReadInputError();
        return { kind: 'communicationFailedCount', productStartsWith: q.productStartsWith, states, createdAtAfter };
      }
      if (!isStrIn(q.productNotStartsWith, 1, 100)) throw new DashboardReadInputError();
      return { kind: 'communicationFailedCount', productNotStartsWith: q.productNotStartsWith, states, createdAtAfter };
    }
    case 'inboundCountByOrg': {
      keysExact(q, ['kind', 'orgIds', 'states', 'since'], ['kind', 'orgIds', 'states']);
      if (!isOrgIds(q.orgIds) || !isStates(q.states)) throw new DashboardReadInputError();
      if (q.since !== undefined && !isValidDate(q.since)) throw new DashboardReadInputError();
      return {
        kind: 'inboundCountByOrg',
        orgIds: [...q.orgIds],
        states: [...q.states],
        ...(q.since !== undefined ? { since: new Date(q.since.getTime()) } : {}),
      };
    }
    case 'inboundFirstAtByOrg': {
      keysExact(q, ['kind', 'orgIds', 'state'], ['kind', 'orgIds']);
      if (!isOrgIds(q.orgIds)) throw new DashboardReadInputError();
      if (q.state !== undefined && !isStrIn(q.state, 1, 40)) throw new DashboardReadInputError();
      return { kind: 'inboundFirstAtByOrg', orgIds: [...q.orgIds], ...(q.state !== undefined ? { state: q.state } : {}) };
    }
    case 'inboundLatestUpdatedAt': {
      keysExact(q, ['kind'], ['kind']);
      return { kind: 'inboundLatestUpdatedAt' };
    }
    case 'inboundFailedCount': {
      keysExact(q, ['kind', 'states'], ['kind', 'states']);
      if (!isStates(q.states)) throw new DashboardReadInputError();
      return { kind: 'inboundFailedCount', states: [...q.states] };
    }
    default:
      throw new DashboardReadInputError();
  }
}

/** Builds fresh Prisma args strictly from validated fields; caller where/select/include never pass through. Scalar state for 1 state, `{ in }` for >=2. */
export function buildDashboardPrismaArgs(q: DashboardQuery): Record<string, unknown> {
  switch (q.kind) {
    case 'communicationFailedCount': {
      const productFilter = q.productStartsWith !== undefined
        ? { product: { startsWith: q.productStartsWith } }
        : { NOT: { product: { startsWith: q.productNotStartsWith } } };
      return { where: { ...productFilter, state: { in: [...q.states] }, createdAt: { gt: new Date(q.createdAtAfter.getTime()) } } };
    }
    case 'inboundCountByOrg':
      return {
        by: ['orgId'],
        where: {
          orgId: { in: [...q.orgIds] },
          state: q.states.length === 1 ? q.states[0] : { in: [...q.states] },
          ...(q.since !== undefined ? { createdAt: { gte: new Date(q.since.getTime()) } } : {}),
        },
        _count: { _all: true },
      };
    case 'inboundFirstAtByOrg':
      return { by: ['orgId'], where: { orgId: { in: [...q.orgIds] }, ...(q.state !== undefined ? { state: q.state } : {}) }, _min: { createdAt: true } };
    case 'inboundLatestUpdatedAt':
      return { orderBy: { updatedAt: 'desc' }, select: { updatedAt: true } };
    case 'inboundFailedCount':
      return { where: { state: q.states.length === 1 ? q.states[0] : { in: [...q.states] } } };
  }
}

/** Prisma-shaped whitelist projection + strict type check on the answer. Malformed answers throw DashboardReadUnavailableError (503). */
export function assertDashboardResult(kind: string, value: unknown): unknown {
  switch (kind) {
    case 'communicationFailedCount':
    case 'inboundFailedCount':
      if (!isNonNegInt(value)) throw new DashboardReadUnavailableError();
      return value;
    case 'inboundCountByOrg':
      if (!Array.isArray(value)) throw new DashboardReadUnavailableError();
      return value.map((r) => {
        if (!isObj(r) || typeof r.orgId !== 'string' || !isObj(r._count) || !isNonNegInt(r._count._all)) throw new DashboardReadUnavailableError();
        return { orgId: r.orgId, _count: { _all: r._count._all } };
      });
    case 'inboundFirstAtByOrg':
      if (!Array.isArray(value)) throw new DashboardReadUnavailableError();
      return value.map((r) => {
        if (!isObj(r) || typeof r.orgId !== 'string' || !isObj(r._min) || !('createdAt' in r._min)) throw new DashboardReadUnavailableError();
        const at = r._min.createdAt;
        if (at !== null && !isValidDate(at)) throw new DashboardReadUnavailableError();
        return { orgId: r.orgId, _min: { createdAt: at === null ? null : new Date(at.getTime()) } };
      });
    case 'inboundLatestUpdatedAt':
      if (value === null) return null;
      if (!isObj(value) || !isValidDate(value.updatedAt)) throw new DashboardReadUnavailableError();
      return { updatedAt: new Date(value.updatedAt.getTime()) };
    default:
      throw new DashboardReadUnavailableError();
  }
}

interface DashboardDelegates {
  communication?: { count?(args: Record<string, unknown>): Promise<unknown> };
  inboundEventInbox?: {
    count?(args: Record<string, unknown>): Promise<unknown>;
    groupBy?(args: Record<string, unknown>): Promise<unknown>;
    findFirst?(args: Record<string, unknown>): Promise<unknown>;
  };
}

/** assertDashboardQuery -> buildDashboardPrismaArgs -> one matching delegate op -> assertDashboardResult. Shared by local client and owner handler. */
export async function runDashboardQueryOnPrisma(db: unknown, raw: unknown): Promise<unknown> {
  const q = assertDashboardQuery(raw); // input error stays 400, outside the DB-failure catch
  const args = buildDashboardPrismaArgs(q);
  try {
    const p = db as DashboardDelegates;
    let answer: unknown;
    if (q.kind === 'communicationFailedCount') answer = await p.communication?.count?.(args);
    else if (q.kind === 'inboundCountByOrg' || q.kind === 'inboundFirstAtByOrg') answer = await p.inboundEventInbox?.groupBy?.(args);
    else if (q.kind === 'inboundLatestUpdatedAt') answer = await p.inboundEventInbox?.findFirst?.(args);
    else answer = await p.inboundEventInbox?.count?.(args);
    return assertDashboardResult(q.kind, answer);
  } catch (e) {
    if (e instanceof DashboardReadInputError || e instanceof DashboardReadUnavailableError) throw e;
    throw new DashboardReadUnavailableError();
  }
}

/** Strict remote-mode reader: explicit 'true'/'false' win; empty/unset delegates to isPortRemote; any other non-empty value fails closed 503. */
export function dashboardReadRemoteMode(env: Record<string, string | undefined> = process.env): boolean {
  const explicit = (env.SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE ?? '').trim().toLowerCase();
  if (explicit === 'true') return true;
  if (explicit === 'false') return false;
  if (explicit !== '') throw new DashboardReadUnavailableError();
  return isPortRemote(DASHBOARD_READ_PORT, env);
}
