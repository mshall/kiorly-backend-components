/**
 * R11-02 — Provider Follow-up Automation resource ABAC (assignment-preserving).
 *
 * Role allow-lists remain a coarse gate. Business product × country/market (+ optional
 * vertical / resource) must sit on ONE eligible assignment. Omitted market filters never
 * broaden past the seat allow-list.
 *
 * Coordinates with R11-05 (follow-up facts trust boundary): this module only authorizes
 * who may run/list/approve — it does not change facts loading design.
 *
 * Pure helpers — no Nest, no Prisma.
 */
import type { AuthRoleAssignment, AuthUser } from '../common/auth';
import { evaluateAbacAccess } from '../common/abac-dimensions';
import {
  SCOPE_ANY,
  buildScopeTuples,
  narrowScopeTuples,
  scopeDimensionUnion,
  type ScopeTuple,
} from '../common/assignment-scoped-query';
import { allowedMarketsForRoles, deploymentSupportedMarkets } from './control-center-p12';
import {
  FOLLOWUP_APPROVE_ROLES,
  FOLLOWUP_READ_ROLES,
  FOLLOWUP_WRITE_ROLES,
} from './provider-followup';

export const FOLLOWUP_PRODUCT = 'business' as const;

export type FollowupAction = 'read' | 'write' | 'approve';

export type FollowupScope = {
  markets: string[];
  tuples: ScopeTuple[];
  source: 'assignments' | 'legacy-roles';
};

export type FollowupAccessDecision =
  | { ok: true; matched?: AuthRoleAssignment; markets: string[] }
  | { ok: false; reason: string; detail: string; markets: string[] };

type PrincipalObject = { roles: readonly string[]; assignments?: readonly AuthRoleAssignment[] | null };
type Principal = readonly string[] | PrincipalObject | Pick<AuthUser, 'roles' | 'assignments'>;

function isPrincipalObject(principal: Principal): principal is PrincipalObject {
  return typeof principal === 'object' && principal !== null && !Array.isArray(principal) && 'roles' in principal;
}

function rolesOf(principal: Principal): readonly string[] {
  return isPrincipalObject(principal) ? principal.roles : principal;
}

function assignmentsOf(principal: Principal): readonly AuthRoleAssignment[] {
  if (!isPrincipalObject(principal)) return [];
  return principal.assignments?.length ? principal.assignments : [];
}

function roleCan(role: string, action: FollowupAction): boolean {
  if (action === 'approve') return (FOLLOWUP_APPROVE_ROLES as readonly string[]).includes(role);
  if (action === 'write') return (FOLLOWUP_WRITE_ROLES as readonly string[]).includes(role);
  return (FOLLOWUP_READ_ROLES as readonly string[]).includes(role);
}

function marketsForAssignment(a: AuthRoleAssignment, deployment: readonly string[]): string[] {
  const list = (a.countries ?? []).map((c) => String(c).trim().toUpperCase()).filter(Boolean);
  if (!list.length) return [];
  if (list.includes(SCOPE_ANY)) return [...deployment];
  return list.filter((c) => deployment.includes(c));
}

function productsForAssignment(a: AuthRoleAssignment): string[] {
  if (!roleCan(a.role, 'read')) return [];
  const seat = String(a.productScope ?? '').trim().toLowerCase();
  if (!seat || seat === SCOPE_ANY || seat === 'global' || a.source === 'legacy') {
    return [FOLLOWUP_PRODUCT];
  }
  return seat === FOLLOWUP_PRODUCT ? [FOLLOWUP_PRODUCT] : [];
}

/** Assignment-preserving follow-up scope. */
export function followupScopeFor(
  principal: Principal,
  opts: { action?: FollowupAction; env?: NodeJS.ProcessEnv; now?: Date } = {},
): FollowupScope {
  const action = opts.action ?? 'read';
  const roles = rolesOf(principal);
  const assignments = assignmentsOf(principal);
  const deployment = deploymentSupportedMarkets(opts.env);

  if (assignments.length) {
    const tuples = buildScopeTuples(assignments, {
      heldRoles: roles,
      products: (a) => (roleCan(a.role, action) ? productsForAssignment(a) : []),
      countries: (a) => marketsForAssignment(a, deployment),
    }).filter((t) => (t.product?.length ?? 1) > 0 && (t.country?.length ?? 1) > 0);
    if (!tuples.length) return { markets: [], tuples: [], source: 'assignments' };
    return {
      source: 'assignments',
      markets: scopeDimensionUnion(tuples, 'country') ?? [],
      tuples,
    };
  }

  const tuples: ScopeTuple[] = [];
  for (const role of new Set(roles)) {
    if (!roleCan(role, action)) continue;
    const markets = allowedMarketsForRoles([role], opts.env);
    if (!markets.length) continue;
    tuples.push({
      role,
      product: [FOLLOWUP_PRODUCT],
      country: markets,
      organization: null,
      tenant: null,
      resourceType: null,
      source: 'legacy-role',
    });
  }
  if (!tuples.length) return { markets: [], tuples: [], source: 'legacy-roles' };
  return {
    source: 'legacy-roles',
    markets: scopeDimensionUnion(tuples, 'country') ?? [],
    tuples,
  };
}

