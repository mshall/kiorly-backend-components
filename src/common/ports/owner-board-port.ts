import { isPortRemote } from './port-config';

/**
 * Q-139 group 9 (ops queue-board; coordinator ruling `20260101T0926Z`): ONE dedicated owner op `opsQueueBoard` on the existing
 * `owner-read-platform` port. `dashboardRead` is NOT widened: that contract is a closed read-only typed-query whitelist, while
 * `OpsQueueBoardService.board()` depends on caller identity and writes the single `internal.queue_board_viewed` audit row on the owner.
 *
 * Pure contract only (zero Nest and zero Prisma runtime imports):
 * - INPUT is closed: `{ caller: { sub, roles, assignments? }, filters: { workspace?, owner?, sla?, market? } }`. Unknown or extra keys
 *   anywhere in caller/filters/assignments are refused with a fixed non-echoing 400. The owner re-checks the controller role allow-list,
 *   runs `parseFilters` itself and uses its own clock; this contract only shapes and bounds the wire input.
 * - OUTPUT is validated by a strict projection: numbers, ISO timestamps, known queue ids, workspace/state/SLA enums and the queue's own fixed route
 *   only; no names, identifiers or free text. Anything else is a malformed answer (503 on the caller, fail closed, no local fallback).
 *   Q-1139 N7: `to` MUST equal `OWNER_BOARD_ROUTES[id]`, not just any path-shaped string.
 * - Default OFF: `ownerBoardRemoteMode` reads the existing `SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE` switch (else the port's own
 *   remote flag). OFF keeps today's local behaviour byte for byte; an invalid value fails closed (503) before any call.
 */
export const OWNER_BOARD_PORT = 'owner-read-platform' as const;
export const OWNER_BOARD_OP = 'opsQueueBoard' as const;
export const OWNER_BOARD_ERROR = {
  BAD_INPUT: 'OWNER_BOARD_BAD_INPUT',
  FORBIDDEN_ROLE: 'OWNER_BOARD_FORBIDDEN_ROLE',
  UNAVAILABLE: 'OWNER_BOARD_UNAVAILABLE',
} as const;

/** Roles named by the queue-board controller besides SUPER_ADMIN_ROLES (owner re-checks them itself). */
export const OWNER_BOARD_BASE_ROLES: readonly string[] = Object.freeze(['ops_admin', 'finance', 'support']);

/** Mirror of `QUEUE_IDS` in ops/ops-queue-board.ts (parity asserted by the unit test; keeps this contract free of ops imports). */
export const OWNER_BOARD_QUEUE_IDS: readonly string[] = Object.freeze(['partners', 'leads', 'flags', 'outbox', 'safety', 'labHolds', 'support', 'resolution', 'identity']);
/** The route each queue id opens (mirror of `QUEUE_DEFS` routes; parity asserted by the unit test). The projection pins `to` to this map (Q-1139 N7). */
export const OWNER_BOARD_ROUTES: Readonly<Record<string, string>> = Object.freeze({
  partners: '/partner-onboarding', leads: '/leads', flags: '/flags', outbox: '/outbox', safety: '/safety',
  labHolds: '/lab-result-holds', support: '/control-center/support', resolution: '/resolution', identity: '/identity-governance',
});
export const OWNER_BOARD_FILTER_KEYS = Object.freeze(['workspace', 'owner', 'sla', 'market'] as const);
const WORKSPACES = ['global', 'marketplace', 'business'] as const;
const OWNER_FILTERS = ['mine', 'unassigned'] as const;
const SLA_FILTERS = ['breached', 'at_risk'] as const;
const SLA_STATES = ['BREACHED', 'AT_RISK', 'ON_TRACK', 'NO_SLA'] as const;
const ITEM_STATES = ['ok', 'unavailable', 'disabled'] as const;
const MARKET_FILTERS = ['applied', 'not_supported'] as const;
const CALLER_KEYS = ['sub', 'roles', 'assignments'] as const;
const FILTER_KEYS = [...OWNER_BOARD_FILTER_KEYS];
const ASSIGNMENT_KEYS = [
  'id', 'role', 'productScope', 'countries', 'verticals', 'organizations', 'tenants', 'resources', 'legalEntities', 'facilities',
  'branches', 'resourceTypes', 'dataClassifications', 'sessionAssurance', 'approvalRequired', 'effectiveFrom', 'effectiveUntil', 'status',
  'approvalRef', 'grantedBy', 'source', // the remaining RoleAssignment fields (bounded, ignored by parseFilters) so a real stored seat is never refused
] as const;

