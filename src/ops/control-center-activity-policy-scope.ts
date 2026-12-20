/**
 * R11-02 — Activity Policy resource ABAC (assignment-preserving).
 *
 * Role allow-lists remain a coarse gate. Product (Business) × country/market × vertical
 * must sit on ONE eligible assignment — never combine seat A markets with seat B verticals.
 * Omitted client market/vertical filters never broaden past the seat allow-list.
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
  scopeTuplesWhere,
  type ScopeFieldMap,
  type ScopeTuple,
} from '../common/assignment-scoped-query';
import { allowedMarketsForRoles, deploymentSupportedMarkets } from './control-center-p12';
import {
  ACTIVITY_POLICY_READ_ROLES,
  ACTIVITY_POLICY_WRITE_ROLES,
} from './activity-policy';

/** Business workspace product for activity policies. */
export const ACTIVITY_POLICY_PRODUCT = 'business' as const;

/** Prisma columns on GrowthActivityPolicyVersion. */
export const ACTIVITY_POLICY_SCOPE_FIELDS: ScopeFieldMap = {
  product: 'productScope',
  country: 'market',
  vertical: 'vertical',
};

export type ActivityPolicyAction = 'read' | 'write';

export type ActivityPolicyScope = {
  markets: string[];
  tuples: ScopeTuple[];
  source: 'assignments' | 'legacy-roles';
};

export type ActivityPolicyAccessDecision =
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

function roleCan(role: string, action: ActivityPolicyAction): boolean {
  const list = action === 'write' ? ACTIVITY_POLICY_WRITE_ROLES : ACTIVITY_POLICY_READ_ROLES;
  return (list as readonly string[]).includes(role);
}

function marketsForAssignment(a: AuthRoleAssignment, deployment: readonly string[]): string[] {
  const list = (a.countries ?? []).map((c) => String(c).trim().toUpperCase()).filter(Boolean);
  if (!list.length) return [];
  if (list.includes(SCOPE_ANY)) return [...deployment];
  return list.filter((c) => deployment.includes(c));
}

function productsForAssignment(a: AuthRoleAssignment): string[] {
  if (!roleCan(a.role, 'read') && !roleCan(a.role, 'write')) return [];
  const seat = String(a.productScope ?? '').trim().toLowerCase();
  if (!seat || seat === SCOPE_ANY || seat === 'global' || a.source === 'legacy') {
    return [ACTIVITY_POLICY_PRODUCT];
  }
  return seat === ACTIVITY_POLICY_PRODUCT ? [ACTIVITY_POLICY_PRODUCT] : [];
}

/** Assignment-preserving activity-policy scope. */
export function activityPolicyScopeFor(
  principal: Principal,
  opts: { action?: ActivityPolicyAction; env?: NodeJS.ProcessEnv; now?: Date } = {},
): ActivityPolicyScope {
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
      product: [ACTIVITY_POLICY_PRODUCT],
      country: markets,
      organization: null,
      tenant: null,
      vertical: null,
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

/**
 * Resolve markets for list/classify.
 * Requested market may only narrow; outside allow-list ⇒ empty (fail closed).
 */
export function resolveActivityPolicyMarkets(opts: {
  principal: Principal;
  action?: ActivityPolicyAction;
  requestedMarket?: string | undefined;
  env?: NodeJS.ProcessEnv;
}): string[] {
  const scope = activityPolicyScopeFor(opts.principal, { action: opts.action, env: opts.env });
  if (!scope.markets.length) return [];
  const requested = opts.requestedMarket == null ? '' : String(opts.requestedMarket).trim();
  if (!requested) return scope.markets;
  const narrowed = narrowScopeTuples(scope.tuples, 'country', requested);
  return scopeDimensionUnion(narrowed, 'country') ?? [];
}

/** Prisma where for activity policy versions (virtual productScope + market + optional vertical). */
export function activityPolicyScopeWhere(
  scope: ActivityPolicyScope,
  opts: { markets?: readonly string[]; vertical?: string } = {},
): Record<string, unknown> {
  let tuples = scope.tuples;
  if (opts.markets?.length) {
    const allow = new Set(opts.markets.map((m) => m.toUpperCase()));
    tuples = tuples
      .map((t) => {
        if (!t.country?.length) return { ...t, country: [...allow] };
        return { ...t, country: t.country.filter((c) => allow.has(c)) };
      })
      .filter((t) => (t.country?.length ?? 0) > 0);
  }
  if (opts.vertical) {
    const v = opts.vertical.toUpperCase();
    tuples = tuples.filter((t) => {
      if (!t.vertical?.length) return true;
      return t.vertical.includes(v) || t.vertical.includes(SCOPE_ANY) || t.vertical.includes('ALL');
    });
  }
  if (!tuples.length) return { id: '__none__' };

  // GrowthActivityPolicyVersion has no productScope column — project onto market (+ vertical).
  const ors: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const t of tuples) {
    const countries = t.country?.length ? t.country : null;
    if (!countries?.length) continue;
    const w: Record<string, unknown> = { market: { in: [...countries] } };
    if (opts.vertical) w.vertical = opts.vertical.toUpperCase();
    else if (t.vertical?.length) {
      w.vertical = { in: [...t.vertical, 'ALL'] };
    }
    const key = JSON.stringify(w);
    if (seen.has(key)) continue;
    seen.add(key);
    ors.push(w);
  }
  return ors.length ? { OR: ors } : { id: '__none__' };
}

