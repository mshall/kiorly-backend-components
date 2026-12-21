/**
 * R10-04 — Commercial Management resource ABAC (assignment-preserving).
 *
 * Replaces flat `comCapabilities(u.roles)` as the *sole* authority on commercial façades.
 * Role allow-lists remain a coarse gate; product / vertical / country / market / org / package /
 * plan / price / discount / subscription / action must sit on ONE eligible Business assignment.
 *
 * - Invalid product filter ⇒ reject (never unrestricted).
 * - Default market `EG` must not imply authorization — callers still pass EG as a default
 *   query value, but access is evaluated against seats (EG-only seats pass; SA-only seats deny).
 * - Radiology + Nursing are first-class commercial history/selection products when the catalogue
 *   already knows them (alongside Clinic / Pharmacy / Lab / Dental).
 *
 * Pure helpers — no Nest, no Prisma. Maker-checker / MFA / audit stay in domain services.
 */
import type { AuthRoleAssignment, AuthUser } from '../common/auth';
import { evaluateAbacAccess } from '../common/abac-dimensions';
import {
  SCOPE_ANY,
  buildScopeTuples,
  isAssignmentEffective,
  narrowScopeTuples,
  scopeDimensionUnion,
  type ScopeTuple,
} from '../common/assignment-scoped-query';
import { allowedMarketsForRoles, deploymentSupportedMarkets } from './control-center-p12';
import {
  COM_READ_ROLES,
  COM_WRITE_ROLES,
  comCapabilities,
  denyMarketplaceCommercialMutation,
} from './control-center-commercial-management';

/** Business workspace product for Commercial Management. */
export const COM_PRODUCT = 'business' as const;

/**
 * Commercial vertical / package codes accepted on change-history and selection façades.
 * Includes Radiology + Nursing where the public catalogue already lists them
 * (`COMMERCIAL_PRODUCTS` in site-plans/commercial-selection).
 */
export const COM_HISTORY_PRODUCTS = [
  'CLINIC',
  'PHARMACY',
  'LAB',
  'DENTAL',
  'RADIOLOGY',
  'NURSE',
] as const;
export type ComHistoryProduct = (typeof COM_HISTORY_PRODUCTS)[number];

/** Map history product → Control Center vertical code for ABAC. */
export const COM_PRODUCT_VERTICAL: Record<ComHistoryProduct, string> = {
  CLINIC: 'clinic',
  PHARMACY: 'pharmacy',
  LAB: 'lab',
  DENTAL: 'dental',
  RADIOLOGY: 'radiology',
  NURSE: 'nurse',
};

export type ComResourceAction = 'read' | 'propose' | 'approve';

export type ComScope = {
  markets: string[];
  tuples: ScopeTuple[];
  source: 'assignments' | 'legacy-roles';
};

export type ComAccessDecision =
  | { ok: true; matched?: AuthRoleAssignment; markets: string[]; capabilities: ReturnType<typeof comCapabilities> }
  | { ok: false; reason: string; detail: string; markets: string[] };

type ComPrincipalObject = { roles: readonly string[]; assignments?: readonly AuthRoleAssignment[] | null };
type ComPrincipal = readonly string[] | ComPrincipalObject | Pick<AuthUser, 'roles' | 'assignments'>;

function isPrincipalObject(principal: ComPrincipal): principal is ComPrincipalObject {
  return typeof principal === 'object' && principal !== null && !Array.isArray(principal) && 'roles' in principal;
}

function rolesOf(principal: ComPrincipal): readonly string[] {
  return isPrincipalObject(principal) ? principal.roles : principal;
}

function assignmentsOf(principal: ComPrincipal): readonly AuthRoleAssignment[] {
  if (!isPrincipalObject(principal)) return [];
  return principal.assignments?.length ? principal.assignments : [];
}

function attachedAssignments(principal: ComPrincipal): readonly AuthRoleAssignment[] | null {
  if (!isPrincipalObject(principal) || principal.assignments == null) return null;
  return principal.assignments;
}

/** Roles that independently authorize this commercial action. Attached seats ignore the flat role union. */
export function comActionRoles(
  principal: ComPrincipal,
  action: ComResourceAction,
  now: Date = new Date(),
): string[] {
  const attached = attachedAssignments(principal);
  if (!attached) return [...new Set(rolesOf(principal).filter((role) => roleCanCom(role, action)))];
  return [...new Set(attached.filter((a) => isAssignmentEffective(a, now) && roleCanCom(a.role, action)).map((a) => a.role))];
}

