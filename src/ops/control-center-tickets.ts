/**
 * Control Center support ticket isolation helpers (product + country + optional org/tenant scopes).
 * Authorization is derived from roles / structured assignments — never from client headers alone.
 *
 * CC-SUP-002: scope is a set of complete tuples (one per assignment, or one per flat role on the legacy
 * path), evaluated with `common/assignment-scoped-query`. Lists / counts / search use an OR of tuples and
 * row checks need ONE tuple covering product + market + organization + tenant together — separate seats are
 * never cross-multiplied, and a wildcard on one seat never lifts another seat's restriction.
 *
 * Seats come from `AuthUser.assignments` (R-06: Passport `kx_role_assignments`, or seats synthesized from flat
 * `kx_roles` by the guard, plus scoped JIT rows). A bare role list (no seats) becomes one tuple per role: its
 * ticket product scopes × its role-derived markets, no org/tenant restriction. Kept Nest-free so unit tests stay pure.
 */
import type { AuthRoleAssignment, AuthUser } from '../common/auth';
import {
  SCOPE_ANY,
  buildScopeTuples,
  isAssignmentEffective,
  matchScopeTuple,
  narrowScopeTuples,
  scopeDimensionUnion,
  scopeTuplesWhere,
  tupleMatchesRow,
  type ScopeFieldMap,
  type ScopeTuple,
} from '../common/assignment-scoped-query';
import { GLOBAL_MARKET_GOVERNANCE_ROLES, allowedMarketsForRoles, deploymentSupportedMarkets } from './control-center-p12';

export const TICKET_PRODUCT_SCOPES = ['marketplace', 'business', 'global'] as const;
export type TicketProductScope = (typeof TICKET_PRODUCT_SCOPES)[number];

/** Ticket columns carrying each scope dimension. */
export const TICKET_SCOPE_FIELDS: ScopeFieldMap = {
  product: 'productScope',
  country: 'market',
  organization: 'organizationId',
  tenant: 'tenantId',
};

export type TicketScope = {
  /** Union of tuple products — display and query-param validation only, never a row filter. */
  productScopes: TicketProductScope[];
  /** Union of tuple markets — display and coarse create validation only, never a row filter. */
  markets: string[];
  /** Authoritative: one complete tuple per assignment (or per flat role on the legacy path). */
  tuples: ScopeTuple[];
  source: 'assignments' | 'legacy-roles';
};

/**
 * Product scopes a principal may list/mutate on support tickets.
 * - platform_owner / legacy super_admin → all three
 * - marketplace family → marketplace
 * - business family → business
 * - global finance/legal/hr → global (governance tickets only)
 */
export function ticketProductScopesForRoles(roles: readonly string[]): TicketProductScope[] {
  const out = new Set<TicketProductScope>();
  if (roles.some((r) => r === 'platform_owner' || r === 'super_admin')) {
    return ['marketplace', 'business', 'global'];
  }
  if (
    roles.some(
      (r) =>
        r === 'marketplace_super_admin' ||
        r === 'ops_admin' ||
        r === 'support' ||
        r === 'growth_admin' ||
        r === 'marketing' ||
        r === 'sales',
    )
  ) {
    out.add('marketplace');
  }
  if (roles.some((r) => r === 'business_super_admin' || r.startsWith('kiorly_'))) {
    out.add('business');
  }
  if (roles.some((r) => r === 'finance' || r === 'legal' || r === 'hr')) {
    out.add('global');
  }
  // No ticket-bearing role → no scope (fail closed; never default to a product).
  return [...out];
}

type TicketScopePrincipalObject = {
  roles: readonly string[];
  /** R-06 canonical seats (`AuthUser.assignments`). */
  assignments?: readonly AuthRoleAssignment[] | null;
};

type TicketScopePrincipal =
  | readonly string[]
  | TicketScopePrincipalObject
  | Pick<AuthUser, 'roles' | 'assignments'>;

function isPrincipalObject(principal: TicketScopePrincipal): principal is TicketScopePrincipalObject {
  return typeof principal === 'object' && principal !== null && !Array.isArray(principal) && 'roles' in principal;
}

function rolesOf(principal: TicketScopePrincipal): readonly string[] {
  return isPrincipalObject(principal) ? principal.roles : principal;
}

