/**
 * R10-03 — CMS resource ABAC (assignment-preserving).
 *
 * Surface/role gates (CMS-10) stay authoritative for workspace isolation. This module adds
 * product × country/market × content-type × locale × resource × action checks so that:
 * - One eligible assignment covers the entire operation (no seat A perms × seat B markets).
 * - Omitted client market/locale/type filters never broaden past the seat allow-list.
 * - Egypt editors cannot read/modify SA/UAE (or any out-of-seat) content.
 *
 * Locale / content-type map onto SEC-01 `resourceType` values (`cms.locale.*`, `cms.type.*`).
 * Pure helpers only — no Nest, no Prisma.
 */
import type { AuthRoleAssignment, AuthUser } from '../common/auth';
import { evaluateAbacAccess } from '../common/abac-dimensions';
import {
  SCOPE_ANY,
  buildScopeTuples,
  isAssignmentEffective,
  narrowScopeTuples,
  scopeDimensionUnion,
  scopeTuplesWhere,
  type ScopeFieldMap,
  type ScopeTuple,
} from '../common/assignment-scoped-query';
import { allowedMarketsForRoles, deploymentSupportedMarkets } from './control-center-p12';
import {
  CMS_LOCALES,
  CMS_SURFACE_ACCESS,
  cmsCapabilities,
  type CmsCapabilities,
  type CmsLocale,
  type CmsSurface,
  workspaceForCmsSurface,
} from './control-center-cms-publish';

/** Virtual product column on CMS rows (surface → workspace product). */
export const CMS_DOC_SCOPE_FIELDS: ScopeFieldMap = {
  product: 'productScope',
  country: 'market',
  resourceType: 'contentTypeKey',
};

export type CmsScope = {
  markets: string[];
  tuples: ScopeTuple[];
  source: 'assignments' | 'legacy-roles';
};

export type CmsResourceAction = keyof CmsCapabilities;

export type CmsAccessDecision =
  | { ok: true; matched?: AuthRoleAssignment; markets: string[] }
  | { ok: false; reason: string; detail: string; markets: string[] };

type CmsPrincipalObject = { roles: readonly string[]; assignments?: readonly AuthRoleAssignment[] | null };
type CmsPrincipal = readonly string[] | CmsPrincipalObject | Pick<AuthUser, 'roles' | 'assignments'>;

function isPrincipalObject(principal: CmsPrincipal): principal is CmsPrincipalObject {
  return typeof principal === 'object' && principal !== null && !Array.isArray(principal) && 'roles' in principal;
}

function rolesOf(principal: CmsPrincipal): readonly string[] {
  return isPrincipalObject(principal) ? principal.roles : principal;
}

function assignmentsOf(principal: CmsPrincipal): readonly AuthRoleAssignment[] {
  if (!isPrincipalObject(principal)) return [];
  return principal.assignments?.length ? principal.assignments : [];
}

/** Structured seats are attached. An empty list is not a legacy flat-role token. */
function attachedAssignments(principal: CmsPrincipal): readonly AuthRoleAssignment[] | null {
  if (!isPrincipalObject(principal) || principal.assignments == null) return null;
  return principal.assignments;
}

/** Control Center product workspace for a CMS surface. */
export function cmsProductForSurface(surface: CmsSurface): 'marketplace' | 'business' | 'global' {
  return workspaceForCmsSurface(surface);
}

/** SEC-01 resourceType encoding for a CMS locale. */
export function cmsLocaleResourceType(locale: string): string {
  return `cms.locale.${String(locale).trim().toLowerCase()}`;
}

/** SEC-01 resourceType encoding for a CMS content type. */
export function cmsContentTypeResourceType(type: string): string {
  return `cms.type.${String(type).trim().toUpperCase()}`;
}

/** Surfaces a role may touch for the given capability (CMS-10 matrix). */
export function cmsSurfacesForRole(role: string, need: CmsResourceAction = 'read'): CmsSurface[] {
  return (Object.keys(CMS_SURFACE_ACCESS) as CmsSurface[]).filter((s) =>
    (CMS_SURFACE_ACCESS[s][need] as readonly string[]).includes(role),
  );
}

/**
 * One effective assignment must carry the CMS surface role and product.
 * A marketing seat in SA plus a support seat in EG cannot edit marketplace EG content.
 */
