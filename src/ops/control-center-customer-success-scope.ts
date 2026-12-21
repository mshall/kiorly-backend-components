/**
 * FINAL-012 / SEC-03 deepen: Customer Success assignment-tuple isolation.
 *
 * Scope is a set of complete tuples (one per structured seat, or one per flat role on the
 * legacy path). An organisation row is visible only when ONE tuple covers product + market +
 * organization + tenant together — never `{ org ∈ ∪orgs } ∧ { tenant ∈ ∪tenants }` (or market
 * × org) which would cross-multiply separate seats.
 *
 * CS universe uses `orgRef` as the tenant-local id and `IdentityMapping.canonicalId` as the
 * organization id (same mapping tickets use for business tenants).
 */
import type { AuthRoleAssignment, AuthUser } from '../common/auth';
import {
  SCOPE_ANY,
  SCOPE_DIMENSIONS,
  buildScopeTuples,
  matchScopeTuple,
  scopeDimensionUnion,
  tupleDimension,
  type ScopeFieldMap,
  type ScopeTuple,
} from '../common/assignment-scoped-query';
import { allowedMarketsForRoles, deploymentSupportedMarkets } from './control-center-p12';
import { ticketMarketsForAssignment, ticketProductScopesForRoles } from './control-center-tickets';

/** Deployment markets for the registry projection. Kept behind this scope module so Customer Success does not import the legacy role-market helper. */
export { deploymentSupportedMarkets };

/** CS is Business-workspace only. */
export const CS_PRODUCT = 'business' as const;

/** Virtual row columns for CS orgRef facts (tenant = orgRef, organization = canonical id). */
export const CS_SCOPE_FIELDS: ScopeFieldMap = {
  product: 'productScope',
  country: 'market',
  organization: 'organizationId',
  tenant: 'tenantId',
};

/** Assignee / owner checks also enforce vertical when the seat is vertical-bound (R11-19). */
export const CS_ASSIGNEE_SCOPE_FIELDS: ScopeFieldMap = {
  ...CS_SCOPE_FIELDS,
  vertical: 'vertical',
};

/** Prisma row columns for coarse CS SoR prefetch (tuple OR + optional orgRef intersection). */
export const CS_APPLICATION_DB_FIELDS: ScopeFieldMap = { country: 'countryCode', tenant: 'orgRef' };
export const CS_CONNECTION_DB_FIELDS: ScopeFieldMap = { country: 'market', tenant: 'orgRef' };
export const CS_ACCOUNT_DB_FIELDS: ScopeFieldMap = { country: 'market', tenant: 'orgRef' };
/** Projection columns for Provider Registry page reads (R11-08). */
export const CS_REGISTRY_INDEX_DB_FIELDS: ScopeFieldMap = {
  product: 'productScope',
  country: 'market',
  organization: 'canonicalOrgId',
  tenant: 'orgRef',
};

export type CsPortfolioScopeMeta = { matchedOrgs: number; capped: boolean; cap: number };

/** Intersect assignment tenant unions with canonical-org local ids for indexed orgRef filters. */
export function csPrefetchOrgRefIn(scope: CsScope, canonicalLocalIds: readonly string[] | null): string[] | null {
  const tenantUnion = scopeDimensionUnion(scope.tuples, 'tenant');
  const orgUnion = scopeDimensionUnion(scope.tuples, 'organization');
  if (tenantUnion === null && orgUnion === null) return null;
  const locals = canonicalLocalIds ?? [];
  if (tenantUnion !== null && orgUnion !== null) {
    const orgSet = new Set(locals);
    return tenantUnion.filter((t) => orgSet.has(t));
  }
  if (tenantUnion !== null) return [...tenantUnion];
  return [...locals];
}

/** OR of complete tuples projected onto SoR columns (organization canonical → orgRef handled separately). */
export function csSoRTupleOr(tuples: readonly ScopeTuple[], fields: ScopeFieldMap): { OR: Record<string, unknown>[] } {
  const ors: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const t of tuples) {
    const w: Record<string, unknown> = {};
    let viable = true;
    for (const dim of SCOPE_DIMENSIONS) {
      const col = fields[dim];
      if (!col) continue;
      const allowed = tupleDimension(t, dim);
      if (allowed == null) continue;
      if (!allowed.length) {
        viable = false;
        break;
      }
      w[col] = { in: [...allowed] };
    }
    if (!viable || !Object.keys(w).length) continue;
    const key = JSON.stringify(w);
    if (seen.has(key)) continue;
    seen.add(key);
    ors.push(w);
  }
  return { OR: ors };
}

/**
 * Prisma `where` for CS application / connection / account prefetch.
 * Never `{ org ∈ ∪orgs } ∧ { tenant ∈ ∪tenants }` — one OR branch per assignment tuple + canonical orgRef intersection.
 */
export function csRecordPrefetchWhere(
  scope: CsScope,
  fields: ScopeFieldMap,
  opts: { orgRef?: string; orgRefIn?: string[] | null },
): Record<string, unknown> {
  const tupleWhere = csSoRTupleOr(scope.tuples, fields);
  const failClosed = { orgRef: '__none__' };
  const and: Record<string, unknown>[] = [tupleWhere.OR.length ? tupleWhere : { OR: [failClosed] }];
  if (opts.orgRef) and.unshift({ orgRef: opts.orgRef });
  else if (opts.orgRefIn) {
    and.push({ orgRef: { in: opts.orgRefIn.length ? opts.orgRefIn : ['__none__'] } });
  }
  return { AND: and };
}

