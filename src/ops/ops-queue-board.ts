/**
 * Operations Center queue board: pure rules (no I/O, unit tested). The board aggregates queues that already exist in their domain modules and links to them;
 * every decision stays on the domain route. A queue is shown only to a principal who could open its domain route, in a workspace the principal may enter.
 * SLA badges come only from deadlines or stamps the domain itself records; a queue without one says NO_SLA instead of inventing a target.
 */
import { badRequest, forbidden } from '../common/errors';
import { OPS_ROLES, SUPER_ADMIN_ROLES } from '../common/auth';
import { canAccessWorkspace, isPlatformOwner, type ProductScope } from '../auth/auth-public';
import { isControlCenterBreakGlass } from './control-center-migration';
import type { RoleAssignment } from '../auth/assignments-public';
import { allowedMarketsForPrincipal } from './control-center-resource-scope';

export const QUEUE_IDS = ['partners', 'leads', 'flags', 'outbox', 'safety', 'labHolds', 'support', 'resolution', 'identity'] as const;
export type QueueId = (typeof QUEUE_IDS)[number];

/** How the badge is derived: DUE = the domain stores a deadline per item; STAMPED = the domain's own SLA job stamps reminder/escalation; NONE = age only. */
export type SlaSource = 'DUE' | 'STAMPED' | 'NONE';

export interface QueueDef {
  id: QueueId;
  /** Console page that owns the queue (all mutations happen there). */
  to: string;
  workspace: ProductScope;
  /** The @Roles of the domain route that lists the queue. */
  roles: readonly string[];
  /** The domain records an owner per item. */
  owner: boolean;
  /** The domain records a market per item. */
  market: boolean;
  sla: SlaSource;
}

const SUPPORT_ROLES = [...SUPER_ADMIN_ROLES, 'support', 'ops_admin'];
const RESOLUTION_ROLES = ['support', 'finance', 'ops_admin', 'super_admin'];
const IDENTITY_ROLES = ['super_admin', 'identity_provider_steward', 'identity_org_steward', 'identity_workforce_steward'];

export const QUEUE_DEFS: readonly QueueDef[] = [
  { id: 'partners', to: '/partner-onboarding', workspace: 'business', roles: OPS_ROLES, owner: false, market: true, sla: 'NONE' },
  { id: 'leads', to: '/leads', workspace: 'business', roles: OPS_ROLES, owner: true, market: true, sla: 'STAMPED' },
  { id: 'flags', to: '/flags', workspace: 'global', roles: OPS_ROLES, owner: false, market: false, sla: 'NONE' },
  { id: 'outbox', to: '/outbox', workspace: 'global', roles: OPS_ROLES, owner: false, market: false, sla: 'NONE' },
  { id: 'safety', to: '/safety', workspace: 'marketplace', roles: OPS_ROLES, owner: false, market: false, sla: 'DUE' },
  { id: 'labHolds', to: '/lab-result-holds', workspace: 'business', roles: SUPER_ADMIN_ROLES, owner: false, market: false, sla: 'NONE' },
  // WS5: SLA derived from priority age windows (control-center-support-sla.ts) — still no stored deadline column.
  { id: 'support', to: '/control-center/support', workspace: 'global', roles: SUPPORT_ROLES, owner: true, market: true, sla: 'DUE' },
  { id: 'resolution', to: '/resolution', workspace: 'marketplace', roles: RESOLUTION_ROLES, owner: true, market: false, sla: 'DUE' },
  { id: 'identity', to: '/identity-governance', workspace: 'global', roles: IDENTITY_ROLES, owner: false, market: false, sla: 'NONE' },
];

/** Mirrors the guard's role check: the route's roles, or a Control Center super standing in for super_admin / ops_admin; then the workspace gate. */
export function canSeeQueue(roles: readonly string[], q: Pick<QueueDef, 'roles' | 'workspace'>): boolean {
  const byRole = q.roles.some((r) => roles.includes(r))
    || isPlatformOwner(roles)
    || ((q.roles.includes('super_admin') || q.roles.includes('ops_admin')) && (roles.includes('marketplace_super_admin') || roles.includes('business_super_admin')));
  if (!byRole) return false;
  return canAccessWorkspace(roles, q.workspace) || isControlCenterBreakGlass(roles);
}

export const visibleQueues = (roles: readonly string[]): QueueDef[] => QUEUE_DEFS.filter((q) => canSeeQueue(roles, q));

