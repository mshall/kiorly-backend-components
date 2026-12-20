/**
 * Control Center resource-level ABAC helpers (MP-P0-02 / master prompt §7.3–7.4).
 *
 * Country scopes for admin list/search/count/export paths.
 * Authorization prefers `assignments` / allowedMarketsForAssignments when present;
 * otherwise roles via allowedMarketsForRoles — never from client headers as authority.
 * Missing/invalid country → fail closed (empty), never expand access
 * (coord with #136 ticket ABAC + #138 country patterns).
 *
 * Product-family defence-in-depth uses RESOURCE_PRODUCT + canAccessWorkspace (auth-public)
 * at the controller.
 */
import {
  allowedMarketsForAssignments,
  assignmentCoversProduct,
  type RoleAssignment,
} from '../auth/assignments-public';
import {
  SCOPE_ANY,
  buildScopeTuples,
  narrowScopeTuples,
  scopeDimensionUnion,
  scopeTuplesWhere,
  type ScopeFieldMap,
  type ScopeTuple,
} from '../common/assignment-scoped-query';
import { allowedMarketsForRoles, assertMarketAllowed, deploymentSupportedMarkets } from './control-center-p12';

/** Sentinel used in Prisma `in: []` replacements so an empty allow-list matches nothing. */
export const SCOPE_NONE = '__none__';

/**
 * Resource families that carry an implicit Control Center product workspace.
 * Controllers combine with `canAccessWorkspace(roles, RESOURCE_PRODUCT[family])`.
 */
export const RESOURCE_PRODUCT = {
  bookings: 'marketplace',
  liquidity: 'marketplace',
  providers: 'business',
  partner_connections: 'business',
  leads: 'business',
} as const;

export type ResourceFamily = keyof typeof RESOURCE_PRODUCT;
export type ResourceProductScope = (typeof RESOURCE_PRODUCT)[ResourceFamily];

export type ResourceScope = {
  markets: string[];
};

/** Role-derived market scope for resource queries. Empty markets ⇒ no rows (fail closed). */
export function resourceScopeFor(
  roles: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  assignments?: readonly RoleAssignment[] | null,
  product?: string,
): ResourceScope {
  const markets = assignments
    ? allowedMarketsForAssignments(assignments, {
      product,
      deploymentMarkets: deploymentSupportedMarkets(env),
    })
    : allowedMarketsForRoles(roles, env);
  return { markets };
}

/**
 * Resolve the market set a list/count may return.
 * - Base = attached assignments (preferred; an empty list ⇒ no markets) or allowedMarketsForRoles when none attached.
 * - Optional `product` binds markets to a workspace (no product×country Cartesian).
 * - Optional client `requestedMarket` may only *narrow* to one allowed market.
 * - Unknown / out-of-scope requested market ⇒ empty (fail closed; do not fall back to all allowed).
 */
export function resolveResourceMarkets(opts: {
  roles: readonly string[];
  /** R-06 structured seats from AuthUser.assignments when the guard attached them. */
  assignments?: readonly RoleAssignment[] | null;
  /** Product workspace for assignment-bound market lists (e.g. RESOURCE_PRODUCT.bookings). */
  product?: string;
  /** Query/header hint — advisory only; must intersect with role allow-list. */
  requestedMarket?: string | undefined;
  env?: NodeJS.ProcessEnv;
}): string[] {
  const allowed = opts.assignments
    ? allowedMarketsForAssignments(opts.assignments, {
      product: opts.product,
      deploymentMarkets: deploymentSupportedMarkets(opts.env),
    })
    : allowedMarketsForRoles(opts.roles, opts.env);
  if (!allowed.length) return [];
  if (opts.requestedMarket === undefined || opts.requestedMarket === null || String(opts.requestedMarket).trim() === '') {
    return allowed;
  }
  const check = assertMarketAllowed(allowed, String(opts.requestedMarket));
  return check.ok ? [check.market] : [];
}

/**
 * Authorized markets for a principal across every seat in force (header pre-checks, market pickers).
 * An attached but empty seat list (fail-closed claim) yields no markets — never the flat-role fallback.
 */
export function allowedMarketsForPrincipal(
  principal: { roles: readonly string[]; assignments?: readonly RoleAssignment[] | null },
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (!principal.assignments) return allowedMarketsForRoles(principal.roles, env);
  return allowedMarketsForAssignments(principal.assignments, { deploymentMarkets: deploymentSupportedMarkets(env) });
}

/** Prisma `where` fragment for models with a `market` column. Empty ⇒ matches nothing. */
export function marketScopeWhere(markets: readonly string[]): { market: { in: string[] } } {
  return { market: { in: markets.length ? [...markets] : [SCOPE_NONE] } };
}

/** True when a stored row market is inside the caller's allow-list. */
export function assertRowMarketInScope(markets: readonly string[], rowMarket: string | null | undefined): boolean {
  if (!markets.length) return false;
  const m = (rowMarket ?? '').trim().toUpperCase();
  if (!m) return false;
  return markets.includes(m);
}

/**
 * Filter in-memory rows by market (for exports / post-query guards).
 * Rows without a market field are dropped (fail closed).
 */
export function filterRowsByMarkets<T extends { market?: string | null }>(
  markets: readonly string[],
  rows: readonly T[],
): T[] {
  if (!markets.length) return [];
  const set = new Set(markets.map((m) => m.toUpperCase()));
  return rows.filter((r) => typeof r.market === 'string' && set.has(r.market.trim().toUpperCase()));
}

