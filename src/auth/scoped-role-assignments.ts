/**
 * Control Center P0 §7.1–7.2: assignment-scoped authorization evaluation.
 *
 * Multiple role assignments must NEVER form a Cartesian product of
 * product × country × vertical (or org/tenant/resource). Each assignment is
 * evaluated as an atomic tuple — a request is allowed only when ONE assignment
 * simultaneously satisfies every dimension present in the request context.
 *
 * Integration seam (R-06 guard wiring):
 * - Passport may emit optional claim `kx_role_assignments` (structured).
 * - Until then, `assignmentsFromLegacyRoles` synthesizes one assignment per
 *   flat `kx_roles` entry (EG + unrestricted vertical within the role's product).
 * - `jwt-auth.guard` always resolves assignments onto `AuthUser.assignments` and
 *   evaluates country via `allowedMarketsForAssignmentsEnv` (claim when present;
 *   else synthesize from flat `kx_roles` — same EG pilot behavior as before).
 * - CC-SUP-003: `classifyRoleAssignmentClaim` distinguishes LEGACY_ABSENT / STRUCTURED_VALID /
 *   EMPTY / INVALID / EXPIRED / REVOKED. Only a truly absent claim falls back to `kx_roles`;
 *   empty / malformed / not-in-force claims fail closed (`effectiveRolesForClaimState`).
 * - Guards/services also call `evaluateAssignmentAccess` / `marketsForProductVertical`
 *   via auth-public (and ops-public re-exports for market helpers).
 * - Stacks with #138 (country always), #157 (resource ABAC filters), #139 (JIT
 *   scopes already carry product/market/vertical — map via `assignmentFromJitScope`).
 */
import { isAssignmentEffective as isEffective } from '../common/assignment-scoped-query';
import { internalRole, productScopeOf, type ProductScope } from './internal-roles';

/** Vertical codes used by Control Center / JIT scopes (align with control-center-jit when merged). */
export const CONTROL_CENTER_VERTICALS = [
  'clinic', 'nurse', 'pharmacy', 'lab', 'radiology', 'dental', 'homecare', 'surgical',
] as const;
export type ControlCenterVertical = (typeof CONTROL_CENTER_VERTICALS)[number];

/** Wildcard: assignment covers every value of that dimension (within other bounds). */
export const SCOPE_WILDCARD = '*' as const;

export type AssignmentStatus = 'ACTIVE' | 'SUSPENDED' | 'EXPIRED' | 'REVOKED' | 'PENDING';
const ASSIGNMENT_STATUSES: readonly AssignmentStatus[] = ['ACTIVE', 'SUSPENDED', 'EXPIRED', 'REVOKED', 'PENDING'];

/**
 * Where a seat came from.
 * - `claim`: Passport `kx_role_assignments` (authoritative structured seat).
 * - `jit`:   an active governed JIT grant (keeps the grant's product/market/vertical/org).
 * - `legacy`: synthesized from flat `kx_roles` because the structured claim is absent. Governed
 *   compatibility only: product isolation for these seats stays with the workspace gate
 *   (`canAccessWorkspace` + LEGACY_BROAD_WORKSPACE_EXCEPTION), so they are product-unbound here.
 */
export type AssignmentSource = 'claim' | 'jit' | 'legacy';

/**
 * State of the `kx_role_assignments` claim on one token (CC-SUP-003).
 * Only LEGACY_ABSENT may fall back to flat `kx_roles`; every other non-valid state fails closed
 * (no internal role, no seat) — an invalid structured claim never reconstructs broader legacy roles.
 */
export type AssignmentClaimState =
  | 'LEGACY_ABSENT'
  | 'STRUCTURED_VALID'
  | 'EMPTY'
  | 'INVALID'
  | 'EXPIRED'
  | 'REVOKED';

export const FAIL_CLOSED_CLAIM_STATES: readonly AssignmentClaimState[] = ['EMPTY', 'INVALID', 'EXPIRED', 'REVOKED'];

/**
 * Authoritative scoped role assignment (§7.1 / SEC-01). Adapt to Passport/workforce rows
 * or JWT claims — do not invent a second IdP.
 *
 * Extended query / relationship dimensions (legalEntity, facility, branch, resourceType,
 * resources-as-resourceId) are authoritative when present even if a given model has no column.
 * Obligation fields (dataClassification, sessionAssurance, approvalRequired) do not authorize
 * alone — see `evaluateAbacAccess` / `obligationsFromAssignment` in `common/abac-dimensions.ts`.
 */