export function cmsPrincipalCanAccessSurface(
  principal: CmsPrincipal,
  surface: CmsSurface,
  need: CmsResourceAction,
  now: Date = new Date(),
): boolean {
  const attached = attachedAssignments(principal);
  if (!attached) {
    return (CMS_SURFACE_ACCESS[surface][need] as readonly string[]).some((role) => rolesOf(principal).includes(role));
  }
  return attached.some((a) => {
    if (!isAssignmentEffective(a, now)) return false;
    if (!cmsSurfacesForRole(a.role, need).includes(surface)) return false;
    return productsForAssignment(a, need).includes(cmsProductForSurface(surface));
  });
}

/** CMS capabilities from the same assignments that may touch a surface. Legacy tokens keep flat roles. */
export function cmsPrincipalCapabilities(principal: CmsPrincipal, now: Date = new Date()): CmsCapabilities {
  const attached = attachedAssignments(principal);
  if (!attached) return cmsCapabilities(rolesOf(principal));
  const surfaces: CmsSurface[] = ['marketplace', 'business', 'shared'];
  return {
    read: surfaces.some((s) => cmsPrincipalCanAccessSurface(principal, s, 'read', now)),
    write: surfaces.some((s) => cmsPrincipalCanAccessSurface(principal, s, 'write', now)),
    approve: surfaces.some((s) => cmsPrincipalCanAccessSurface(principal, s, 'approve', now)),
  };
}

export function cmsPrincipalSurfaces(
  principal: CmsPrincipal,
  need: CmsResourceAction = 'read',
  now: Date = new Date(),
): CmsSurface[] {
  return (['marketplace', 'business', 'shared'] as CmsSurface[]).filter((s) =>
    cmsPrincipalCanAccessSurface(principal, s, need, now),
  );
}

function productsForAssignment(a: AuthRoleAssignment, need: CmsResourceAction): string[] {
  const surfaces = cmsSurfacesForRole(a.role, need);
  const products = [...new Set(surfaces.map(cmsProductForSurface))];
  const seat = String(a.productScope ?? '').trim().toLowerCase();
  if (!seat || seat === SCOPE_ANY || a.source === 'legacy') return products;
  if (seat === 'global') return products.filter((p) => p === 'global' || products.includes(p));
  return products.filter((p) => p === seat || (seat === 'marketplace' && p === 'global' && products.includes('global'))
    || (seat === 'business' && p === 'global' && products.includes('global')));
}

function marketsForAssignment(a: AuthRoleAssignment, deployment: readonly string[]): string[] {
  const list = (a.countries ?? []).map((c) => String(c).trim().toUpperCase()).filter(Boolean);
  if (!list.length) return [];
  if (list.includes(SCOPE_ANY)) return [...deployment];
  return list.filter((c) => deployment.includes(c));
}

/**
 * Assignment-preserving CMS scope. Structured seats stay product-bound; legacy-absent
 * flat roles keep Egypt-only department markets via allowedMarketsForRoles.
 */