/**
 * Pure product-family matrix check used by unit tests (mirrors canAccessWorkspace rules for
 * marketplace_super_admin / business_super_admin / platform_owner without importing Nest).
 * Controllers should call canAccessWorkspace(roles, RESOURCE_PRODUCT[family]) as the authority.
 */
export function resourceFamilyAllowedByRoles(
  roles: readonly string[],
  family: ResourceFamily,
  opts: { legacyBroadEnabled?: boolean } = {},
): boolean {
  const needed = RESOURCE_PRODUCT[family];
  if (roles.some((r) => r === 'platform_owner' || r === 'super_admin')) return true;
  const legacyBroad = roles.some((r) => r === 'ops_admin' || r === 'finance' || r === 'support' || r === 'growth_admin');
  if (legacyBroad && opts.legacyBroadEnabled !== false) return true;
  if (roles.includes('marketplace_super_admin') && needed === 'marketplace') return true;
  if (roles.includes('business_super_admin') && needed === 'business') return true;
  if (roles.some((r) => r.startsWith('kiorly_')) && needed === 'business') return true;
  // Other marketplace-family department roles (marketing/sales) when legacy is off:
  if (
    opts.legacyBroadEnabled === false &&
    needed === 'marketplace' &&
    roles.some((r) => r === 'marketing' || r === 'sales' || r === 'marketplace_super_admin')
  ) {
    return true;
  }
  return false;
}

/** Provider columns carrying scope dimensions. Providers have no organization column, so org-restricted seats match no provider. */
export const PROVIDER_SCOPE_FIELDS: ScopeFieldMap = { country: 'market', tenant: 'tenantId' };

export type ResourceTupleScope = {
  source: 'assignments' | 'legacy-roles';
  /** Union of tuple markets — empty-scope short-circuit and display only; rows are filtered by `tuples`. */
  markets: string[];
  tuples: ScopeTuple[];
};

/**
 * CC-SUP-002 / FINAL-GAP-03 for provider-backed resources (providers, bookings, …): one tuple per
 * `AuthUser.assignments` seat that authorizes the full operation for that family.
 *
 * Per-seat gates (both required — do not drop either):
 * 1. `roleCanAccess` — controllers pass `canAccessWorkspace([role], family product)` (LEGACY_BROAD
 *    workspace reach for synthesized department roles).
 * 2. `assignmentCoversProduct(seat, RESOURCE_PRODUCT[family])` — structured claim / JIT seats stay
 *    product-bound; legacy-synthesized seats (`source: 'legacy'`) remain product-unbound via the
 *    shared SEC-01 helper (never invent a second product kernel).
 *
 * Query models for these families have no product column, so tuples project `product: null` on the
 * row plane after the seat filter — never `products: () => null` *without* the product filter (that
 * was the FINAL-GAP-03 bypass). A bare role list (no seat list attached) keeps the single market-only
 * tuple from `resolveResourceMarkets`; an attached but empty / non-covering seat list fails closed
 * (no tuples). A requested market only narrows; outside every tuple ⇒ empty. Omitting the client
 * market filter never expands beyond the seat allow-list.
 */
export function resourceScopeTuplesFor(opts: {
  roles: readonly string[];
  assignments?: readonly RoleAssignment[] | null;
  family: ResourceFamily;
  roleCanAccess: (role: string) => boolean;
  requestedMarket?: string | undefined;
  env?: NodeJS.ProcessEnv;
}): ResourceTupleScope {
  if (!opts.assignments) {
    const markets = resolveResourceMarkets({ roles: opts.roles, requestedMarket: opts.requestedMarket, env: opts.env });
    const tuples: ScopeTuple[] = markets.length
      ? [{ role: SCOPE_ANY, product: null, country: markets, organization: null, tenant: null, source: 'legacy-role' }]
      : [];
    return { source: 'legacy-roles', markets, tuples };
  }
  const deployment = deploymentSupportedMarkets(opts.env);
  const needed = RESOURCE_PRODUCT[opts.family];
  // FINAL-GAP-03: role workspace gate ∧ per-assignment product coverage (shared assignmentCoversProduct).
  const seats = opts.assignments.filter(
    (a) => opts.roleCanAccess(a.role) && assignmentCoversProduct(a, needed),
  );
  let tuples = buildScopeTuples(seats, {
    heldRoles: opts.roles,
    // Row plane: no product column on Provider / PartnerConnection / Lead — product auth is the seat filter above.
    products: () => null,
    countries: (a) => {
      const list = (a.countries ?? []).map((c) => String(c).trim().toUpperCase()).filter(Boolean);
      return list.includes(SCOPE_ANY) ? deployment : list.filter((c) => deployment.includes(c));
    },
  }).filter((t) => (t.country?.length ?? 1) > 0);
  const requested = opts.requestedMarket == null ? '' : String(opts.requestedMarket).trim();
  if (requested) tuples = narrowScopeTuples(tuples, 'country', requested);
  // Empty covering seats ⇒ no markets (never fall back to deployment). Controllers that only pass
  // `.markets` (liquidity / partner queue) must fail closed the same way as `providerScopeWhere`.
  if (!tuples.length) return { source: 'assignments', markets: [], tuples };
  return { source: 'assignments', markets: scopeDimensionUnion(tuples, 'country') ?? deployment, tuples };
}

/** Prisma `where` for Provider rows inside the tuple scope (OR of tuples; `{ OR: [] }` ⇒ no rows). */
export function providerScopeWhere(scope: ResourceTupleScope): { OR: Record<string, unknown>[] } {
  return scopeTuplesWhere(scope.tuples, PROVIDER_SCOPE_FIELDS);
}