export interface RoleAssignment {
  /** Opaque id when stored; optional on claim-only paths. */
  id?: string;
  role: string;
  /** Product workspace. When omitted, derived from INTERNAL_ROLES.productScope. */
  productScope: ProductScope | typeof SCOPE_WILDCARD;
  /** ISO country codes, or ['*'] for all (governance / break-glass only in practice). */
  countries: readonly string[];
  /** Vertical codes, or ['*'] when the seat is not vertical-bound. */
  verticals: readonly string[];
  organizations?: readonly string[];
  tenants?: readonly string[];
  /** Resource ids (query dim `resourceId`). */
  resources?: readonly string[];
  /** SEC-01 extended query / relationship dimensions. */
  legalEntities?: readonly string[];
  facilities?: readonly string[];
  branches?: readonly string[];
  resourceTypes?: readonly string[];
  /** Obligation plane: allowed data classifications for this seat. */
  dataClassifications?: readonly string[];
  /** Obligation plane: required session assurance (e.g. `mfa`, `step_up`). */
  sessionAssurance?: string | null;
  /** Obligation plane: seat requires an approval ref before the action proceeds. */
  approvalRequired?: boolean | string | null;
  effectiveFrom?: Date | string | null;
  effectiveUntil?: Date | string | null;
  status?: AssignmentStatus;
  approvalRef?: string | null;
  grantedBy?: string | null;
  source?: AssignmentSource;
}

/** Request / resource context for evaluation (§7.2 / SEC-01). */
export interface AssignmentEvalContext {
  role?: string;
  /** Any-of role need (like @Roles). */
  rolesAnyOf?: readonly string[];
  product?: ProductScope | string;
  country?: string;
  vertical?: string;
  organization?: string;
  tenant?: string;
  resource?: string;
  legalEntity?: string;
  facility?: string;
  branch?: string;
  resourceType?: string;
  /**
   * When true (default), a vertical-restricted seat cannot match a context that omits vertical
   * (SEC-01: client omit must not widen past the seat). Set false only for coarse probes that
   * intentionally ignore vertical — prefer `marketsForProductVertical` for market unions.
   */
  enforceVerticalRestriction?: boolean;
  /** Optional wall clock for effective window (defaults to now). */
  now?: Date;
}

export type AssignmentDenyReason =
  | 'NO_ASSIGNMENTS'
  | 'NO_MATCHING_ASSIGNMENT'
  | 'INACTIVE'
  | 'OUTSIDE_EFFECTIVE_WINDOW'
  | 'PRODUCT_MISMATCH'
  | 'COUNTRY_MISMATCH'
  | 'VERTICAL_MISMATCH'
  | 'VERTICAL_REQUIRED'
  | 'ORGANIZATION_MISMATCH'
  | 'TENANT_MISMATCH'
  | 'RESOURCE_MISMATCH'
  | 'LEGAL_ENTITY_MISMATCH'
  | 'FACILITY_MISMATCH'
  | 'BRANCH_MISMATCH'
  | 'RESOURCE_TYPE_MISMATCH'
  | 'ROLE_MISMATCH';

export interface AssignmentEvalResult {
  allowed: boolean;
  /** The single assignment that satisfied every dimension (never a cross-product). */
  matched?: RoleAssignment;
  reason?: AssignmentDenyReason;
  /** Short machine-readable detail for audits (no PHI). */
  detail?: string;
}

const GLOBAL_GOVERNANCE = new Set(['platform_owner', 'super_admin']);

function normCountry(c: string): string {
  return c.trim().toUpperCase();
}

function normVertical(v: string): string {
  return v.trim().toLowerCase();
}

function normProduct(p: string): string {
  return p.trim().toLowerCase();
}

function listIncludes(list: readonly string[] | undefined, value: string, normalize: (s: string) => string): boolean {
  if (!list?.length) return false;
  if (list.some((x) => x === SCOPE_WILDCARD)) return true;
  const want = normalize(value);
  return list.some((x) => normalize(String(x)) === want);
}

/** True when the assignment is ACTIVE (default) and inside its effective window (shared with row-scope queries). */
export const isAssignmentEffective: (a: RoleAssignment, now?: Date) => boolean = isEffective;

function resolvedProduct(a: RoleAssignment): ProductScope | typeof SCOPE_WILDCARD {
  if (a.source === 'legacy') return SCOPE_WILDCARD;
  if (a.productScope) return a.productScope;
  const fromRole = productScopeOf(a.role);
  return fromRole ?? SCOPE_WILDCARD;
}

/** True when the seat covers `product` (wildcard / global seats and legacy-synthesized seats match any product). */
export function assignmentCoversProduct(a: RoleAssignment, product: string): boolean {
  const have = resolvedProduct(a);
  return have === SCOPE_WILDCARD || have === 'global' || normProduct(have) === normProduct(product);
}