/** Plain Error (not HttpException/ApiError) carrying its own status/code and a fixed non-echoing message. */
export class OwnerBoardInputError extends Error {
  readonly status = 400;
  readonly code: string = OWNER_BOARD_ERROR.BAD_INPUT;
  constructor(message = 'Owner board query is invalid') { super(message); this.name = 'OwnerBoardInputError'; }
}
/** Malformed owner answer (or an invalid remote switch): fail closed 503 on the caller, never a local fallback. */
export class OwnerBoardUnavailableError extends Error {
  readonly status = 503;
  readonly code: string = OWNER_BOARD_ERROR.UNAVAILABLE;
  constructor(message = 'Owner board source is unavailable') { super(message); this.name = 'OwnerBoardUnavailableError'; }
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonBlank = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim() !== '' && v.length <= max;
const int = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const oneOf = (v: unknown, list: readonly string[]): v is string => typeof v === 'string' && list.includes(v);
const iso = (v: unknown): v is string => typeof v === 'string' && v.length >= 20 && v.length <= 32 && !Number.isNaN(Date.parse(v)) && /^\d{4}-\d{2}-\d{2}T/.test(v);
const strArray = (v: unknown, maxItems: number, maxLen: number): v is string[] => Array.isArray(v) && v.length <= maxItems && v.every((x) => nonBlank(x, maxLen));

function closed(o: Record<string, unknown>, allowed: readonly string[], required: readonly string[] = []): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw new OwnerBoardInputError();
  for (const k of required) if (!(k in o) || o[k] === undefined) throw new OwnerBoardInputError();
}

/** Caller of the owner board op: `sub`, `roles`, optional `assignments` (RoleAssignment-shaped, closed and bounded). */
export interface OwnerBoardCaller {
  sub: string;
  roles: string[];
  assignments?: Array<Record<string, unknown>>;
}
/** The four queue-board filters, raw (the owner runs `parseFilters` itself and refuses unknown values / disallowed markets). */
export interface OwnerBoardFilters {
  workspace?: string;
  owner?: string;
  sla?: string;
  market?: string;
}
export interface OwnerBoardInput {
  caller: OwnerBoardCaller;
  filters: OwnerBoardFilters;
}

function assignmentOf(raw: unknown): Record<string, unknown> {
  if (!isObj(raw)) throw new OwnerBoardInputError();
  closed(raw, ASSIGNMENT_KEYS, ['role', 'productScope', 'countries', 'verticals']);
  const out: Record<string, unknown> = {};
  for (const k of ['id', 'role', 'productScope', 'sessionAssurance', 'status', 'approvalRequired', 'effectiveFrom', 'effectiveUntil', 'approvalRef', 'grantedBy', 'source'] as const) {
    if (!(k in raw) || raw[k] === undefined) continue;
    const v = raw[k];
    if (k === 'role' || k === 'productScope') { if (!nonBlank(v, 64)) throw new OwnerBoardInputError(); out[k] = v; }
    else if (k === 'id' || k === 'sessionAssurance' || k === 'status') { if (v !== null && !nonBlank(v, 128)) throw new OwnerBoardInputError(); out[k] = v; }
    else if (k === 'approvalRef' || k === 'grantedBy' || k === 'source') { if (v !== null && !nonBlank(v, 200)) throw new OwnerBoardInputError(); out[k] = v; }
    else if (k === 'approvalRequired') { if (v !== null && typeof v !== 'boolean' && !nonBlank(v, 128)) throw new OwnerBoardInputError(); out[k] = v; }
    else { // effectiveFrom / effectiveUntil: ISO string, Date (in-process) or null
      if (v === null) out[k] = null;
      else if (v instanceof Date && !Number.isNaN(v.getTime())) out[k] = v.toISOString();
      else if (nonBlank(v, 40)) out[k] = v;
      else throw new OwnerBoardInputError();
    }
  }
  for (const k of ['countries', 'verticals', 'organizations', 'tenants', 'resources', 'legalEntities', 'facilities', 'branches', 'resourceTypes', 'dataClassifications'] as const) {
    if (!(k in raw) || raw[k] === undefined) continue;
    if (!strArray(raw[k], 100, 64)) throw new OwnerBoardInputError();
    out[k] = [...(raw[k] as string[])];
  }
  return out;
}