/** Action authorization for one activity-policy market × vertical. */
export function assertActivityPolicyAccess(opts: {
  principal: Principal;
  action: ActivityPolicyAction;
  market?: string | null;
  vertical?: string | null;
  resourceId?: string;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): ActivityPolicyAccessDecision {
  const roles = rolesOf(opts.principal);
  if (!roles.some((r) => roleCan(r, opts.action))) {
    return {
      ok: false,
      reason: 'FORBIDDEN_ROLE',
      detail: 'Insufficient role for activity policy',
      markets: [],
    };
  }

  const scope = activityPolicyScopeFor(opts.principal, {
    action: opts.action,
    now: opts.now,
    env: opts.env,
  });
  if (!scope.tuples.length || !scope.markets.length) {
    return {
      ok: false,
      reason: 'FORBIDDEN_SCOPE',
      detail: 'no activity-policy assignment covers Business × market',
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
        detail: `market ${marketRaw} is outside activity-policy assignment scope`,
        markets: scope.markets,
      };
    }
  }

  const vertical = opts.vertical == null || String(opts.vertical).trim() === ''
    ? undefined
    : String(opts.vertical).trim().toUpperCase();

  const needsActionAuth = !!(marketRaw || vertical || opts.resourceId);
  if (!needsActionAuth) {
    return { ok: true, markets: scope.markets };
  }

  const assignments = assignmentsOf(opts.principal);
  const seats = assignments.length
    ? assignments
    : roles.filter((r) => roleCan(r, opts.action)).map((role): AuthRoleAssignment => ({
      role,
      productScope: ACTIVITY_POLICY_PRODUCT,
      countries: allowedMarketsForRoles([role], opts.env),
      verticals: ['*'],
      status: 'ACTIVE',
      source: 'legacy',
    }));

  const decision = evaluateAbacAccess(seats, {
    product: ACTIVITY_POLICY_PRODUCT,
    country: marketRaw,
    vertical: vertical && vertical !== 'ALL' ? vertical.toLowerCase() : undefined,
    resourceType: 'activity.policy',
    resourceId: opts.resourceId ?? undefined,
    now: opts.now,
  });

  if (!decision.allowed) {
    return {
      ok: false,
      reason: decision.reason ?? 'NO_MATCHING_ASSIGNMENT',
      detail: decision.detail ?? 'no single assignment covers the activity-policy operation',
      markets: scope.markets,
    };
  }

  return { ok: true, matched: decision.matched, markets: scope.markets };
}

export function activityPolicyScopeTuplesWhere(tuples: readonly ScopeTuple[]): { OR: Record<string, unknown>[] } {
  return scopeTuplesWhere(tuples, ACTIVITY_POLICY_SCOPE_FIELDS);
}