function assignmentsOf(principal: TicketScopePrincipal): readonly AuthRoleAssignment[] {
  if (!isPrincipalObject(principal)) return [];
  return principal.assignments?.length ? principal.assignments : [];
}

/**
 * Ticket products of ONE seat: its role's ticket scopes, narrowed to the seat's productScope.
 * `*` / `global` / missing seat product ⇒ the role's scopes (same rule as `evaluateAssignmentAccess`).
 */
export function ticketProductsForAssignment(a: AuthRoleAssignment): TicketProductScope[] {
  const fromRole = ticketProductScopesForRoles([a.role]);
  const seat = String(a.productScope ?? '').trim().toLowerCase();
  if (!seat || seat === SCOPE_ANY || seat === 'global') return fromRole;
  return fromRole.filter((p) => p === seat);
}

/**
 * Collect org/tenant ownership ids from structured assignments (CS / SUP-SEC helpers).
 * Tuple-scoped TicketScope is authoritative for tickets; this remains a coarse union for
 * Customer Success and regression assertions that need flat id lists.
 * - Only effective assignments count (ACTIVE + inside [effectiveFrom, effectiveUntil]).
 * - Any effective seat without an org (or with `*`) ⇒ org unrestricted (empty list). Same for tenants.
 * - Empty input ⇒ unrestricted.
 */
export function ownershipIdsFromAssignments(
  assignments: readonly AuthRoleAssignment[],
  now: Date = new Date(),
): { organizationIds: string[]; tenantIds: string[] } {
  if (!assignments.length) return { organizationIds: [], tenantIds: [] };
  let orgUnrestricted = false;
  let tenantUnrestricted = false;
  const orgs = new Set<string>();
  const tenants = new Set<string>();
  for (const a of assignments) {
    if (!isAssignmentEffective(a, now)) continue;
    if (!a.organizations?.length || a.organizations.some((x) => x === '*')) orgUnrestricted = true;
    else for (const o of a.organizations) {
      const id = String(o).trim();
      if (id) orgs.add(id);
    }
    if (!a.tenants?.length || a.tenants.some((x) => x === '*')) tenantUnrestricted = true;
    else for (const t of a.tenants) {
      const id = String(t).trim();
      if (id) tenants.add(id);
    }
  }
  return {
    organizationIds: orgUnrestricted ? [] : [...orgs],
    tenantIds: tenantUnrestricted ? [] : [...tenants],
  };
}

/** Markets of ONE seat ∩ deployment-supported markets. `*` ⇒ every deployment market; no countries ⇒ none. */
export function ticketMarketsForAssignment(a: AuthRoleAssignment, deployment: readonly string[]): string[] {
  const list = (a.countries ?? []).map((c) => String(c).trim().toUpperCase()).filter(Boolean);
  if (list.includes(SCOPE_ANY)) return [...deployment];
  return list.filter((c) => deployment.includes(c));
}

/**
 * Build ticket scope from flat roles (legacy) or AuthUser with optional structured assignments.
 * `ticketScopeFor(roles)` and `ticketScopeFor(authUser)` are both supported.
 * With structured assignments, seats whose role the principal does not hold are ignored.
 */
export function ticketScopeFor(
  principal: TicketScopePrincipal,
  env: NodeJS.ProcessEnv = process.env,
  explicitAssignments?: readonly AuthRoleAssignment[] | null,
): TicketScope {
  const roles = rolesOf(principal);
  const assignments = explicitAssignments?.length ? explicitAssignments : assignmentsOf(principal);
  let tuples: ScopeTuple[];
  let source: TicketScope['source'];
  if (assignments.length) {
    const deployment = deploymentSupportedMarkets(env);
    tuples = buildScopeTuples(assignments, {
      heldRoles: roles,
      products: ticketProductsForAssignment,
      countries: (a) => ticketMarketsForAssignment(a, deployment),
    });
    source = 'assignments';
    // CC-SUP-SEC-014 / tip #192: seats present but all expired/inactive/out-of-window must fail closed
    // (empty union must not fall through to "all products / all markets").
    tuples = tuples.filter((t) => (t.product?.length ?? 1) > 0 && (t.country?.length ?? 1) > 0);
    if (!tuples.length) {
      return { productScopes: [], markets: [], tuples: [], source };
    }
  } else {
    tuples = [...new Set(roles)].map((role) => ({
      role,
      product: ticketProductScopesForRoles([role]),
      country: allowedMarketsForRoles([role], env),
      organization: null,
      tenant: null,
      source: 'legacy-role' as const,
    }));
    source = 'legacy-roles';
  }
  tuples = tuples.filter((t) => (t.product?.length ?? 1) > 0 && (t.country?.length ?? 1) > 0);
  if (!tuples.length) {
    return { productScopes: [], markets: [], tuples: [], source };
  }
  const products = scopeDimensionUnion(tuples, 'product') ?? [...TICKET_PRODUCT_SCOPES];
  const markets = scopeDimensionUnion(tuples, 'country') ?? deploymentSupportedMarkets(env);
  return {
    productScopes: TICKET_PRODUCT_SCOPES.filter((p) => products.includes(p)),
    markets,
    tuples,
    source,
  };
}

