/**
 * SEC-01: full-dimensional ABAC catalog for Control Center / marketplace seats.
 *
 * Extends the shared query kernel (`assignment-scoped-query`) without rebuilding authorization.
 * Dimensions that lack a DB column on a given model are still authoritative evaluation /
 * relationship checks — they must never be silently dropped from a restricted seat.
 *
 * Three evaluation planes (kept separate on purpose):
 * - **Query restrictions** — Prisma `where` / row match (`QUERY_SCOPE_DIMENSIONS`).
 * - **Action authorization** — one atomic assignment must cover the whole operation.
 * - **Session obligations** — `dataClassification` / `sessionAssurance` / `approvalRequired`
 *   produced by a matched seat; they do not authorize by themselves.
 */
import {
  QUERY_SCOPE_DIMENSIONS,
  OBLIGATION_DIMENSIONS,
  META_EVAL_DIMENSIONS,
  SCOPE_DIMENSIONS,
  SCOPE_ANY,
  isAssignmentEffective,
  ownershipList,
  normalizeScopeValue,
  type QueryScopeDimension,
  type ObligationDimension,
  type ScopeDimension,
  type ScopeFieldMap,
  type ScopeTuple,
} from './assignment-scoped-query';
import type { AuthRoleAssignment } from './auth';

export {
  QUERY_SCOPE_DIMENSIONS,
  OBLIGATION_DIMENSIONS,
  META_EVAL_DIMENSIONS,
  SCOPE_DIMENSIONS,
  type QueryScopeDimension,
  type ObligationDimension,
  type ScopeDimension,
};

/** Every dimension SEC-01 recognizes (query + obligation + effectivity meta). */
export const ALL_ABAC_DIMENSIONS: readonly ScopeDimension[] = [
  ...QUERY_SCOPE_DIMENSIONS,
  ...OBLIGATION_DIMENSIONS,
  ...META_EVAL_DIMENSIONS,
];

export type DimensionPlane = 'query' | 'obligation' | 'meta';

export const DIMENSION_PLANE: Readonly<Record<ScopeDimension, DimensionPlane>> = {
  product: 'query',
  country: 'query',
  organization: 'query',
  tenant: 'query',
  vertical: 'query',
  legalEntity: 'query',
  facility: 'query',
  branch: 'query',
  resourceType: 'query',
  resourceId: 'query',
  dataClassification: 'obligation',
  sessionAssurance: 'obligation',
  approvalRequired: 'obligation',
  effectivity: 'meta',
};

export type SessionObligationKind = ObligationDimension;

export interface SessionObligation {
  kind: SessionObligationKind;
  /** Allowed / required values from the matched seat (`*` = any / required without a specific code). */
  values: readonly string[];
  sourceRole: string;
}

export interface AbacActionContext {
  product?: string | null;
  country?: string | null;
  vertical?: string | null;
  organization?: string | null;
  tenant?: string | null;
  legalEntity?: string | null;
  facility?: string | null;
  branch?: string | null;
  resourceType?: string | null;
  resourceId?: string | null;
  /** Classification of the resource being accessed (e.g. PHI, FINANCIAL). */
  dataClassification?: string | null;
  /** Session assurance already present (e.g. mfa, step_up). */
  sessionAssurance?: string | null;
  /** Whether an approval ref is already attached to the request. */
  approvalRef?: string | null;
  now?: Date;
}

export type AbacDenyReason =
  | 'NO_ASSIGNMENTS'
  | 'NO_MATCHING_ASSIGNMENT'
  | 'VERTICAL_REQUIRED'
  | 'OBLIGATION_UNSATISFIED'
  | 'DIMENSION_UNMAPPED';

export interface AbacDecision {
  allowed: boolean;
  reason?: AbacDenyReason;
  detail?: string;
  /** Single seat that covered the whole operation — never a cross-product of seats. */
  matched?: AuthRoleAssignment;
  /** Query-plane projection of the matched seat (for audits / follow-on filters). */
  queryTuple?: ScopeTuple;
  /** Session obligations from the matched seat (empty when denied). */
  obligations: SessionObligation[];
}

const QUERY_DIM_SET = new Set<string>(QUERY_SCOPE_DIMENSIONS);
const OBLIGATION_DIM_SET = new Set<string>(OBLIGATION_DIMENSIONS);

/** True when a list is a real restriction (non-empty and not wildcard-only). */
export function isRestrictedList(list: readonly string[] | null | undefined): boolean {
  return !!list?.length && !list.some((x) => String(x).trim() === SCOPE_ANY);
}