export function resolveFollowupMarkets(opts: {
  principal: Principal;
  action?: FollowupAction;
  requestedMarket?: string | undefined;
  env?: NodeJS.ProcessEnv;
}): string[] {
  const scope = followupScopeFor(opts.principal, { action: opts.action, env: opts.env });
  if (!scope.markets.length) return [];
  const requested = opts.requestedMarket == null ? '' : String(opts.requestedMarket).trim();
  if (!requested) return scope.markets;
  const narrowed = narrowScopeTuples(scope.tuples, 'country', requested);
  return scopeDimensionUnion(narrowed, 'country') ?? [];
}

/** True when a rule/run scope object is visible under the seat (empty scope ⇒ all seat markets). */
export function followupRuleInScope(
  scope: FollowupScope,
  ruleScope: Record<string, unknown> | null | undefined,
): boolean {
  if (!scope.tuples.length || !scope.markets.length) return false;
  if (!ruleScope || typeof ruleScope !== 'object') return true;
  const marketsRaw = ruleScope.markets ?? ruleScope.market ?? ruleScope.countries;
  if (marketsRaw == null) return true;
  const markets = (Array.isArray(marketsRaw) ? marketsRaw : [marketsRaw])
    .map((m) => String(m).trim().toUpperCase())
    .filter(Boolean);
  if (!markets.length) return true;
  // Rule visible if ANY of its markets intersects the seat (rule itself still evaluated per target market).
  return markets.some((m) => scope.markets.includes(m) || m === SCOPE_ANY);
}

export function assertFollowupAccess(opts: {
  principal: Principal;
  action: FollowupAction;
  market?: string | null;
  vertical?: string | null;
  resourceId?: string;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): FollowupAccessDecision {
  const roles = rolesOf(opts.principal);
  if (!roles.some((r) => roleCan(r, opts.action))) {
    return {
      ok: false,
      reason: 'FORBIDDEN_ROLE',
      detail: 'Insufficient role for provider follow-up automation',
      markets: [],
    };
  }

  const scope = followupScopeFor(opts.principal, { action: opts.action, now: opts.now, env: opts.env });
  if (!scope.tuples.length || !scope.markets.length) {
    return {
      ok: false,
      reason: 'FORBIDDEN_SCOPE',
      detail: 'no follow-up assignment covers Business × market',
      markets: scope.markets,
    };
  }

  const marketRaw = opts.market == null || String(opts.market).trim() === ''
    ? undefined
    : String(opts.market).trim().toUpperCase();
  if (marketRaw) {
    if (!/^[A-Z]{2}$/.test(marketRaw)) {
      return { ok: false, reason: 'COUNTRY_MISMATCH', detail: 'market must be an ISO country code', markets: scope.markets };
    }
    if (!scope.markets.includes(marketRaw)) {
      return {
        ok: false,
        reason: 'FORBIDDEN_SCOPE',
        detail: `market ${marketRaw} is outside follow-up assignment scope`,
        markets: scope.markets,
      };
    }
  }

  const vertical = opts.vertical == null || String(opts.vertical).trim() === ''
    ? undefined
    : String(opts.vertical).trim().toLowerCase();

  const needsActionAuth = !!(marketRaw || vertical || opts.resourceId);
  if (!needsActionAuth) {
    return { ok: true, markets: scope.markets };
  }

  const assignments = assignmentsOf(opts.principal);
  const seats = assignments.length
    ? assignments
    : roles.filter((r) => roleCan(r, opts.action)).map((role): AuthRoleAssignment => ({
      role,
      productScope: FOLLOWUP_PRODUCT,
      countries: allowedMarketsForRoles([role], opts.env),
      verticals: ['*'],
      status: 'ACTIVE',
      source: 'legacy',
    }));

  const decision = evaluateAbacAccess(seats, {
    product: FOLLOWUP_PRODUCT,
    country: marketRaw,
    vertical,
    resourceType: 'provider.followup',
    resourceId: opts.resourceId ?? undefined,
    now: opts.now,
  });

  if (!decision.allowed) {
    return {
      ok: false,
      reason: decision.reason ?? 'NO_MATCHING_ASSIGNMENT',
      detail: decision.detail ?? 'no single assignment covers the follow-up operation',
      markets: scope.markets,
    };
  }

  return { ok: true, matched: decision.matched, markets: scope.markets };
}
