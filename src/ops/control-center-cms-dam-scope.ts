/**
 * R11-02 — CMS DAM resource ABAC (assignment-preserving).
 *
 * Surface/role gates (CMS-10) stay the coarse product isolation. This module adds
 * product × country/market × resource × action checks so that:
 * - One eligible assignment covers the whole DAM operation (no seat A products × seat B markets).
 * - Omitted client market/product filters never broaden past the seat allow-list.
 * - Egypt editors cannot read/modify SA/UAE (or any out-of-seat) assets.
 *
 * Reuses CMS surface→product mapping and CMS-10 matrices; DAM rows store `product` (not surface).
 * Pure helpers only — no Nest, no Prisma. Does not replace the malware scanner (R11-03).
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
  CMS_DAM_PRODUCTS,
  damProductToSurface,
  type CmsDamProduct,
} from './control-center-cms-dam';
import {
  CMS_SURFACE_ACCESS,
  cmsCanAccessSurface,
  type CmsCapabilities,
  type CmsSurface,
} from './control-center-cms-publish';
import { cmsProductForSurface } from './control-center-cms-scope';

/** Prisma / row columns on CmsDamAsset. */
export const DAM_ASSET_SCOPE_FIELDS: ScopeFieldMap = {
  product: 'product',
  country: 'market',
};

export type DamResourceAction = keyof CmsCapabilities;

export type DamScope = {
  markets: string[];
  products: CmsDamProduct[];
  tuples: ScopeTuple[];
  source: 'assignments' | 'legacy-roles';
};

export type DamAccessDecision =
  | { ok: true; matched?: AuthRoleAssignment; markets: string[]; products: CmsDamProduct[] }
  | { ok: false; reason: string; detail: string; markets: string[]; products: CmsDamProduct[] };

type DamPrincipalObject = { roles: readonly string[]; assignments?: readonly AuthRoleAssignment[] | null };
type DamPrincipal = readonly string[] | DamPrincipalObject | Pick<AuthUser, 'roles' | 'assignments'>;

function isPrincipalObject(principal: DamPrincipal): principal is DamPrincipalObject {
  return typeof principal === 'object' && principal !== null && !Array.isArray(principal) && 'roles' in principal;
}

function rolesOf(principal: DamPrincipal): readonly string[] {
  return isPrincipalObject(principal) ? principal.roles : principal;
}

function assignmentsOf(principal: DamPrincipal): readonly AuthRoleAssignment[] {
  if (!isPrincipalObject(principal)) return [];
  return principal.assignments?.length ? principal.assignments : [];
}

/** Control Center product workspace for a DAM product column. */
export function damAbacProduct(product: CmsDamProduct): 'marketplace' | 'business' | 'global' {
  return cmsProductForSurface(damProductToSurface(product));
}

function productsForAssignment(a: AuthRoleAssignment, need: DamResourceAction): string[] {
  const products = (CMS_DAM_PRODUCTS as readonly CmsDamProduct[]).filter((p) =>
    cmsCanAccessSurface([a.role], damProductToSurface(p), need),
  );
  const mapped = [...new Set(products.map(damAbacProduct))];
  const seat = String(a.productScope ?? '').trim().toLowerCase();
  if (!seat || seat === SCOPE_ANY || a.source === 'legacy') return mapped;
  if (seat === 'global') return mapped.filter((p) => p === 'global' || mapped.includes(p));
  return mapped.filter(
    (p) =>
      p === seat
      || (seat === 'marketplace' && p === 'global' && mapped.includes('global'))
      || (seat === 'business' && p === 'global' && mapped.includes('global')),
  );
}

function marketsForAssignment(a: AuthRoleAssignment, deployment: readonly string[]): string[] {
  const list = (a.countries ?? []).map((c) => String(c).trim().toUpperCase()).filter(Boolean);
  if (!list.length) return [];
  if (list.includes(SCOPE_ANY)) return [...deployment];
  return list.filter((c) => deployment.includes(c));
}

function damProductsFromTuples(tuples: readonly ScopeTuple[], need: DamResourceAction, roles: readonly string[]): CmsDamProduct[] {
  const out = new Set<CmsDamProduct>();
  for (const t of tuples) {
    const products = t.product?.length ? t.product : [SCOPE_ANY];
    for (const raw of products) {
      const n = String(raw).trim().toLowerCase();
      for (const p of CMS_DAM_PRODUCTS) {
        const abac = damAbacProduct(p);
        const matches =
          n === SCOPE_ANY
          || n === abac
          || (n === 'global' && abac === 'global')
          || n === p;
        if (!matches) continue;
        if (!roles.some((r) => cmsCanAccessSurface([r], damProductToSurface(p), need))) continue;
        out.add(p);
      }
    }
  }
  return [...out];
}