/**
 * Fitness: every ScopeDimension must sit on exactly one plane, and the plane tables must
 * partition ALL_ABAC_DIMENSIONS without gaps or duplicates.
 */
export function assertDimensionCatalogIntegrity(): void {
  const seen = new Set<string>();
  for (const dim of ALL_ABAC_DIMENSIONS) {
    if (seen.has(dim)) throw new Error(`SEC-01 duplicate dimension: ${dim}`);
    seen.add(dim);
    const plane = DIMENSION_PLANE[dim];
    if (!plane) throw new Error(`SEC-01 dimension missing plane: ${dim}`);
    if (plane === 'query' && !QUERY_DIM_SET.has(dim)) {
      throw new Error(`SEC-01 query plane drift: ${dim}`);
    }
    if (plane === 'obligation' && !OBLIGATION_DIM_SET.has(dim)) {
      throw new Error(`SEC-01 obligation plane drift: ${dim}`);
    }
    if (plane === 'meta' && dim !== 'effectivity') {
      throw new Error(`SEC-01 unexpected meta dimension: ${dim}`);
    }
  }
  for (const dim of QUERY_SCOPE_DIMENSIONS) {
    if (!seen.has(dim)) throw new Error(`SEC-01 query dim not in ALL: ${dim}`);
  }
  for (const dim of OBLIGATION_DIMENSIONS) {
    if (!seen.has(dim)) throw new Error(`SEC-01 obligation dim not in ALL: ${dim}`);
  }
  for (const dim of META_EVAL_DIMENSIONS) {
    if (!seen.has(dim)) throw new Error(`SEC-01 meta dim not in ALL: ${dim}`);
  }
}

/**
 * Fitness: a restricted query dimension that the model cannot carry must fail closed —
 * never disappear from the seat. Returns the restricted dimensions that `fields` cannot enforce.
 */
export function unenforceableRestrictedDimensions(
  tuple: ScopeTuple,
  fields: ScopeFieldMap,
): QueryScopeDimension[] {
  const dropped: QueryScopeDimension[] = [];
  for (const dim of QUERY_SCOPE_DIMENSIONS) {
    const allowed = tuple[dim];
    if (allowed == null) continue;
    if (!allowed.length || !fields[dim]) dropped.push(dim);
  }
  return dropped;
}

/**
 * Assert that applying `fields` does not silently drop any restriction on `tuple`.
 * Call from unit / fitness tests (and optionally from call sites that opt into strict mode).
 */
export function assertNoSilentRestrictionDrop(tuple: ScopeTuple, fields: ScopeFieldMap): void {
  const dropped = unenforceableRestrictedDimensions(tuple, fields);
  if (dropped.length) {
    throw new Error(
      `SEC-01 silent restriction drop forbidden: seat restricts [${dropped.join(', ')}] but ScopeFieldMap cannot enforce them`,
    );
  }
}

function listFromAssignment(
  list: readonly string[] | null | undefined,
  dim: QueryScopeDimension,
): string[] | null {
  if (dim === 'organization' || dim === 'tenant') return ownershipList(list, dim);
  if (!list?.length || list.some((x) => String(x).trim() === SCOPE_ANY)) return null;
  const out = [...new Set(list.map((x) => normalizeScopeValue(dim, x)).filter(Boolean))];
  return out.length ? out : null;
}

/** Project one assignment onto the query plane (effectivity already applied by caller). */
export function assignmentToQueryTuple(a: AuthRoleAssignment): ScopeTuple {
  const product =
    !a.productScope || a.productScope === SCOPE_ANY || a.productScope === 'global'
      ? null
      : [normalizeScopeValue('product', a.productScope)];
  return {
    role: a.role,
    product,
    country: listFromAssignment(a.countries, 'country'),
    organization: listFromAssignment(a.organizations, 'organization'),
    tenant: listFromAssignment(a.tenants, 'tenant'),
    vertical: listFromAssignment(a.verticals, 'vertical'),
    legalEntity: listFromAssignment(a.legalEntities, 'legalEntity'),
    facility: listFromAssignment(a.facilities, 'facility'),
    branch: listFromAssignment(a.branches, 'branch'),
    resourceType: listFromAssignment(a.resourceTypes, 'resourceType'),
    resourceId: listFromAssignment(a.resources, 'resourceId'),
    source: a.source === 'legacy' ? 'legacy-role' : 'assignment',
  };
}