/** True when the seat is narrowed to organizations / tenants / resources (explicit list without `*`). */
export function assignmentDimensionRestricted(list: readonly string[] | undefined): boolean {
  return !!list?.length && !list.some((x) => x === SCOPE_WILDCARD);
}

function roleMatchesNeed(a: RoleAssignment, ctx: AssignmentEvalContext): boolean {
  if (ctx.role) return a.role === ctx.role || GLOBAL_GOVERNANCE.has(a.role);
  if (ctx.rolesAnyOf?.length) {
    if (ctx.rolesAnyOf.includes(a.role)) return true;
    // Break-glass satisfies any need list that includes legacy super_admin / platform_owner.
    if (GLOBAL_GOVERNANCE.has(a.role) && ctx.rolesAnyOf.some((r) => GLOBAL_GOVERNANCE.has(r) || r === 'ops_admin')) return true;
    return false;
  }
  return true; // no role dimension in context → do not filter by role
}

/**
 * Evaluate whether ANY single assignment covers the full request context.
 * Dimensions present on the context must all match the same assignment.
 *
 * SEC-01: when `enforceVerticalRestriction` is not false, a vertical-restricted seat
 * does not match a context that omits vertical (client omit must not widen the seat).
 */
export function evaluateAssignmentAccess(
  assignments: readonly RoleAssignment[],
  ctx: AssignmentEvalContext,
): AssignmentEvalResult {
  if (!assignments.length) return { allowed: false, reason: 'NO_ASSIGNMENTS', detail: 'no role assignments' };
  const now = ctx.now ?? new Date();
  const enforceVertical = ctx.enforceVerticalRestriction !== false;
  let sawVerticalRequired = false;

  for (const a of assignments) {
    if (!isAssignmentEffective(a, now)) continue;
    if (!roleMatchesNeed(a, ctx)) continue;

    if (ctx.product != null && String(ctx.product).trim() !== '') {
      if (!assignmentCoversProduct(a, String(ctx.product))) continue;
    }

    if (ctx.country != null && String(ctx.country).trim() !== '') {
      if (!listIncludes(a.countries, String(ctx.country), normCountry)) continue;
    }

    const verticalProvided = ctx.vertical != null && String(ctx.vertical).trim() !== '';
    if (verticalProvided) {
      if (!listIncludes(a.verticals, String(ctx.vertical), normVertical)) continue;
    } else if (enforceVertical && assignmentDimensionRestricted(a.verticals)) {
      sawVerticalRequired = true;
      continue;
    }

    if (ctx.organization != null && String(ctx.organization).trim() !== '') {
      // Empty organizations ⇒ no org restriction on this assignment.
      if (a.organizations?.length && !listIncludes(a.organizations, String(ctx.organization), (s) => s.trim())) continue;
    }

    if (ctx.tenant != null && String(ctx.tenant).trim() !== '') {
      if (a.tenants?.length && !listIncludes(a.tenants, String(ctx.tenant), (s) => s.trim())) continue;
    }

    if (ctx.resource != null && String(ctx.resource).trim() !== '') {
      if (a.resources?.length && !listIncludes(a.resources, String(ctx.resource), (s) => s.trim())) continue;
    }

    if (ctx.legalEntity != null && String(ctx.legalEntity).trim() !== '') {
      if (a.legalEntities?.length && !listIncludes(a.legalEntities, String(ctx.legalEntity), (s) => s.trim())) continue;
    }

    if (ctx.facility != null && String(ctx.facility).trim() !== '') {
      if (a.facilities?.length && !listIncludes(a.facilities, String(ctx.facility), (s) => s.trim())) continue;
    }

    if (ctx.branch != null && String(ctx.branch).trim() !== '') {
      if (a.branches?.length && !listIncludes(a.branches, String(ctx.branch), (s) => s.trim())) continue;
    }

    if (ctx.resourceType != null && String(ctx.resourceType).trim() !== '') {
      if (a.resourceTypes?.length && !listIncludes(a.resourceTypes, String(ctx.resourceType), (s) => s.trim().toLowerCase())) continue;
    }

    return { allowed: true, matched: a };
  }

  if (sawVerticalRequired && !(ctx.vertical != null && String(ctx.vertical).trim() !== '')) {
    return {
      allowed: false,
      reason: 'VERTICAL_REQUIRED',
      detail: 'vertical-restricted seat cannot authorize when client omits vertical',
    };
  }

  return {
    allowed: false,
    reason: 'NO_MATCHING_ASSIGNMENT',
    detail: 'no single assignment covers product×country×vertical×role together',
  };
}