/** Validates a closed owner-board input and returns a defensive normalized copy. Throws OwnerBoardInputError (400) otherwise. */
export function assertOwnerBoardInput(input: unknown): OwnerBoardInput {
  if (!isObj(input)) throw new OwnerBoardInputError();
  closed(input, ['caller', 'filters'], ['caller', 'filters']);
  const caller = input.caller, filters = input.filters;
  if (!isObj(caller) || !isObj(filters)) throw new OwnerBoardInputError();
  closed(caller, CALLER_KEYS, ['sub', 'roles']);
  if (!nonBlank(caller.sub, 200)) throw new OwnerBoardInputError();
  if (!strArray(caller.roles, 50, 64)) throw new OwnerBoardInputError();
  let assignments: Array<Record<string, unknown>> | undefined;
  if (caller.assignments !== undefined) {
    if (!Array.isArray(caller.assignments) || caller.assignments.length > 100) throw new OwnerBoardInputError();
    assignments = caller.assignments.map(assignmentOf);
  }
  closed(filters, FILTER_KEYS);
  const f: OwnerBoardFilters = {};
  for (const k of OWNER_BOARD_FILTER_KEYS) {
    if (!(k in filters) || filters[k] === undefined) continue;
    if (!nonBlank(filters[k], 64)) throw new OwnerBoardInputError();
    f[k] = filters[k] as string;
  }
  return { caller: { sub: caller.sub, roles: [...caller.roles], ...(assignments !== undefined ? { assignments } : {}) }, filters: f };
}

export interface OwnerBoardItem {
  id: string; to: string; workspace: string; state: string;
  count: number | null; oldestAt: string | null;
  owner: { mine: number; unassigned: number } | null;
  sla: { state: string; breached: number; atRisk: number; nextDueAt: string | null };
  highPriority?: number;
  marketFilter: string | null;
}
export interface OwnerBoardAnswer {
  generatedAt: string;
  filters: OwnerBoardFilters;
  totals: { open: number; breached: number; atRisk: number; mine: number; unassigned: number; unavailable: number };
  items: OwnerBoardItem[];
}