function obligationValues(a: AuthRoleAssignment, kind: ObligationDimension): string[] | null {
  switch (kind) {
    case 'dataClassification':
      return isRestrictedList(a.dataClassifications) ? [...(a.dataClassifications as string[])] : null;
    case 'sessionAssurance': {
      const v = a.sessionAssurance;
      if (v == null || v === '' || v === SCOPE_ANY) return null;
      return [String(v)];
    }
    case 'approvalRequired': {
      if (a.approvalRequired === true) return [SCOPE_ANY];
      if (typeof a.approvalRequired === 'string' && a.approvalRequired.trim()) {
        return [a.approvalRequired.trim()];
      }
      return null;
    }
    default:
      return null;
  }
}

/** Obligations a seat imposes when it authorizes an action. */
export function obligationsFromAssignment(a: AuthRoleAssignment): SessionObligation[] {
  const out: SessionObligation[] = [];
  for (const kind of OBLIGATION_DIMENSIONS) {
    const values = obligationValues(a, kind);
    if (!values) continue;
    out.push({ kind, values, sourceRole: a.role });
  }
  return out;
}

function ctxValue(ctx: AbacActionContext, dim: QueryScopeDimension): string {
  switch (dim) {
    case 'product': return ctx.product == null ? '' : String(ctx.product);
    case 'country': return ctx.country == null ? '' : String(ctx.country);
    case 'organization': return ctx.organization == null ? '' : String(ctx.organization);
    case 'tenant': return ctx.tenant == null ? '' : String(ctx.tenant);
    case 'vertical': return ctx.vertical == null ? '' : String(ctx.vertical);
    case 'legalEntity': return ctx.legalEntity == null ? '' : String(ctx.legalEntity);
    case 'facility': return ctx.facility == null ? '' : String(ctx.facility);
    case 'branch': return ctx.branch == null ? '' : String(ctx.branch);
    case 'resourceType': return ctx.resourceType == null ? '' : String(ctx.resourceType);
    case 'resourceId': return ctx.resourceId == null ? '' : String(ctx.resourceId);
    default: return '';
  }
}

function assignmentListForDim(a: AuthRoleAssignment, dim: QueryScopeDimension): readonly string[] | null | undefined {
  switch (dim) {
    case 'product':
      return !a.productScope || a.productScope === SCOPE_ANY || a.productScope === 'global'
        ? null
        : [String(a.productScope)];
    case 'country': return a.countries;
    case 'organization': return a.organizations;
    case 'tenant': return a.tenants;
    case 'vertical': return a.verticals;
    case 'legalEntity': return a.legalEntities;
    case 'facility': return a.facilities;
    case 'branch': return a.branches;
    case 'resourceType': return a.resourceTypes;
    case 'resourceId': return a.resources;
    default: return undefined;
  }
}

function listAllows(list: readonly string[] | null | undefined, raw: string, dim: QueryScopeDimension): boolean {
  if (!list?.length) return true; // absent list ⇒ unrestricted on this seat
  if (list.some((x) => String(x).trim() === SCOPE_ANY)) return true;
  const want = normalizeScopeValue(dim, raw);
  if (!want) return false;
  return list.some((x) => normalizeScopeValue(dim, x) === want);
}

/**
 * SEC-01 action authorization: ONE assignment must cover every present query dimension.
 * Vertical-restricted seats deny when the client omits vertical (no unbounded vertical widen).
 * Obligations are collected from the matched seat and reported separately — they do not
 * substitute for a matching seat.
 */