/** Convenience boolean for callers that do not need the matched row. */
export function assignmentAllows(assignments: readonly RoleAssignment[], ctx: AssignmentEvalContext): boolean {
  return evaluateAssignmentAccess(assignments, ctx).allowed;
}

/**
 * Markets authorized for a *specific* product (+ optional vertical) together.
 * Used by resource ABAC (#157) so Marketplace×EG and Business×AE never become
 * Marketplace×AE / Business×EG via set cross-product.
 */
export function marketsForProductVertical(
  assignments: readonly RoleAssignment[],
  product: ProductScope | string,
  vertical?: string | null,
  now: Date = new Date(),
): string[] {
  const out = new Set<string>();
  for (const a of assignments) {
    if (!isAssignmentEffective(a, now)) continue;
    if (!assignmentCoversProduct(a, String(product))) continue;
    if (vertical != null && String(vertical).trim() !== '') {
      if (!listIncludes(a.verticals, String(vertical), normVertical)) continue;
    }
    for (const c of a.countries) {
      if (c === SCOPE_WILDCARD) {
        // Wildcard country on a non-governance seat still fails closed to EG at the market helper layer;
        // here we only record the sentinel for the caller to expand against deployment markets.
        out.add(SCOPE_WILDCARD);
      } else {
        out.add(normCountry(c));
      }
    }
  }
  return [...out];
}

/** Countries that appear on any effective assignment (header pre-check only — not product-bound). */
export function marketsFromAnyAssignment(
  assignments: readonly RoleAssignment[],
  now: Date = new Date(),
): string[] {
  const out = new Set<string>();
  for (const a of assignments) {
    if (!isAssignmentEffective(a, now)) continue;
    for (const c of a.countries) out.add(c === SCOPE_WILDCARD ? SCOPE_WILDCARD : normCountry(c));
  }
  return [...out];
}

/**
 * Assignment markets ∩ deployment-supported markets.
 * Prefer passing `product` (+ optional `vertical`) so Marketplace×EG and Business×AE
 * never authorize Marketplace×AE via a flat country union.
 */
export function allowedMarketsForAssignments(
  assignments: readonly RoleAssignment[],
  opts: {
    product?: string;
    vertical?: string | null;
    deploymentMarkets: readonly string[];
    now?: Date;
  },
): string[] {
  const deployment = [...new Set(opts.deploymentMarkets.map(normCountry).filter(Boolean))];
  const deploySet = new Set(deployment);
  const raw = opts.product
    ? marketsForProductVertical(assignments, opts.product, opts.vertical, opts.now)
    : marketsFromAnyAssignment(assignments, opts.now);
  if (raw.includes(SCOPE_WILDCARD)) return deployment;
  return raw.filter((m) => deploySet.has(m));
}

/**
 * Roles that are active for a concrete (product, country, vertical) context.
 * Never returns the flat union of all roles across all countries.
 */
export function rolesInContext(
  assignments: readonly RoleAssignment[],
  ctx: Pick<AssignmentEvalContext, 'product' | 'country' | 'vertical' | 'now'>,
): string[] {
  const now = ctx.now ?? new Date();
  const roles = new Set<string>();
  for (const a of assignments) {
    if (!isAssignmentEffective(a, now)) continue;
    const probe: AssignmentEvalContext = { ...ctx, now };
    // Re-use dimension checks without role need.
    if (evaluateAssignmentAccess([a], probe).allowed) roles.add(a.role);
  }
  return [...roles];
}

/** Flat role list for display / legacy @Roles — NOT an authorization authority by itself. */
export function rolesFromAssignments(assignments: readonly RoleAssignment[], now: Date = new Date()): string[] {
  return [...new Set(assignments.filter((a) => isAssignmentEffective(a, now)).map((a) => a.role))];
}

/**
 * Synthesize assignments from legacy flat `kx_roles` (Passport today).
 * Each role becomes ONE assignment: role's productScope + EG (or deployment for governance) + vertical *.
 * This preserves today's EG-only department seats without inventing cross-country privilege.
 */