/** Strict projection of an owner board answer: numbers, ISO timestamps, known queue ids/enums and a route path only. Throws OwnerBoardUnavailableError (503) on anything else. */
export function assertOwnerBoardResult(value: unknown): OwnerBoardAnswer {
  try {
    if (!isObj(value)) throw new Error('board');
    closed(value, ['generatedAt', 'filters', 'totals', 'items'], ['generatedAt', 'filters', 'totals', 'items']);
    if (!iso(value.generatedAt)) throw new Error('generatedAt');
    const rf = value.filters;
    if (!isObj(rf)) throw new Error('filters');
    closed(rf, FILTER_KEYS);
    const filters: OwnerBoardFilters = {};
    if ('workspace' in rf) { if (!oneOf(rf.workspace, WORKSPACES)) throw new Error('workspace'); filters.workspace = rf.workspace; }
    if ('owner' in rf) { if (!oneOf(rf.owner, OWNER_FILTERS)) throw new Error('owner'); filters.owner = rf.owner; }
    if ('sla' in rf) { if (!oneOf(rf.sla, SLA_FILTERS)) throw new Error('sla'); filters.sla = rf.sla; }
    if ('market' in rf) { if (typeof rf.market !== 'string' || !/^[A-Z]{2,4}$/.test(rf.market)) throw new Error('market'); filters.market = rf.market; }
    const rt = value.totals;
    if (!isObj(rt)) throw new Error('totals');
    closed(rt, ['open', 'breached', 'atRisk', 'mine', 'unassigned', 'unavailable'], ['open', 'breached', 'atRisk', 'mine', 'unassigned', 'unavailable']);
    for (const k of ['open', 'breached', 'atRisk', 'mine', 'unassigned', 'unavailable'] as const) if (!int(rt[k])) throw new Error(`totals.${k}`);
    const totals = { open: rt.open as number, breached: rt.breached as number, atRisk: rt.atRisk as number, mine: rt.mine as number, unassigned: rt.unassigned as number, unavailable: rt.unavailable as number };
    if (!Array.isArray(value.items) || value.items.length > OWNER_BOARD_QUEUE_IDS.length) throw new Error('items');
    const seen = new Set<string>();
    const items: OwnerBoardItem[] = value.items.map((raw) => {
      if (!isObj(raw)) throw new Error('item');
      closed(raw, ['id', 'to', 'workspace', 'state', 'count', 'oldestAt', 'owner', 'sla', 'highPriority', 'marketFilter'], ['id', 'to', 'workspace', 'state', 'count', 'oldestAt', 'owner', 'sla', 'marketFilter']);
      if (typeof raw.id !== 'string' || !OWNER_BOARD_QUEUE_IDS.includes(raw.id) || seen.has(raw.id)) throw new Error('item.id');
      seen.add(raw.id);
      if (typeof raw.to !== 'string' || raw.to !== OWNER_BOARD_ROUTES[raw.id]) throw new Error('item.to');
      if (!oneOf(raw.workspace, WORKSPACES) || !oneOf(raw.state, ITEM_STATES)) throw new Error('item.enum');
      if (raw.count !== null && !int(raw.count)) throw new Error('item.count');
      if (raw.oldestAt !== null && !iso(raw.oldestAt)) throw new Error('item.oldestAt');
      let owner: { mine: number; unassigned: number } | null = null;
      if (raw.owner !== null) {
        if (!isObj(raw.owner)) throw new Error('item.owner');
        closed(raw.owner, ['mine', 'unassigned'], ['mine', 'unassigned']);
        if (!int(raw.owner.mine) || !int(raw.owner.unassigned)) throw new Error('item.owner.n');
        owner = { mine: raw.owner.mine, unassigned: raw.owner.unassigned };
      }
      const rs = raw.sla;
      if (!isObj(rs)) throw new Error('item.sla');
      closed(rs, ['state', 'breached', 'atRisk', 'nextDueAt'], ['state', 'breached', 'atRisk', 'nextDueAt']);
      if (!oneOf(rs.state, SLA_STATES) || !int(rs.breached) || !int(rs.atRisk)) throw new Error('item.sla.v');
      if (rs.nextDueAt !== null && !iso(rs.nextDueAt)) throw new Error('item.sla.nextDueAt');
      if ('highPriority' in raw && raw.highPriority !== undefined && !int(raw.highPriority)) throw new Error('item.highPriority');
      if (raw.marketFilter !== null && !oneOf(raw.marketFilter, MARKET_FILTERS)) throw new Error('item.marketFilter');
      return {
        id: raw.id, to: raw.to, workspace: raw.workspace, state: raw.state, count: raw.count as number | null, oldestAt: raw.oldestAt as string | null,
        owner, sla: { state: rs.state, breached: rs.breached as number, atRisk: rs.atRisk as number, nextDueAt: rs.nextDueAt as string | null },
        ...('highPriority' in raw && raw.highPriority !== undefined ? { highPriority: raw.highPriority as number } : {}),
        marketFilter: raw.marketFilter as string | null,
      };
    });
    return { generatedAt: value.generatedAt, filters, totals, items };
  } catch (e) {
    if (e instanceof OwnerBoardUnavailableError) throw e;
    throw new OwnerBoardUnavailableError();
  }
}

/** Same switch semantics as dashboardRead: existing owner-read-platform remote flag; OFF by default; an invalid value fails closed. */
export function ownerBoardRemoteMode(env: Record<string, string | undefined> = process.env): boolean {
  const explicit = (env.SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE ?? '').trim().toLowerCase();
  if (explicit === 'true') return true;
  if (explicit === 'false') return false;
  if (explicit !== '') throw new OwnerBoardUnavailableError();
  return isPortRemote(OWNER_BOARD_PORT, env);
}