/** Assignment-preserving DAM scope (product × market). */
export function damScopeFor(
  principal: DamPrincipal,
  opts: { need?: DamResourceAction; env?: NodeJS.ProcessEnv; now?: Date } = {},
): DamScope {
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
    if (!tuples.length) return { markets: [], products: [], tuples: [], source: 'assignments' };
    return {
      source: 'assignments',
      markets: scopeDimensionUnion(tuples, 'country') ?? [],
      products: damProductsFromTuples(tuples, need, roles),
      tuples,
    };
  }

  const tuples: ScopeTuple[] = [];
  for (const role of new Set(roles)) {
    const products = (CMS_DAM_PRODUCTS as readonly CmsDamProduct[])
      .filter((p) => cmsCanAccessSurface([role], damProductToSurface(p), need))
      .map(damAbacProduct);
    const unique = [...new Set(products)];
    const markets = allowedMarketsForRoles([role], opts.env);
    if (!markets.length || !unique.length) continue;
    tuples.push({
      role,
      product: unique,
      country: markets,
      organization: null,
      tenant: null,
      resourceType: null,
      source: 'legacy-role',
    });
  }
  if (!tuples.length) return { markets: [], products: [], tuples: [], source: 'legacy-roles' };
  return {
    source: 'legacy-roles',
    markets: scopeDimensionUnion(tuples, 'country') ?? [],
    products: damProductsFromTuples(tuples, need, roles),
    tuples,
  };
}

/**
 * Resolve markets for DAM list/count/search/download.
 * Requested market may only narrow; outside allow-list ⇒ empty (fail closed).
 */
export function resolveDamMarkets(opts: {
  principal: DamPrincipal;
  need?: DamResourceAction;
  product?: CmsDamProduct;
  requestedMarket?: string | undefined;
  env?: NodeJS.ProcessEnv;
}): string[] {
  let { tuples, markets } = damScopeFor(opts.principal, { need: opts.need, env: opts.env });
  if (opts.product) {
    const product = damAbacProduct(opts.product);
    tuples = tuples.filter((t) => !t.product?.length || t.product.includes(product) || t.product.includes(SCOPE_ANY));
    markets = scopeDimensionUnion(tuples, 'country') ?? [];
  }
  if (!markets.length) return [];
  const requested = opts.requestedMarket == null ? '' : String(opts.requestedMarket).trim();
  if (!requested) return markets;
  const narrowed = narrowScopeTuples(tuples, 'country', requested);
  return scopeDimensionUnion(narrowed, 'country') ?? [];
}

/** Resolve DAM products the seat may touch (CMS-10 ∩ assignment product). */
export function resolveDamProducts(opts: {
  principal: DamPrincipal;
  need?: DamResourceAction;
  requestedProduct?: string | undefined;
  env?: NodeJS.ProcessEnv;
}): CmsDamProduct[] {
  const scope = damScopeFor(opts.principal, { need: opts.need, env: opts.env });
  if (!scope.products.length) return [];
  const requested = opts.requestedProduct == null ? '' : String(opts.requestedProduct).trim().toLowerCase();
  if (!requested) return scope.products;
  if (!(CMS_DAM_PRODUCTS as readonly string[]).includes(requested)) return [];
  return scope.products.includes(requested as CmsDamProduct) ? [requested as CmsDamProduct] : [];
}