export function assignmentsFromLegacyRoles(
  roles: readonly string[],
  opts: { deploymentMarkets?: readonly string[]; defaultCountry?: string } = {},
): RoleAssignment[] {
  const defaultCountry = normCountry(opts.defaultCountry ?? 'EG');
  const deployment = (opts.deploymentMarkets?.length ? opts.deploymentMarkets : [defaultCountry]).map(normCountry);
  const out: RoleAssignment[] = [];
  for (const role of roles) {
    if (!role || typeof role !== 'string') continue;
    const ir = internalRole(role);
    const productScope: ProductScope | typeof SCOPE_WILDCARD = ir?.productScope ?? SCOPE_WILDCARD;
    const countries = GLOBAL_GOVERNANCE.has(role) ? deployment : [defaultCountry];
    out.push({
      role,
      productScope,
      countries,
      verticals: [SCOPE_WILDCARD],
      status: 'ACTIVE',
      source: 'legacy',
    });
  }
  return out;
}

/** Map a JIT PAM scope (#139) onto a RoleAssignment for evaluation. */
export function assignmentFromJitScope(input: {
  role: string;
  product: string;
  market: string;
  vertical?: string | null;
  orgId?: string | null;
  effectiveUntil?: Date | string | null;
  grantedBy?: string | null;
  approvalRef?: string | null;
}): RoleAssignment {
  const vertical = input.vertical == null || input.vertical === '' ? SCOPE_WILDCARD : normVertical(input.vertical);
  const market = normCountry(String(input.market ?? ''));
  return {
    role: input.role,
    productScope: normProduct(input.product) as ProductScope,
    // A JIT seat is always single-market; a wildcard / blank market matches nothing rather than every market.
    countries: market && market !== SCOPE_WILDCARD ? [market] : [],
    verticals: [vertical],
    organizations: input.orgId ? [String(input.orgId)] : undefined,
    effectiveUntil: input.effectiveUntil ?? null,
    status: 'ACTIVE',
    grantedBy: input.grantedBy ?? null,
    approvalRef: input.approvalRef ?? null,
    source: 'jit',
  };
}

type RawAssignmentClaim = Record<string, unknown>;

/** Machine-readable reason a structured claim was refused (audit detail only; never PHI). */
export type AssignmentClaimError =
  | 'CLAIM_NULL'
  | 'CLAIM_NOT_ARRAY'
  | 'ROW_NOT_OBJECT'
  | 'ROLE_MISSING'
  | 'STATUS_INVALID'
  | 'COUNTRIES_MISSING'
  | 'COUNTRY_INVALID'
  | 'COUNTRY_WILDCARD_NOT_GOVERNANCE'
  | 'VERTICAL_INVALID'
  | 'PRODUCT_INVALID'
  | 'PRODUCT_BROADENS_ROLE'
  | 'LIST_INVALID'
  | 'DATE_INVALID'
  | 'WINDOW_INVALID';

type Parsed<T> = { ok: true; value: T } | { ok: false; error: AssignmentClaimError };
const ok = <T>(value: T): Parsed<T> => ({ ok: true, value });
const fail = <T>(error: AssignmentClaimError): Parsed<T> => ({ ok: false, error });

const CLAIM_PRODUCTS = new Set<string>(['global', 'marketplace', 'business', SCOPE_WILDCARD]);
const COUNTRY_CODE = /^[A-Z]{2}$/;

function parseCountriesStrict(raw: RawAssignmentClaim, role: string): Parsed<string[]> {
  let list: unknown[];
  if (raw.countries !== undefined && raw.countries !== null) {
    if (!Array.isArray(raw.countries)) return fail('COUNTRY_INVALID');
    list = raw.countries;
  } else if (raw.country !== undefined && raw.country !== null) {
    list = [raw.country];
  } else if (raw.market !== undefined && raw.market !== null) {
    list = [raw.market];
  } else {
    return fail('COUNTRIES_MISSING');
  }
  if (!list.length) return fail('COUNTRIES_MISSING');
  const out: string[] = [];
  for (const c of list) {
    if (typeof c !== 'string') return fail('COUNTRY_INVALID');
    const v = c.trim();
    if (v === SCOPE_WILDCARD) {
      if (!GLOBAL_GOVERNANCE.has(role)) return fail('COUNTRY_WILDCARD_NOT_GOVERNANCE');
      out.push(SCOPE_WILDCARD);
      continue;
    }
    const code = normCountry(v);
    if (!COUNTRY_CODE.test(code)) return fail('COUNTRY_INVALID');
    out.push(code);
  }
  return ok([...new Set(out)]);
}