export function cmsScopeFor(
  principal: CmsPrincipal,
  opts: { need?: CmsResourceAction; env?: NodeJS.ProcessEnv; now?: Date } = {},
): CmsScope {
  const need = opts.need ?? 'read';
  const roles = rolesOf(principal);
  const assignments = assignmentsOf(principal);
  const deployment = deploymentSupportedMarkets(opts.env);

  if (assignments.length) {
    const tuples = buildScopeTuples(assignments, {
      heldRoles: roles,
      products: (a) => productsForAssignment(a, need),
      countries: (a) => marketsForAssignment(a, deployment),
    }).filter((t) => (t.product?.length ?? 1) > 0 && (t.country?.length ?? 1) > 0);
    if (!tuples.length) return { markets: [], tuples: [], source: 'assignments' };
    return {
      source: 'assignments',
      markets: scopeDimensionUnion(tuples, 'country') ?? [],
      tuples,
    };
  }

  // Legacy flat roles (no AuthUser.assignments attached — tests / internal callers).
  const tuples: ScopeTuple[] = [];
  for (const role of new Set(roles)) {
    const surfaces = cmsSurfacesForRole(role, need);
    if (!surfaces.length) continue;
    const products = [...new Set(surfaces.map(cmsProductForSurface))];
    const markets = allowedMarketsForRoles([role], opts.env);
    if (!markets.length || !products.length) continue;
    tuples.push({
      role,
      product: products,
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

/**
 * Resolve markets for a CMS list/count/search/export.
 * - Base = seat allow-list (empty ⇒ fail closed).
 * - Optional requested market may only *narrow*; outside allow-list ⇒ empty (never fall back).
 * - Optional surface binds products so Marketplace×EG + Business×SA never cross-multiply.
 */
export function resolveCmsMarkets(opts: {
  principal: CmsPrincipal;
  need?: CmsResourceAction;
  surface?: CmsSurface;
  requestedMarket?: string | undefined;
  env?: NodeJS.ProcessEnv;
}): string[] {
  let { tuples, markets } = cmsScopeFor(opts.principal, { need: opts.need, env: opts.env });
  if (opts.surface) {
    const product = cmsProductForSurface(opts.surface);
    tuples = tuples.filter((t) => !t.product?.length || t.product.includes(product) || t.product.includes(SCOPE_ANY));
    markets = scopeDimensionUnion(tuples, 'country') ?? [];
  }
  if (!markets.length) return [];
  const requested = opts.requestedMarket == null ? '' : String(opts.requestedMarket).trim();
  if (!requested) return markets;
  const narrowed = narrowScopeTuples(tuples, 'country', requested);
  return scopeDimensionUnion(narrowed, 'country') ?? [];
}

/** Prisma `where` fragment: OR of complete (productScope × market) tuples. Empty ⇒ match nothing. */
export function cmsDocumentScopeWhere(
  scope: CmsScope,
  opts: { surface?: CmsSurface; contentType?: string } = {},
): Record<string, unknown> {
  let tuples = scope.tuples;
  if (opts.surface) {
    const product = cmsProductForSurface(opts.surface);
    tuples = tuples.filter((t) => !t.product?.length || t.product.includes(product) || t.product.includes(SCOPE_ANY));
  }
  if (opts.contentType) {
    const key = cmsContentTypeResourceType(opts.contentType);
    tuples = tuples.filter((t) => {
      if (!t.resourceType?.length) return true;
      return t.resourceType.includes(key) || t.resourceType.includes(SCOPE_ANY)
        || t.resourceType.some((r) => r.toUpperCase() === opts.contentType!.toUpperCase());
    });
  }
  if (!tuples.length) return { id: '__none__' };

  // Project product → surface values for the document table (no productScope column).
  const ors: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const t of tuples) {
    const products = t.product?.length ? t.product : [SCOPE_ANY];
    const countries = t.country?.length ? t.country : null;
    const surfaces = surfacesForProducts(products);
    if (!surfaces.length) continue;
    const w: Record<string, unknown> = { surface: { in: surfaces } };
    if (countries) w.market = { in: [...countries] };
    if (opts.contentType) w.type = opts.contentType.toUpperCase();
    const key = JSON.stringify(w);
    if (seen.has(key)) continue;
    seen.add(key);
    ors.push(w);
  }
  return ors.length ? { OR: ors } : { id: '__none__' };
}

function surfacesForProducts(products: readonly string[]): CmsSurface[] {
  const out = new Set<CmsSurface>();
  for (const p of products) {
    const n = String(p).trim().toLowerCase();
    if (n === SCOPE_ANY) {
      out.add('marketplace');
      out.add('business');
      out.add('shared');
      continue;
    }
    if (n === 'marketplace') out.add('marketplace');
    else if (n === 'business') out.add('business');
    else if (n === 'global') out.add('shared');
  }
  return [...out];
}

/**
 * Action auth for one CMS document / staging row.
 * ONE assignment must cover product + country + (optional) content type + every locale touched.
 */
export function assertCmsResourceAccess(opts: {
  principal: CmsPrincipal;
  surface: CmsSurface;
  market: string;
  contentType?: string;
  locales?: readonly string[];
  resourceId?: string;
  need?: CmsResourceAction;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): CmsAccessDecision {
  const need = opts.need ?? 'read';
  const roles = rolesOf(opts.principal);
  const product = cmsProductForSurface(opts.surface);
  const market = String(opts.market ?? '').trim().toUpperCase();
  const scope = cmsScopeFor(opts.principal, { need, now: opts.now, env: opts.env });

  if (!market || !/^[A-Z]{2}$/.test(market)) {
    return { ok: false, reason: 'COUNTRY_MISMATCH', detail: 'CMS market must be an ISO country code', markets: scope.markets };
  }

  // Surface role must sit on one effective assignment (CMS-10 + R11-02). Flat role union is legacy-only.
  if (!cmsPrincipalCanAccessSurface(opts.principal, opts.surface, need, opts.now ?? new Date())) {
    return { ok: false, reason: 'FORBIDDEN_SURFACE', detail: `CMS ${need} denied for surface ${opts.surface}`, markets: scope.markets };
  }

  const locales = (opts.locales ?? []).map((l) => String(l).trim().toLowerCase()).filter(Boolean);
  for (const loc of locales) {
    if (!(CMS_LOCALES as readonly string[]).includes(loc as CmsLocale)) {
      return { ok: false, reason: 'LOCALE_DENIED', detail: `locale ${loc} is not a CMS locale`, markets: scope.markets };
    }
  }

  // Prefer structured / attached seats via evaluateAbacAccess (assignment-preserving).
  const attached = attachedAssignments(opts.principal);
  const seats = attached
    ? attached.filter((a) => cmsSurfacesForRole(a.role, need).includes(opts.surface))
    : roles.map((role): AuthRoleAssignment => ({
      role,
      productScope: '*',
      countries: allowedMarketsForRoles([role], opts.env),
      verticals: ['*'],
      status: 'ACTIVE',
      source: 'legacy',
    }));
  if (attached && !seats.length) {
    return { ok: false, reason: 'FORBIDDEN_SURFACE', detail: `CMS ${need} denied for surface ${opts.surface}`, markets: scope.markets };
  }

  const baseCtx = {
    product,
    country: market,
    resourceId: opts.resourceId ?? undefined,
    now: opts.now,
  };

  const isLocaleResourceType = (x: string) => {
    const n = String(x).trim().toLowerCase();
    return n.startsWith('cms.locale.') || n.startsWith('locale:') || (CMS_LOCALES as readonly string[]).includes(n as CmsLocale);
  };
  const isTypeResourceType = (x: string) => String(x).trim().toLowerCase().startsWith('cms.type.');

  // Product × country first (no resourceType) so locale-only / type-only resourceTypes seats still match.
  const baseDecision = evaluateAbacAccess(seats, baseCtx);
  if (!baseDecision.allowed || !baseDecision.matched) {
    return {
      ok: false,
      reason: baseDecision.reason ?? 'NO_MATCHING_ASSIGNMENT',
      detail: baseDecision.detail ?? 'no single assignment covers CMS product×market',
      markets: scope.markets,
    };
  }
  const matched = baseDecision.matched;
  const restrictedTypes = matched.resourceTypes?.length
    && !matched.resourceTypes.some((x) => x === SCOPE_ANY)
    ? matched.resourceTypes
    : null;

  if (restrictedTypes && opts.contentType) {
    const typeKeys = restrictedTypes.filter(isTypeResourceType);
    if (typeKeys.length) {
      const want = cmsContentTypeResourceType(opts.contentType);
      const ok = typeKeys.some((x) => {
        const n = String(x).trim().toLowerCase();
        return n === want.toLowerCase() || n === String(opts.contentType).toLowerCase();
      });
      if (!ok) {
        return {
          ok: false,
          reason: 'NO_MATCHING_ASSIGNMENT',
          detail: `content type ${opts.contentType} not on the matched CMS assignment`,
          markets: scope.markets,
        };
      }
    }
  }

  if (locales.length && restrictedTypes) {
    const localeKeys = restrictedTypes.filter(isLocaleResourceType);
    if (localeKeys.length) {
      for (const loc of locales) {
        const want = cmsLocaleResourceType(loc);
        const ok = localeKeys.some((x) => {
          const n = String(x).trim().toLowerCase();
          return n === want || n === `locale:${loc}` || n === loc;
        });
        if (!ok) {
          return {
            ok: false,
            reason: 'LOCALE_DENIED',
            detail: `locale ${loc} not on the matched CMS assignment`,
            markets: scope.markets,
          };
        }
      }
    }
  }

  return { ok: true, matched, markets: scope.markets };
}

/** Staging / export post-filter: drop rows outside complete tuples (defence in depth). */
export function filterCmsRowsByScope<T extends { surface: string; market: string; type?: string }>(
  scope: CmsScope,
  rows: readonly T[],
): T[] {
  if (!scope.tuples.length) return [];
  return rows.filter((row) => {
    const product = cmsProductForSurface(row.surface as CmsSurface);
    const contentTypeKey = row.type ? cmsContentTypeResourceType(row.type) : undefined;
    return scope.tuples.some((t) => {
      if (t.product?.length && !t.product.includes(product) && !t.product.includes(SCOPE_ANY)) return false;
      if (t.country?.length && !t.country.includes(String(row.market).toUpperCase())) return false;
      if (t.resourceType?.length && contentTypeKey) {
        const ok = t.resourceType.includes(contentTypeKey)
          || t.resourceType.includes(SCOPE_ANY)
          || t.resourceType.some((r) => r.toUpperCase() === String(row.type).toUpperCase());
        if (!ok) return false;
      }
      return true;
    });
  });
}

/** Exported for fitness / unit tests — Prisma OR builder stays shared. */
export function cmsScopeTuplesWhere(tuples: readonly ScopeTuple[]): { OR: Record<string, unknown>[] } {
  return scopeTuplesWhere(tuples, CMS_DOC_SCOPE_FIELDS);
}