export function evaluateAbacAccess(
  assignments: readonly AuthRoleAssignment[],
  ctx: AbacActionContext,
): AbacDecision {
  if (!assignments.length) {
    return { allowed: false, reason: 'NO_ASSIGNMENTS', detail: 'no role assignments', obligations: [] };
  }
  const now = ctx.now ?? new Date();

  for (const a of assignments) {
    if (!isAssignmentEffective(a, now)) continue;

    let verticalBlocked = false;
    let matched = true;
    for (const dim of QUERY_SCOPE_DIMENSIONS) {
      const raw = ctxValue(ctx, dim).trim();
      const list = assignmentListForDim(a, dim);
      if (!raw) {
        // Client omitted the dimension.
        if (dim === 'vertical' && isRestrictedList(list)) {
          verticalBlocked = true;
          matched = false;
          break;
        }
        continue; // unrestricted omit for other dims (row/query plane still enforces when mapped)
      }
      if (!listAllows(list, raw, dim)) {
        matched = false;
        break;
      }
    }
    if (verticalBlocked) {
      // Keep scanning — another seat might be vertical-unrestricted and cover the op.
      continue;
    }
    if (!matched) continue;

    // Obligation checks: when the seat requires assurance / approval / classification, the
    // request context must satisfy them. Unsatisfied ⇒ deny with obligations listed for the UI.
    const obligations = obligationsFromAssignment(a);
    for (const ob of obligations) {
      if (ob.kind === 'sessionAssurance') {
        const have = (ctx.sessionAssurance ?? '').trim().toLowerCase();
        const need = ob.values.map((v) => v.toLowerCase());
        if (!have || (!need.includes(SCOPE_ANY) && !need.includes(have))) {
          return {
            allowed: false,
            reason: 'OBLIGATION_UNSATISFIED',
            detail: `sessionAssurance required: ${ob.values.join('|')}`,
            matched: a,
            queryTuple: assignmentToQueryTuple(a),
            obligations,
          };
        }
      }
      if (ob.kind === 'approvalRequired') {
        const ref = (ctx.approvalRef ?? '').trim();
        if (!ref) {
          return {
            allowed: false,
            reason: 'OBLIGATION_UNSATISFIED',
            detail: 'approvalRequired',
            matched: a,
            queryTuple: assignmentToQueryTuple(a),
            obligations,
          };
        }
      }
      if (ob.kind === 'dataClassification') {
        const have = (ctx.dataClassification ?? '').trim();
        if (have && isRestrictedList(ob.values) && !ob.values.map((v) => v.toLowerCase()).includes(have.toLowerCase())
          && !ob.values.includes(SCOPE_ANY)) {
          return {
            allowed: false,
            reason: 'OBLIGATION_UNSATISFIED',
            detail: `dataClassification ${have} not in seat allow-list`,
            matched: a,
            queryTuple: assignmentToQueryTuple(a),
            obligations,
          };
        }
      }
    }

    return {
      allowed: true,
      matched: a,
      queryTuple: assignmentToQueryTuple(a),
      obligations,
    };
  }

  const anyVerticalRestricted = assignments.some(
    (a) => isAssignmentEffective(a, now) && isRestrictedList(a.verticals),
  );
  const verticalOmitted = !ctxValue(ctx, 'vertical').trim();
  if (anyVerticalRestricted && verticalOmitted) {
    return {
      allowed: false,
      reason: 'VERTICAL_REQUIRED',
      detail: 'vertical-restricted seat cannot authorize when client omits vertical',
      obligations: [],
    };
  }
  return {
    allowed: false,
    reason: 'NO_MATCHING_ASSIGNMENT',
    detail: 'no single assignment covers the full requested operation',
    obligations: [],
  };
}

/**
 * Unauthorized Cartesian mixes across extended query dimensions (SEC-01 proof helper).
 * Builds the cross-product of distinct seat values and returns contexts that evaluation denies.
 */
export function unauthorizedExtendedCartesianMixes(
  assignments: readonly AuthRoleAssignment[],
): Array<{ label: string; ctx: AbacActionContext }> {
  if (assignments.length < 2) return [];
  const products = [...new Set(assignments.map((a) => a.productScope).filter((p) => p && p !== SCOPE_ANY && p !== 'global'))] as string[];
  const countries = [...new Set(assignments.flatMap((a) => [...(a.countries ?? [])]).filter((c) => c !== SCOPE_ANY))];
  const verticals = [...new Set(assignments.flatMap((a) => [...(a.verticals ?? [])]).filter((v) => v !== SCOPE_ANY))];
  const legalEntities = [...new Set(assignments.flatMap((a) => [...(a.legalEntities ?? [])]).filter((v) => v && v !== SCOPE_ANY))];
  const facilities = [...new Set(assignments.flatMap((a) => [...(a.facilities ?? [])]).filter((v) => v && v !== SCOPE_ANY))];
  const mixes: Array<{ label: string; ctx: AbacActionContext }> = [];
  for (const product of products) {
    for (const country of countries) {
      for (const vertical of verticals.length ? verticals : ['']) {
        const base: AbacActionContext = {
          product,
          country,
          ...(vertical ? { vertical } : {}),
        };
        const leOpts = legalEntities.length ? legalEntities : [undefined];
        const facOpts = facilities.length ? facilities : [undefined];
        for (const legalEntity of leOpts) {
          for (const facility of facOpts) {
            const ctx: AbacActionContext = {
              ...base,
              ...(legalEntity ? { legalEntity } : {}),
              ...(facility ? { facility } : {}),
            };
            if (!evaluateAbacAccess(assignments, ctx).allowed) {
              mixes.push({
                label: [product, country, vertical || '*', legalEntity || '-', facility || '-'].join('/'),
                ctx,
              });
            }
          }
        }
      }
    }
  }
  return mixes;
}