function parseVerticalsStrict(raw: RawAssignmentClaim): Parsed<string[]> {
  let list: unknown[];
  if (raw.verticals !== undefined && raw.verticals !== null) {
    if (!Array.isArray(raw.verticals) || !raw.verticals.length) return fail('VERTICAL_INVALID');
    list = raw.verticals;
  } else if (raw.vertical !== undefined && raw.vertical !== null) {
    list = [raw.vertical];
  } else {
    // Documented default: a seat without a vertical list is not vertical-bound.
    return ok([SCOPE_WILDCARD]);
  }
  const out: string[] = [];
  for (const v of list) {
    if (typeof v !== 'string') return fail('VERTICAL_INVALID');
    const t = v.trim();
    if (t === SCOPE_WILDCARD) { out.push(SCOPE_WILDCARD); continue; }
    const n = normVertical(t);
    if (!(CONTROL_CENTER_VERTICALS as readonly string[]).includes(n)) return fail('VERTICAL_INVALID');
    out.push(n);
  }
  return ok([...new Set(out)]);
}

/** Optional id list: absent / null ⇒ unrestricted; present must be a non-empty list of non-empty strings. */
function parseIdListStrict(v: unknown): Parsed<string[] | undefined> {
  if (v === undefined || v === null) return ok(undefined);
  if (!Array.isArray(v) || !v.length) return fail('LIST_INVALID');
  const out: string[] = [];
  for (const x of v) {
    if (typeof x !== 'string' || !x.trim()) return fail('LIST_INVALID');
    out.push(x.trim());
  }
  return ok(out);
}

function parseDateStrict(v: unknown): Parsed<string | null> {
  if (v === undefined || v === null) return ok(null);
  if (typeof v !== 'string' && typeof v !== 'number') return fail('DATE_INVALID');
  if (typeof v === 'string' && !v.trim()) return fail('DATE_INVALID');
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? fail('DATE_INVALID') : ok(d.toISOString());
}

function parseProductStrict(raw: RawAssignmentClaim, role: string): Parsed<ProductScope | typeof SCOPE_WILDCARD> {
  const roleProduct = productScopeOf(role);
  const given = raw.productScope ?? raw.product;
  if (given === undefined || given === null) return ok(roleProduct ?? SCOPE_WILDCARD);
  if (typeof given !== 'string') return fail('PRODUCT_INVALID');
  const p = given.trim() === SCOPE_WILDCARD ? SCOPE_WILDCARD : normProduct(given);
  if (!CLAIM_PRODUCTS.has(p)) return fail('PRODUCT_INVALID');
  // A claim may narrow a global role to one product, never widen a product-bound role.
  if (roleProduct && roleProduct !== 'global' && p !== roleProduct) return fail('PRODUCT_BROADENS_ROLE');
  return ok(p as ProductScope | typeof SCOPE_WILDCARD);
}

function parseAssignmentRow(row: unknown): Parsed<RoleAssignment> {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return fail('ROW_NOT_OBJECT');
  const r = row as RawAssignmentClaim;
  const role = typeof r.role === 'string' ? r.role.trim() : '';
  if (!role) return fail('ROLE_MISSING');

  let status: AssignmentStatus = 'ACTIVE';
  if (r.status !== undefined && r.status !== null) {
    const s = typeof r.status === 'string' ? r.status.trim().toUpperCase() : '';
    if (!(ASSIGNMENT_STATUSES as readonly string[]).includes(s)) return fail('STATUS_INVALID');
    status = s as AssignmentStatus;
  }
  const product = parseProductStrict(r, role);
  if (!product.ok) return product;
  const countries = parseCountriesStrict(r, role);
  if (!countries.ok) return countries;
  const verticals = parseVerticalsStrict(r);
  if (!verticals.ok) return verticals;
  const organizations = parseIdListStrict(r.organizations ?? r.organizationIds);
  if (!organizations.ok) return organizations;
  const tenants = parseIdListStrict(r.tenants ?? r.tenantIds);
  if (!tenants.ok) return tenants;
  const resources = parseIdListStrict(r.resources ?? r.resourceIds);
  if (!resources.ok) return resources;
  const legalEntities = parseIdListStrict(r.legalEntities ?? r.legalEntityIds);
  if (!legalEntities.ok) return legalEntities;
  const facilities = parseIdListStrict(r.facilities ?? r.facilityIds);
  if (!facilities.ok) return facilities;
  const branches = parseIdListStrict(r.branches ?? r.branchIds);
  if (!branches.ok) return branches;
  const resourceTypes = parseIdListStrict(r.resourceTypes);
  if (!resourceTypes.ok) return resourceTypes;
  const dataClassifications = parseIdListStrict(r.dataClassifications);
  if (!dataClassifications.ok) return dataClassifications;
  const from = parseDateStrict(r.effectiveFrom);
  if (!from.ok) return from;
  const until = parseDateStrict(r.effectiveUntil);
  if (!until.ok) return until;
  if (from.value && until.value && new Date(from.value) >= new Date(until.value)) return fail('WINDOW_INVALID');

  let sessionAssurance: string | null | undefined;
  if (r.sessionAssurance !== undefined && r.sessionAssurance !== null) {
    if (typeof r.sessionAssurance !== 'string' || !r.sessionAssurance.trim()) return fail('LIST_INVALID');
    sessionAssurance = r.sessionAssurance.trim();
  }
  let approvalRequired: boolean | string | null | undefined;
  if (r.approvalRequired !== undefined && r.approvalRequired !== null) {
    if (typeof r.approvalRequired === 'boolean') approvalRequired = r.approvalRequired;
    else if (typeof r.approvalRequired === 'string' && r.approvalRequired.trim()) approvalRequired = r.approvalRequired.trim();
    else return fail('LIST_INVALID');
  }

  return ok({
    id: typeof r.id === 'string' ? r.id : undefined,
    role,
    productScope: product.value,
    countries: countries.value,
    verticals: verticals.value,
    organizations: organizations.value,
    tenants: tenants.value,
    resources: resources.value,
    legalEntities: legalEntities.value,
    facilities: facilities.value,
    branches: branches.value,
    resourceTypes: resourceTypes.value,
    dataClassifications: dataClassifications.value,
    sessionAssurance: sessionAssurance ?? null,
    approvalRequired: approvalRequired ?? null,
    effectiveFrom: from.value,
    effectiveUntil: until.value,
    status,
    approvalRef: typeof r.approvalRef === 'string' ? r.approvalRef : null,
    grantedBy: typeof r.grantedBy === 'string' ? r.grantedBy : null,
    source: 'claim',
  });
}