/** Prisma `where`: OR of complete (product × market) tuples. Empty ⇒ match nothing. */
export function damAssetScopeWhere(
  scope: DamScope,
  opts: { product?: CmsDamProduct; markets?: readonly string[] } = {},
): Record<string, unknown> {
  let tuples = scope.tuples;
  if (opts.product) {
    const product = damAbacProduct(opts.product);
    tuples = tuples.filter((t) => !t.product?.length || t.product.includes(product) || t.product.includes(SCOPE_ANY));
  }
  if (opts.markets?.length) {
    const allow = new Set(opts.markets.map((m) => m.toUpperCase()));
    tuples = tuples
      .map((t) => {
        if (!t.country?.length) return { ...t, country: [...allow] };
        const country = t.country.filter((c) => allow.has(c));
        return { ...t, country };
      })
      .filter((t) => (t.country?.length ?? 0) > 0);
  }
  if (!tuples.length) return { id: '__none__' };

  // Project ABAC product → DAM product column values.
  const ors: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const t of tuples) {
    const products = t.product?.length ? t.product : [SCOPE_ANY];
    const countries = t.country?.length ? t.country : null;
    const damProducts: string[] = [];
    for (const raw of products) {
      const n = String(raw).trim().toLowerCase();
      for (const p of CMS_DAM_PRODUCTS) {
        const abac = damAbacProduct(p);
        if (n === SCOPE_ANY || n === abac || n === p || (n === 'global' && abac === 'global')) {
          if (!damProducts.includes(p)) damProducts.push(p);
        }
      }
    }
    if (!damProducts.length) continue;
    const w: Record<string, unknown> = { product: { in: damProducts } };
    if (countries) w.market = { in: [...countries] };
    const key = JSON.stringify(w);
    if (seen.has(key)) continue;
    seen.add(key);
    ors.push(w);
  }
  return ors.length ? { OR: ors } : { id: '__none__' };
}

/**
 * Action auth for one DAM asset / upload target.
 * ONE assignment must cover product + country (+ optional resource id).
 */
export function assertDamResourceAccess(opts: {
  principal: DamPrincipal;
  product: string;
  market: string;
  resourceId?: string;
  need?: DamResourceAction;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): DamAccessDecision {
  const need = opts.need ?? 'read';
  const roles = rolesOf(opts.principal);
  const assignments = assignmentsOf(opts.principal);
  const productRaw = String(opts.product ?? '').trim().toLowerCase();
  const market = String(opts.market ?? '').trim().toUpperCase();
  const scope = damScopeFor(opts.principal, { need, now: opts.now, env: opts.env });

  if (!(CMS_DAM_PRODUCTS as readonly string[]).includes(productRaw)) {
    return {
      ok: false,
      reason: 'INVALID_PRODUCT',
      detail: `DAM product must be one of ${CMS_DAM_PRODUCTS.join(', ')}`,
      markets: scope.markets,
      products: scope.products,
    };
  }
  const product = productRaw as CmsDamProduct;
  const surface = damProductToSurface(product) as CmsSurface;

  if (!market || !/^[A-Z]{2}$/.test(market)) {
    return {
      ok: false,
      reason: 'COUNTRY_MISMATCH',
      detail: 'DAM market must be an ISO country code',
      markets: scope.markets,
      products: scope.products,
    };
  }

  const surfaceRoles = CMS_SURFACE_ACCESS[surface][need];
  if (!roles.some((r) => (surfaceRoles as readonly string[]).includes(r))) {
    return {
      ok: false,
      reason: 'FORBIDDEN_SURFACE',
      detail: `CMS DAM ${need} denied for product ${product}`,
      markets: scope.markets,
      products: scope.products,
    };
  }

  if (!scope.tuples.length || !scope.markets.length) {
    return {
      ok: false,
      reason: 'FORBIDDEN_SCOPE',
      detail: 'no DAM assignment covers product × market',
      markets: scope.markets,
      products: scope.products,
    };
  }

  if (!scope.markets.includes(market) || !scope.products.includes(product)) {
    return {
      ok: false,
      reason: 'FORBIDDEN_SCOPE',
      detail: `DAM ${product}/${market} is outside assignment scope`,
      markets: scope.markets,
      products: scope.products,
    };
  }

  const seats = assignments.length
    ? assignments
    : roles.map((role): AuthRoleAssignment => ({
      role,
      productScope: '*',
      countries: allowedMarketsForRoles([role], opts.env),
      verticals: ['*'],
      status: 'ACTIVE',
      source: 'legacy',
    }));

  const decision = evaluateAbacAccess(seats, {
    product: damAbacProduct(product),
    country: market,
    resourceType: 'cms.dam.asset',
    resourceId: opts.resourceId ?? undefined,
    now: opts.now,
  });

  if (!decision.allowed) {
    return {
      ok: false,
      reason: decision.reason ?? 'NO_MATCHING_ASSIGNMENT',
      detail: decision.detail ?? 'no single assignment covers DAM product×market',
      markets: scope.markets,
      products: scope.products,
    };
  }

  return {
    ok: true,
    matched: decision.matched,
    markets: scope.markets,
    products: scope.products,
  };
}

/** Exported for fitness / unit tests. */
export function damScopeTuplesWhere(tuples: readonly ScopeTuple[]): { OR: Record<string, unknown>[] } {
  return scopeTuplesWhere(tuples, DAM_ASSET_SCOPE_FIELDS);
}