function roleCanCom(role: string, action: ComResourceAction): boolean {
  if (action === 'read') return (COM_READ_ROLES as readonly string[]).includes(role);
  if (action === 'propose') {
    if (denyMarketplaceCommercialMutation([role])) return false;
    return (COM_WRITE_ROLES as readonly string[]).includes(role);
  }
  return role === 'super_admin' || role === 'platform_owner' || role === 'pricing_publisher';
}

function marketsForAssignment(a: AuthRoleAssignment, deployment: readonly string[]): string[] {
  const list = (a.countries ?? []).map((c) => String(c).trim().toUpperCase()).filter(Boolean);
  if (!list.length) return [];
  if (list.includes(SCOPE_ANY)) return [...deployment];
  return list.filter((c) => deployment.includes(c));
}

function comProductsForAssignment(a: AuthRoleAssignment): string[] {
  const seat = String(a.productScope ?? '').trim().toLowerCase();
  if (!seat || seat === SCOPE_ANY || seat === 'global' || a.source === 'legacy') return [COM_PRODUCT];
  return seat === COM_PRODUCT ? [COM_PRODUCT] : [];
}

/** Assignment-preserving commercial scope (Business product family). */
export function comScopeFor(
  principal: ComPrincipal,
  opts: { action?: ComResourceAction; env?: NodeJS.ProcessEnv; now?: Date } = {},
): ComScope {
  const action = opts.action ?? 'read';
  const roles = rolesOf(principal);
  const assignments = assignmentsOf(principal);
  const deployment = deploymentSupportedMarkets(opts.env);

  if (assignments.length) {
    const seats = assignments.filter((a) => roleCanCom(a.role, action));
    const tuples = buildScopeTuples(seats, {
      heldRoles: roles,
      products: comProductsForAssignment,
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
    if (!roleCanCom(role, action)) continue;
    const markets = allowedMarketsForRoles([role], opts.env);
    if (!markets.length) continue;
    tuples.push({
      role,
      product: [COM_PRODUCT],
      country: markets,
      organization: null,
      tenant: null,
      vertical: null,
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
 * Resolve markets for commercial list/overview.
 * Requested market may only narrow; outside allow-list ⇒ empty (fail closed).
 * Omitted requested market ⇒ full seat allow-list (never deployment-wide expansion).
 */
export function resolveComMarkets(opts: {
  principal: ComPrincipal;
  action?: ComResourceAction;
  requestedMarket?: string | undefined;
  env?: NodeJS.ProcessEnv;
}): string[] {
  const scope = comScopeFor(opts.principal, { action: opts.action, env: opts.env });
  if (!scope.markets.length) return [];
  const requested = opts.requestedMarket == null ? '' : String(opts.requestedMarket).trim();
  if (!requested) return scope.markets;
  const narrowed = narrowScopeTuples(scope.tuples, 'country', requested);
  return scopeDimensionUnion(narrowed, 'country') ?? [];
}

/**
 * Parse `?product=` for change-history.
 * - omitted / blank ⇒ undefined (caller keeps market-scoped list; not unrestricted by product).
 * - invalid ⇒ throw-shaped result (service maps to 400 INVALID_PRODUCT — never strips to undefined).
 */
export function parseComProductFilter(raw: string | undefined | null):
  | { ok: true; product: ComHistoryProduct | undefined }
  | { ok: false; code: 'INVALID_PRODUCT'; message: string } {
  if (raw == null || String(raw).trim() === '') return { ok: true, product: undefined };
  const product = String(raw).trim().toUpperCase();
  if (!(COM_HISTORY_PRODUCTS as readonly string[]).includes(product)) {
    return {
      ok: false,
      code: 'INVALID_PRODUCT',
      message: `product must be one of ${COM_HISTORY_PRODUCTS.join(', ')}`,
    };
  }
  return { ok: true, product: product as ComHistoryProduct };
}

/**
 * Action authorization for a commercial read/mutation wrapper.
 * Default market EG is evaluated like any other country — it does not grant access by itself.
 */
export function assertComResourceAccess(opts: {
  principal: ComPrincipal;
  action: ComResourceAction;
  market?: string | null;
  product?: string | null;
  vertical?: string | null;
  organization?: string | null;
  packageKey?: string | null;
  planKey?: string | null;
  resourceType?: string | null;
  resourceId?: string | null;
  now?: Date;
  env?: NodeJS.ProcessEnv;
}): ComAccessDecision {
  const roles = rolesOf(opts.principal);
  const actionRoles = comActionRoles(opts.principal, opts.action, opts.now ?? new Date());
  const capabilityRoles = attachedAssignments(opts.principal)
    ? [...new Set([
      ...comActionRoles(opts.principal, 'read', opts.now ?? new Date()),
      ...comActionRoles(opts.principal, 'propose', opts.now ?? new Date()),
      ...comActionRoles(opts.principal, 'approve', opts.now ?? new Date()),
    ])]
    : [...roles];
  const caps = comCapabilities(capabilityRoles);
  if (opts.action === 'read' && !actionRoles.length) {
    return { ok: false, reason: 'FORBIDDEN_ROLE', detail: 'Commercial Management Center is not in your role allow-list', markets: [] };
  }
  if (opts.action === 'propose' && !actionRoles.length) {
    const denied = denyMarketplaceCommercialMutation(roles);
    return {
      ok: false,
      reason: denied?.code ?? 'FORBIDDEN_ROLE',
      detail: denied?.message ?? 'Not allowed to propose commercial changes',
      markets: [],
    };
  }
  if (opts.action === 'approve' && !actionRoles.length) {
    return { ok: false, reason: 'FORBIDDEN_ROLE', detail: 'Not allowed to approve commercial changes', markets: [] };
  }

  const scope = comScopeFor(opts.principal, { action: opts.action, now: opts.now, env: opts.env });
  if (!scope.tuples.length || !scope.markets.length) {
    return {
      ok: false,
      reason: 'FORBIDDEN_SCOPE',
      detail: 'no commercial assignment covers Business product × market',
      markets: scope.markets,
    };
  }

  const marketRaw = opts.market == null || String(opts.market).trim() === ''
    ? undefined
    : String(opts.market).trim().toUpperCase();
  // When a market is present (including defaulted EG from callers), it must be authorized.
  if (marketRaw) {
    if (!/^[A-Z]{2}$/.test(marketRaw)) {
      return { ok: false, reason: 'COUNTRY_MISMATCH', detail: 'market must be an ISO country code', markets: scope.markets };
    }
    if (!scope.markets.includes(marketRaw)) {
      return {
        ok: false,
        reason: 'FORBIDDEN_SCOPE',
        detail: `market ${marketRaw} is outside commercial assignment scope`,
        markets: scope.markets,
      };
    }
  }

  const vertical = (() => {
    if (opts.vertical) return String(opts.vertical).trim().toLowerCase();
    if (opts.product) {
      const p = String(opts.product).trim().toUpperCase();
      if ((COM_HISTORY_PRODUCTS as readonly string[]).includes(p)) {
        return COM_PRODUCT_VERTICAL[p as ComHistoryProduct];
      }
    }
    return undefined;
  })();

  // Coarse catalogue/overview (no market / vertical / resource): seat tuples already prove
  // Business × market coverage. Full evaluateAbacAccess runs when the client names dimensions
  // so omitted filters never widen past a vertical-restricted seat.
  const needsActionAuth = !!(marketRaw || vertical || opts.organization || opts.packageKey
    || opts.planKey || opts.product || opts.resourceType || opts.resourceId);
  if (!needsActionAuth) {
    return { ok: true, markets: scope.markets, capabilities: caps };
  }

  const attached = attachedAssignments(opts.principal);
  const seats = attached
    ? attached.filter((a) => roleCanCom(a.role, opts.action))
    : roles.filter((r) => roleCanCom(r, opts.action)).map((role): AuthRoleAssignment => ({
      role,
      productScope: COM_PRODUCT,
      countries: allowedMarketsForRoles([role]),
      verticals: ['*'],
      status: 'ACTIVE',
      source: 'legacy',
    }));

  const resourceType = opts.resourceType
    ?? (opts.packageKey ? `com.package.${opts.packageKey}` : undefined)
    ?? (opts.planKey ? `com.plan.${opts.planKey}` : undefined)
    ?? (opts.product ? `com.product.${String(opts.product).toUpperCase()}` : undefined);

  const decision = evaluateAbacAccess(seats, {
    product: COM_PRODUCT,
    country: marketRaw,
    vertical,
    organization: opts.organization ?? undefined,
    resourceType,
    resourceId: opts.resourceId ?? undefined,
    now: opts.now,
  });

  if (!decision.allowed) {
    return {
      ok: false,
      reason: decision.reason ?? 'NO_MATCHING_ASSIGNMENT',
      detail: decision.detail ?? 'no single assignment covers the commercial operation',
      markets: scope.markets,
    };
  }

  return { ok: true, matched: decision.matched, markets: scope.markets, capabilities: caps };
}