export interface AssignmentClaimResolution {
  state: AssignmentClaimState;
  /** Parsed structured seats for STRUCTURED_VALID / EXPIRED / REVOKED; empty for every other state. */
  assignments: RoleAssignment[];
  /** Why an INVALID claim was refused (first malformed row wins). */
  error?: AssignmentClaimError;
}

/**
 * Classify `kx_role_assignments` (CC-SUP-003). One malformed row poisons the whole claim: a
 * partially trusted issuer payload is refused rather than silently trimmed.
 * - key missing                          → LEGACY_ABSENT (only state allowed to fall back to `kx_roles`)
 * - `null`, non-array, or a bad row      → INVALID
 * - `[]`                                 → EMPTY
 * - valid rows, at least one in force    → STRUCTURED_VALID
 * - valid rows, none in force            → REVOKED when any row is REVOKED/SUSPENDED, else EXPIRED
 *                                          (expired, pending, or not yet effective)
 */
export function classifyRoleAssignmentClaim(claim: unknown, now: Date = new Date()): AssignmentClaimResolution {
  if (claim === undefined) return { state: 'LEGACY_ABSENT', assignments: [] };
  if (claim === null) return { state: 'INVALID', assignments: [], error: 'CLAIM_NULL' };
  if (!Array.isArray(claim)) return { state: 'INVALID', assignments: [], error: 'CLAIM_NOT_ARRAY' };
  if (!claim.length) return { state: 'EMPTY', assignments: [] };
  const out: RoleAssignment[] = [];
  for (const row of claim) {
    const p = parseAssignmentRow(row);
    if (!p.ok) return { state: 'INVALID', assignments: [], error: p.error };
    out.push(p.value);
  }
  if (out.some((a) => isAssignmentEffective(a, now))) return { state: 'STRUCTURED_VALID', assignments: out };
  const revoked = out.some((a) => a.status === 'REVOKED' || a.status === 'SUSPENDED');
  return { state: revoked ? 'REVOKED' : 'EXPIRED', assignments: out };
}

export const isFailClosedClaimState = (s: AssignmentClaimState): boolean => FAIL_CLOSED_CLAIM_STATES.includes(s);

/**
 * Parse optional Passport claim `kx_role_assignments`.
 * Returns null when the claim is absent, empty or malformed — callers must consult
 * `classifyRoleAssignmentClaim` to tell LEGACY_ABSENT (fallback allowed) from EMPTY/INVALID (deny).
 */
export function parseRoleAssignmentClaims(claim: unknown): RoleAssignment[] | null {
  const r = classifyRoleAssignmentClaim(claim);
  return r.state === 'STRUCTURED_VALID' || r.state === 'EXPIRED' || r.state === 'REVOKED' ? r.assignments : null;
}

export interface ResolvedRoleAssignments {
  state: AssignmentClaimState;
  assignments: RoleAssignment[];
  error?: AssignmentClaimError;
}