/** Same scope with every tuple narrowed to one product (a query filter may only shrink scope). */
export function narrowTicketScope(scope: TicketScope, productScope: TicketProductScope): TicketScope {
  const tuples = narrowScopeTuples(scope.tuples, 'product', productScope);
  return {
    ...scope,
    tuples,
    productScopes: tuples.length ? [productScope] : [],
    markets: scopeDimensionUnion(tuples, 'country') ?? scope.markets,
  };
}

/**
 * Prisma `where` fragment for ticket list/count/search — an OR of complete tuples, always applied server-side.
 * Combine with other filters through `AND` (it carries its own `OR`).
 */
export function ticketScopeWhere(scope: TicketScope): { OR: Record<string, unknown>[] } {
  return scopeTuplesWhere(scope.tuples, TICKET_SCOPE_FIELDS);
}

type TicketRow = { productScope: string; market: string; organizationId?: string | null; tenantId?: string | null };

/** True when ONE tuple covers the row's product, market, organization and tenant together. */
export function assertTicketInScope(scope: TicketScope, row: TicketRow): boolean {
  return matchScopeTuple(scope.tuples, TICKET_SCOPE_FIELDS, row) !== null;
}

export type TicketScopeDenyCode =
  | 'FORBIDDEN_SCOPE_TUPLE'
  | 'ORGANIZATION_REQUIRED'
  | 'TENANT_REQUIRED'
  | 'FORBIDDEN_ORGANIZATION'
  | 'FORBIDDEN_TENANT';

/**
 * CC-SUP-005 create: the new ticket must sit inside ONE tuple. When it does not, say why — an org-restricted
 * seat that omits organizationId gets ORGANIZATION_REQUIRED (likewise tenants), a seat that does not cover the
 * product × market combination gets FORBIDDEN_SCOPE_TUPLE.
 */
export function decideTicketCreateScope(
  scope: TicketScope,
  row: TicketRow,
): { ok: true; tuple: ScopeTuple } | { ok: false; code: TicketScopeDenyCode } {
  const hit = matchScopeTuple(scope.tuples, TICKET_SCOPE_FIELDS, row);
  if (hit) return { ok: true, tuple: hit };
  const productMarket = scope.tuples.filter((t) =>
    tupleMatchesRow({ ...t, organization: null, tenant: null }, TICKET_SCOPE_FIELDS, row));
  if (!productMarket.length) return { ok: false, code: 'FORBIDDEN_SCOPE_TUPLE' };
  const org = row.organizationId ?? null;
  const orgOk = productMarket.filter((t) => t.organization == null || (!!org && t.organization.includes(org)));
  if (!orgOk.length) return { ok: false, code: org ? 'FORBIDDEN_ORGANIZATION' : 'ORGANIZATION_REQUIRED' };
  return { ok: false, code: row.tenantId ? 'FORBIDDEN_TENANT' : 'TENANT_REQUIRED' };
}

/**
 * CC-SUP-005 assignee: authorized for the exact ticket scope, evaluated with the same tuples the assignee would
 * get on their own request. An organization- or tenant-owned ticket needs assignment evidence (Passport-issued
 * seats recorded from the assignee's own sign-in, never seats synthesized from flat roles); flat directory roles
 * alone only reach unowned tickets, except platform governance (platform_owner / legacy super_admin).
 */