export interface QueueFilters {
  workspace?: ProductScope;
  owner?: 'mine' | 'unassigned';
  sla?: 'breached' | 'at_risk';
  market?: string;
}

const WORKSPACES: readonly ProductScope[] = ['global', 'marketplace', 'business'];

/** Strict query parsing: an unknown value is refused rather than silently ignored, and a market outside the principal's allowed markets is forbidden. */
export function parseFilters(
  q: Record<string, unknown>,
  roles: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  assignments?: readonly RoleAssignment[] | null,
): QueueFilters {
  const out: QueueFilters = {};
  const s = (k: string) => (typeof q[k] === 'string' && (q[k] as string).trim() ? (q[k] as string).trim() : undefined);
  const ws = s('workspace');
  if (ws !== undefined) {
    if (!(WORKSPACES as readonly string[]).includes(ws)) throw badRequest('FILTER_INVALID', 'workspace must be global, marketplace or business', { field: 'workspace' });
    out.workspace = ws as ProductScope;
  }
  const owner = s('owner');
  if (owner !== undefined) {
    if (owner !== 'mine' && owner !== 'unassigned') throw badRequest('FILTER_INVALID', 'owner must be mine or unassigned', { field: 'owner' });
    out.owner = owner;
  }
  const sla = s('sla');
  if (sla !== undefined) {
    if (sla !== 'breached' && sla !== 'at_risk') throw badRequest('FILTER_INVALID', 'sla must be breached or at_risk', { field: 'sla' });
    out.sla = sla;
  }
  const market = s('market')?.toUpperCase();
  if (market !== undefined) {
    const allowed = allowedMarketsForPrincipal({ roles, assignments }, env);
    if (!allowed.includes(market)) throw forbidden('FORBIDDEN_COUNTRY', 'Market not allowed for this principal', { market, allowed });
    out.market = market;
  }
  return out;
}

/** A queue that cannot honour an active filter is left out: "mine" on a queue without owners would otherwise show work that is nobody's. */
export function queueMatchesFilters(q: QueueDef, f: QueueFilters): boolean {
  if (f.workspace && q.workspace !== f.workspace) return false;
  if (f.owner && !q.owner) return false;
  if (f.sla && q.sla === 'NONE') return false;
  return true;
}

/** Within this window before its deadline an item counts as at risk. A display threshold only; the domains own their deadlines. */
export const AT_RISK_WINDOW_MS = 60 * 60_000;

export type SlaState = 'BREACHED' | 'AT_RISK' | 'ON_TRACK' | 'NO_SLA';
export interface SlaSummary { state: SlaState; breached: number; atRisk: number; nextDueAt: string | null }

export function classifyDue(dueAt: Date, now: Date): 'BREACHED' | 'AT_RISK' | 'ON_TRACK' {
  const ms = dueAt.getTime() - now.getTime();
  if (ms < 0) return 'BREACHED';
  return ms <= AT_RISK_WINDOW_MS ? 'AT_RISK' : 'ON_TRACK';
}

/** Badge over a set of deadlines (DUE queues). */
export function summarizeDue(dues: readonly Date[], now: Date): SlaSummary {
  let breached = 0; let atRisk = 0; let next: Date | null = null;
  for (const d of dues) {
    const c = classifyDue(d, now);
    if (c === 'BREACHED') breached++;
    else { if (c === 'AT_RISK') atRisk++; if (!next || d < next) next = d; }
  }
  return { state: breached ? 'BREACHED' : atRisk ? 'AT_RISK' : 'ON_TRACK', breached, atRisk, nextDueAt: next ? next.toISOString() : null };
}

/** Badge from counts the domain's own SLA job recorded (STAMPED queues). */
export function summarizeStamped(escalated: number, reminded: number): SlaSummary {
  return { state: escalated ? 'BREACHED' : reminded ? 'AT_RISK' : 'ON_TRACK', breached: escalated, atRisk: reminded, nextDueAt: null };
}

export const NO_SLA: SlaSummary = { state: 'NO_SLA', breached: 0, atRisk: 0, nextDueAt: null };

/** With an SLA filter, keep only queues whose badge has items in that band. */
export function slaFilterKeeps(sla: SlaSummary, f: QueueFilters): boolean {
  if (f.sla === 'breached') return sla.breached > 0;
  if (f.sla === 'at_risk') return sla.atRisk > 0;
  return true;
}