export type CsOrgScopeRow = {
  productScope: typeof CS_PRODUCT;
  market: string;
  organizationId?: string | null;
  /** Local orgRef / PartnerConnection.orgRef / Provider.tenantId. */
  tenantId: string;
};

export type CsScope = {
  /** Display / coarse market picker only — never a row filter by itself. */
  markets: string[];
  tuples: ScopeTuple[];
  source: 'assignments' | 'legacy-roles';
};

type CsPrincipalObject = {
  roles: readonly string[];
  assignments?: readonly AuthRoleAssignment[] | null;
};

type CsPrincipal = readonly string[] | CsPrincipalObject | Pick<AuthUser, 'roles' | 'assignments'>;

function isPrincipalObject(principal: CsPrincipal): principal is CsPrincipalObject {
  return typeof principal === 'object' && principal !== null && !Array.isArray(principal) && 'roles' in principal;
}

function rolesOf(principal: CsPrincipal): readonly string[] {
  return isPrincipalObject(principal) ? principal.roles : principal;
}

function assignmentsOf(principal: CsPrincipal): readonly AuthRoleAssignment[] {
  if (!isPrincipalObject(principal)) return [];
  return principal.assignments?.length ? principal.assignments : [];
}

/** Business products of ONE seat for CS (role ticket scopes ∩ seat product, then ∩ business). */
export function csProductsForAssignment(a: AuthRoleAssignment): string[] {
  const fromRole = ticketProductScopesForRoles([a.role]);
  const seat = String(a.productScope ?? '').trim().toLowerCase();
  const narrowed =
    !seat || seat === SCOPE_ANY || seat === 'global'
      ? fromRole
      : fromRole.filter((p) => p === seat);
  return narrowed.filter((p) => p === CS_PRODUCT);
}

/**
 * Build CS scope from AuthUser (preferred) or a bare role list.
 * Structured seats whose role the principal does not hold are ignored.
 * Empty enforceable tuples ⇒ fail closed (no markets / no rows).
 */
export function csScopeFor(
  principal: CsPrincipal,
  env: NodeJS.ProcessEnv = process.env,
  explicitAssignments?: readonly AuthRoleAssignment[] | null,
): CsScope {
  const roles = rolesOf(principal);
  const assignments = explicitAssignments?.length ? explicitAssignments : assignmentsOf(principal);
  let tuples: ScopeTuple[];
  let source: CsScope['source'];

  if (assignments.length) {
    const deployment = deploymentSupportedMarkets(env);
    tuples = buildScopeTuples(assignments, {
      heldRoles: roles,
      products: csProductsForAssignment,
      countries: (a) => ticketMarketsForAssignment(a, deployment),
    });
    source = 'assignments';
    tuples = tuples.filter((t) => (t.product?.length ?? 1) > 0 && (t.country?.length ?? 1) > 0);
    if (!tuples.length) return { markets: [], tuples: [], source };
  } else {
    tuples = [...new Set(roles)]
      .filter((role) => ticketProductScopesForRoles([role]).includes(CS_PRODUCT))
      .map((role) => ({
        role,
        product: [CS_PRODUCT],
        country: allowedMarketsForRoles([role], env),
        organization: null,
        tenant: null,
        source: 'legacy-role' as const,
      }));
    source = 'legacy-roles';
    tuples = tuples.filter((t) => (t.country?.length ?? 1) > 0);
    if (!tuples.length) return { markets: [], tuples: [], source };
  }

  const markets = scopeDimensionUnion(tuples, 'country') ?? deploymentSupportedMarkets(env);
  return { markets, tuples, source };
}

/** True when ONE tuple covers the CS organisation row (product + market + org + tenant). */
export function assertCsOrgInScope(scope: CsScope, row: CsOrgScopeRow): boolean {
  return matchScopeTuple(scope.tuples, CS_SCOPE_FIELDS, row) !== null;
}

/** Convenience for service facts: market + orgRef + optional canonical organization id. */
export function csOrgRowInScope(
  scope: CsScope,
  org: { orgRef: string; market: string; canonicalOrgId?: string | null },
): boolean {
  return assertCsOrgInScope(scope, {
    productScope: CS_PRODUCT,
    market: org.market,
    organizationId: org.canonicalOrgId ?? null,
    tenantId: org.orgRef,
  });
}

/**
 * Assignee / owner eligibility for one organisation: product × country × org × tenant × vertical
 * on ONE tuple. Vertical is matched against the org product (DENTAL / LAB / …).
 */
export function csAssigneeOrgInScope(
  scope: CsScope,
  org: { orgRef: string; market: string; canonicalOrgId?: string | null; product?: string | null },
): boolean {
  return matchScopeTuple(scope.tuples, CS_ASSIGNEE_SCOPE_FIELDS, {
    productScope: CS_PRODUCT,
    market: org.market,
    organizationId: org.canonicalOrgId ?? null,
    tenantId: org.orgRef,
    vertical: org.product ? String(org.product).trim().toLowerCase() : '',
  }) !== null;
}