export function decideTicketAssignee(
  assignee: { roles: readonly string[]; assignments?: readonly AuthRoleAssignment[] | null },
  row: TicketRow,
  env: NodeJS.ProcessEnv = process.env,
): { ok: true } | { ok: false; reason: 'NO_ROLES' | 'ASSIGNMENT_EVIDENCE_REQUIRED' | 'OUT_OF_SCOPE' } {
  if (!assignee.roles.length) return { ok: false, reason: 'NO_ROLES' };
  const scope = ticketScopeFor(assignee, env);
  const owned = !!(row.organizationId || row.tenantId);
  const governance = assignee.roles.some((r) => (GLOBAL_MARKET_GOVERNANCE_ROLES as readonly string[]).includes(r));
  if (owned && scope.source === 'legacy-roles' && !governance) return { ok: false, reason: 'ASSIGNMENT_EVIDENCE_REQUIRED' };
  return assertTicketInScope(scope, row) ? { ok: true } : { ok: false, reason: 'OUT_OF_SCOPE' };
}

export function parseTicketProductScope(
  raw: unknown,
  allowed: readonly TicketProductScope[],
): TicketProductScope | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim().toLowerCase() as TicketProductScope;
  if (!(TICKET_PRODUCT_SCOPES as readonly string[]).includes(v)) return null;
  if (!allowed.includes(v)) return null;
  return v;
}

/**
 * Heuristic free-text findings — not PHI detection.
 * Prefer structured ref / organizationId fields over free text.
 * Create/patch refuse when any finding is present (R-11 hard-block).
 */
export function supportTicketFreeTextWarnings(subject: string, note: string | null): string[] {
  const warnings: string[] = [];
  const blob = normalizeFreeText(`${subject}\n${note ?? ''}`);
  if (/\b\d{10,}\b/.test(blob) || /\+20\d{8,}/.test(blob) || GROUPED_PHONE.test(blob)) {
    warnings.push('Possible phone or long numeric identifier in free text — prefer masked ref fields');
  }
  if (/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i.test(blob)) {
    warnings.push('Possible email address in free text — prefer account lookup refs');
  }
  if (CLINICAL_EN.test(blob) || CLINICAL_AR.test(blob)) {
    warnings.push('Possible clinical wording in free text — do not paste clinical content into tickets');
  }
  return warnings;
}

/**
 * Phone written in groups (`010 1234 5678`, `010-1234-5678`, `+20 101 234 5678`, `(010) 1234.5678`): a `+` or leading `0`, then at
 * least 10 digits in total with single separators. Requiring `+`/`0` keeps grouped dates and amounts (`2026-12-13 10:30`) out.
 */
const GROUPED_PHONE = /(?<![\w+])(?:\+[ (]?\d(?:[ .\-()]{0,2}\d){9,}|\(?0\d(?:[ .\-()]{0,2}\d){8,})(?!\w)/;

/** ASCII word boundaries are fine for the English terms. */
const CLINICAL_EN = /\b(MRN|diagnosis|prescription|lab result|radiology)\b/i;

/**
 * Arabic terms are matched as substrings: `\b` is ASCII-only (never fires between Arabic letters) and Arabic attaches clitics
 * (ال / و / ب / لل…) to the word, so a boundary-anchored match would miss `التشخيص` or `بالروشتة`.
 */
const CLINICAL_AR = /(تشخيص|روشت[هة]|وصف[هة] طبي[هة]|نتيج[هة] (?:ال)?تحليل|نتائج (?:ال)?تحاليل|[اأإ]شع[هة])/;

/**
 * Arabic-Indic (U+0660–0669) and Extended Arabic-Indic (U+06F0–06F9) digits → ASCII, and tatweel / harakat stripped,
 * so `٠١٠١٢٣٤٥٦٧٨` or `تـشـخـيـص` cannot slip past the ASCII patterns.
 */
function normalizeFreeText(s: string): string {
  return s
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[\u0640\u064B-\u065F\u0670]/g, '');
}

/** True when free text should be refused (same heuristics as warnings). */
export function supportTicketFreeTextBlocked(subject: string, note: string | null): boolean {
  return supportTicketFreeTextWarnings(subject, note).length > 0;
}