/**
 * Resolve the authoritative assignment list for a token payload, with its claim state.
 * - LEGACY_ABSENT: synthesize governed-compat seats from flat `kx_roles` (+ `extra`).
 * - STRUCTURED_VALID: structured seats (+ `extra`).
 * - EXPIRED / REVOKED: the parsed seats (none in force) and no `extra`.
 * - EMPTY / INVALID: no seats at all — never a reconstruction from `kx_roles`.
 * `extra` are active JIT seats (assignmentFromJitScope); they keep their own scope.
 */
export function resolveRoleAssignmentsDetailed(input: {
  kxRoles?: readonly string[] | null;
  kxRoleAssignments?: unknown;
  deploymentMarkets?: readonly string[];
  extra?: readonly RoleAssignment[];
  now?: Date;
}): ResolvedRoleAssignments {
  const claim = classifyRoleAssignmentClaim(input.kxRoleAssignments, input.now);
  const extra = input.extra ?? [];
  switch (claim.state) {
    case 'LEGACY_ABSENT':
      return {
        state: claim.state,
        assignments: [...assignmentsFromLegacyRoles(input.kxRoles ?? [], { deploymentMarkets: input.deploymentMarkets }), ...extra],
      };
    case 'STRUCTURED_VALID':
      return { state: claim.state, assignments: [...claim.assignments, ...extra] };
    case 'EXPIRED':
    case 'REVOKED':
      return { state: claim.state, assignments: claim.assignments };
    default:
      return { state: claim.state, assignments: [], ...(claim.error ? { error: claim.error } : {}) };
  }
}

/** Assignment list only (see resolveRoleAssignmentsDetailed for the claim state). */
export function resolveRoleAssignments(input: {
  kxRoles?: readonly string[] | null;
  kxRoleAssignments?: unknown;
  deploymentMarkets?: readonly string[];
  extra?: readonly RoleAssignment[];
  now?: Date;
}): RoleAssignment[] {
  return resolveRoleAssignmentsDetailed(input).assignments;
}

/**
 * Roles a token may exercise given its claim state (CC-SUP-003).
 * - LEGACY_ABSENT: flat `kx_roles` unchanged (governed compatibility).
 * - STRUCTURED_VALID: non-internal flat roles (patient, clinician, partner …) plus the roles of
 *   seats in force — an internal role present only in `kx_roles` is dropped, so legacy flat roles
 *   can never override a structured denial (revoked / expired / missing seat).
 * - EMPTY / INVALID / EXPIRED / REVOKED: non-internal flat roles only (no privileged access).
 */
export function effectiveRolesForClaimState(
  tokenRoles: readonly string[],
  resolved: Pick<ResolvedRoleAssignments, 'state' | 'assignments'>,
  now: Date = new Date(),
): string[] {
  if (resolved.state === 'LEGACY_ABSENT') return [...tokenRoles];
  const nonInternal = tokenRoles.filter((r) => !internalRole(r));
  if (resolved.state !== 'STRUCTURED_VALID') return [...new Set(nonInternal)];
  const seated = resolved.assignments.filter((a) => a.source === 'claim');
  return [...new Set([...nonInternal, ...rolesFromAssignments(seated, now)])];
}

/**
 * Cartesian-expansion probe used by unit tests and security regression.
 * Returns unauthorized mixes that a naive roles×countries×verticals union would allow
 * but assignment-scoped evaluation must deny for the founder §7.2 example.
 */
export function unauthorizedCartesianMixes(assignments: readonly RoleAssignment[]): Array<{
  label: string;
  ctx: AssignmentEvalContext;
}> {
  const products = new Set(assignments.map((a) => resolvedProduct(a)));
  const countries = new Set(assignments.flatMap((a) => [...a.countries]));
  const verticals = new Set(assignments.flatMap((a) => [...a.verticals]));
  const roles = new Set(assignments.map((a) => a.role));
  // Only meaningful when there are at least two distinct scoped seats.
  if (assignments.length < 2) return [];
  const mixes: Array<{ label: string; ctx: AssignmentEvalContext }> = [];
  for (const role of roles) {
    for (const product of products) {
      if (product === SCOPE_WILDCARD) continue;
      for (const country of countries) {
        if (country === SCOPE_WILDCARD) continue;
        for (const vertical of verticals) {
          if (vertical === SCOPE_WILDCARD) continue;
          const ctx: AssignmentEvalContext = {
            role,
            product: product as ProductScope,
            country,
            vertical,
          };
          if (!assignmentAllows(assignments, ctx)) {
            mixes.push({
              label: `${role} @ ${product}/${country}/${vertical}`,
              ctx,
            });
          }
        }
      }
    }
  }
  return mixes;
}
