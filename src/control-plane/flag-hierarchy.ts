/**
 * D-37 hierarchical feature availability — marketplace-local evaluator extension (19 Dec 2026).
 *
 * The vendored `@kiorly/contracts` package is read-only and knows three value scopes (global/market/org) plus the
 * commercial-entitlement, org-scope, launch-gate and dependency rules. This module adds the remaining D-37 levels
 * locally, without touching contracts, the database schema, any flag value or any gate.
 *
 * Hierarchy, broad to narrow (rank 0 = broadest):
 *   0 GLOBAL        contracts  OFF_GLOBAL
 *   1 ENVIRONMENT   local      OFF_ENVIRONMENT  new
 *   2 MARKET        contracts  OFF_MARKET
 *   3 PRODUCT       local      OFF_PRODUCT      new
 *   4 PLAN          local      OFF_PLAN         new — subscription-plan scope
 *   5 ORG           contracts  OFF_ORG
 *   6 COHORT        local      OFF_COHORT       existing G-COHORT release-cohort hook, kept at its org-level rank
 *   7 BRANCH        local      OFF_BRANCH       new
 *   8 ROLE          local      OFF_ROLE         new
 *   9 USER          local      OFF_USER         new
 *
 * Semantics (deterministic inheritance and overrides):
 * - Inherit by default: a flag is available unless an applicable OFF exists (subject to the contracts rules).
 * - Any-OFF-wins: an OFF at ANY level wins; a narrower level can never re-enable a broader OFF. "ON" / absent means
 *   inherit — there is no re-enable value, and a value other than the literal `'OFF'` is ignored.
 * - The effective value does not depend on reporting order. The contracts decision for GLOBAL/MARKET/ORG,
 *   commercial entitlement, launch gate and dependencies stays authoritative and runs first; the local layers run
 *   only when that decision is enabled and can only turn an enabled decision OFF — never ON. When several local
 *   layers apply, the reported scope follows rank order: ENVIRONMENT, PRODUCT, PLAN, COHORT, BRANCH, ROLE, USER.
 * - Local OFF overrides inherit through `dependsOn` exactly like contract-level OFFs: if a dependency is OFF at a
 *   local level the dependent flag is OFF (`DEPENDENCY_OFF`, `blockedBy` the blocking ancestor). A flag's own OFF
 *   is reported before a dependency block, as in the contracts evaluator.
 * - Missing context = the level does not apply (same convention as market/org/cohort today).
 * - Normalisation: ENVIRONMENT and COHORT are lower-case (ENVIRONMENT also strips `kx-` and maps `pro` → `prod`,
 *   matching `serverDeploymentBinding` in ops); PRODUCT, PLAN and ROLE are lower-case; MARKET is upper-case;
 *   ORG, BRANCH and USER are trimmed, case-sensitive ids.
 * - The signed product snapshot wire format is unchanged: local maps are never serialised into it.
 *
 * This module grants no authorization. It is an availability kill-switch ladder only; authorization stays with the
 * auth guards and clinical/commercial safeguards stay with the contracts rules and the product's own checks.
 */

/** Approved D-37 order, broad to narrow. COHORT is the existing org-level release channel kept in place. */
export const FEATURE_HIERARCHY = [
  'GLOBAL',
  'ENVIRONMENT',
  'MARKET',
  'PRODUCT',
  'PLAN',
  'ORG',
  'COHORT',
  'BRANCH',
  'ROLE',
  'USER',
] as const;
export type FeatureHierarchyScope = (typeof FEATURE_HIERARCHY)[number];

/** The levels this local extension adds. Existing contract scopes remain GLOBAL, MARKET and ORG. */
export const LOCAL_HIERARCHY_SCOPES = ['ENVIRONMENT', 'PRODUCT', 'PLAN', 'BRANCH', 'ROLE', 'USER'] as const;
export type LocalHierarchyScope = (typeof LOCAL_HIERARCHY_SCOPES)[number];

/** Local OFF layers in deterministic reporting order. COHORT is the pre-existing G-COHORT layer. */
export const LOCAL_OFF_LAYERS = ['ENVIRONMENT', 'PRODUCT', 'PLAN', 'COHORT', 'BRANCH', 'ROLE', 'USER'] as const;
export type LocalOffLayerScope = (typeof LOCAL_OFF_LAYERS)[number];

export type HierarchyOffReason =
  | 'OFF_GLOBAL'
  | 'OFF_ENVIRONMENT'
  | 'OFF_MARKET'
  | 'OFF_PRODUCT'
  | 'OFF_PLAN'
  | 'OFF_ORG'
  | 'OFF_COHORT'
  | 'OFF_BRANCH'
  | 'OFF_ROLE'
  | 'OFF_USER';

/** Deterministic OFF reason for every scope of the hierarchy. */
export const OFF_REASON_BY_SCOPE: Readonly<Record<FeatureHierarchyScope, HierarchyOffReason>> = Object.freeze({
  GLOBAL: 'OFF_GLOBAL',
  ENVIRONMENT: 'OFF_ENVIRONMENT',
  MARKET: 'OFF_MARKET',
  PRODUCT: 'OFF_PRODUCT',
  PLAN: 'OFF_PLAN',
  ORG: 'OFF_ORG',
  COHORT: 'OFF_COHORT',
  BRANCH: 'OFF_BRANCH',
  ROLE: 'OFF_ROLE',
  USER: 'OFF_USER',
});

/** 0 = broadest. Any OFF wins regardless of rank; the rank only makes the reported scope deterministic. */
export const HIERARCHY_RANK: Readonly<Record<FeatureHierarchyScope, number>> = Object.freeze(
  Object.fromEntries(FEATURE_HIERARCHY.map((scope, index) => [scope, index])) as Record<FeatureHierarchyScope, number>,
);

/** Local OFF overrides stored on a snapshot flag: scope → scope id → 'OFF'. Never serialised into the product snapshot. */
export type LocalOffMap = Partial<Record<LocalHierarchyScope, Record<string, 'OFF'>>>;

export function isLocalHierarchyScope(scope: string): scope is LocalHierarchyScope {
  return (LOCAL_HIERARCHY_SCOPES as readonly string[]).includes(scope);
}

/** Canonical scope-id form used for matching and for new writes. Unknown scopes are only trimmed, never guessed. */
export function normalizeScopeId(scope: string, raw: string): string {
  const value = String(raw ?? '').trim();
  switch (scope) {
    case 'GLOBAL':
      return '';
    case 'ENVIRONMENT': {
      const env = value.toLowerCase().replace(/^kx-/, '');
      return env === 'pro' ? 'prod' : env;
    }
    case 'MARKET':
      return value.toUpperCase();
    case 'PRODUCT':
    case 'PLAN':
    case 'COHORT':
    case 'ROLE':
      return value.toLowerCase();
    case 'ORG':
    case 'BRANCH':
    case 'USER':
      return value;
    default:
      return value;
  }
}

/** Reserved sentinel: a production deployment with no declared environment matches no operator environment token. */
export const UNDECLARED_ENVIRONMENT = '__undeclared__';

/**
 * Server deployment environment for the ENVIRONMENT level. Mirrors `serverDeploymentBinding`
 * (ops/control-center-seat-assignment-apply.ts): KX_ENV → KIORLY_ENV → ENV_TAG, lower-cased,
 * `kx-` stripped, `pro` → `prod`. An undeclared production deployment resolves to the reserved sentinel
 * `UNDECLARED_ENVIRONMENT`; elsewhere an undeclared environment resolves to `local`.
 */
export function resolveEnvironmentScope(env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env.KX_ENV ?? env.KIORLY_ENV ?? env.ENV_TAG ?? '').trim().toLowerCase().replace(/^kx-/, '');
  if (!raw) return env.NODE_ENV === 'production' ? UNDECLARED_ENVIRONMENT : 'local';
  return raw === 'pro' ? 'prod' : raw;
}

/** Minimal flag shape the local hierarchy evaluator reads; SnapshotFlag is structurally compatible. */
export interface HierarchyFlag {
  dependsOn?: readonly string[];
  hierarchyOff?: LocalOffMap;
  cohortOff?: Readonly<Record<string, 'OFF'>>;
}

/** Context values of the local D-37 levels. Omitted/blank = the level does not apply. */
export interface HierarchyContext {
  environment?: string;
  product?: string;
  plan?: string;
  cohort?: string;
  branchId?: string;
  role?: string;
  userId?: string;
}

export interface LocalOffVerdict {
  effective: false;
  reason: HierarchyOffReason | 'DEPENDENCY_OFF';
  scope: LocalOffLayerScope | 'DEPENDENCY';
  /** Set when a dependency (not the flag itself) is the blocker; the deepest blocking ancestor. */
  blockedBy?: string;
}

interface OwnOff {
  scope: LocalOffLayerScope;
  reason: HierarchyOffReason;
}

function mapHasOff(map: Readonly<Record<string, 'OFF'>> | undefined, scope: LocalOffLayerScope, rawValue: string): boolean {
  if (!map) return false;
  const want = normalizeScopeId(scope, rawValue);
  if (!want) return false;
  for (const [key, value] of Object.entries(map)) {
    if (value === 'OFF' && normalizeScopeId(scope, key) === want) return true;
  }
  return false;
}

function ownLocalOff(flag: HierarchyFlag, ctx: HierarchyContext): OwnOff | null {
  const h = flag.hierarchyOff;
  // Deterministic reporting order: ENVIRONMENT → PRODUCT → PLAN → COHORT → BRANCH → ROLE → USER.
  if (ctx.environment && mapHasOff(h?.ENVIRONMENT, 'ENVIRONMENT', ctx.environment)) return { scope: 'ENVIRONMENT', reason: 'OFF_ENVIRONMENT' };
  if (ctx.product && mapHasOff(h?.PRODUCT, 'PRODUCT', ctx.product)) return { scope: 'PRODUCT', reason: 'OFF_PRODUCT' };
  if (ctx.plan && mapHasOff(h?.PLAN, 'PLAN', ctx.plan)) return { scope: 'PLAN', reason: 'OFF_PLAN' };
  if (ctx.cohort && mapHasOff(flag.cohortOff, 'COHORT', ctx.cohort)) return { scope: 'COHORT', reason: 'OFF_COHORT' };
  if (ctx.branchId && mapHasOff(h?.BRANCH, 'BRANCH', ctx.branchId)) return { scope: 'BRANCH', reason: 'OFF_BRANCH' };
  if (ctx.role && mapHasOff(h?.ROLE, 'ROLE', ctx.role)) return { scope: 'ROLE', reason: 'OFF_ROLE' };
  if (ctx.userId && mapHasOff(h?.USER, 'USER', ctx.userId)) return { scope: 'USER', reason: 'OFF_USER' };
  return null;
}

interface BlockedAncestor extends OwnOff {
  blockedBy: string;
}

/** Depth-first over declared dependencies in order; returns the first blocking ancestor (own OFF before its dependencies). */
function blockedAncestor(
  flags: ReadonlyMap<string, HierarchyFlag>,
  key: string,
  ctx: HierarchyContext,
  path: ReadonlySet<string>,
): BlockedAncestor | null {
  if (path.has(key)) return null; // cycle: the contracts evaluator already reports dependency_off for cyclic graphs
  const flag = flags.get(key);
  if (!flag) return null;
  const own = ownLocalOff(flag, ctx);
  if (own) return { ...own, blockedBy: key };
  const next = new Set(path);
  next.add(key);
  for (const dependency of flag.dependsOn ?? []) {
    const hit = blockedAncestor(flags, dependency, ctx, next);
    if (hit) return hit;
  }
  return null;
}

/**
 * Local D-37 layers for one flag: its own narrow-scope OFFs, then those inherited through `dependsOn`.
 * Returns null when no local OFF applies (the flag inherits / stays ON if the contracts decision was enabled).
 */
export function localOffVerdict(
  flags: ReadonlyMap<string, HierarchyFlag>,
  key: string,
  ctx: HierarchyContext = {},
): LocalOffVerdict | null {
  const flag = flags.get(key);
  if (!flag) return null;
  const own = ownLocalOff(flag, ctx);
  if (own) return { effective: false, ...own };
  for (const dependency of flag.dependsOn ?? []) {
    const hit = blockedAncestor(flags, dependency, ctx, new Set([key]));
    if (hit) return { effective: false, reason: 'DEPENDENCY_OFF', scope: 'DEPENDENCY', blockedBy: hit.blockedBy };
  }
  return null;
}

/**
 * D-37 definition support. GLOBAL/MARKET/ORG and the ORG-derived COHORT keep their existing rules; the narrower
 * local levels are opt-in per FlagDef via `hierarchyScopes`. Absent = none, so no existing flag gains a new
 * settable scope in this pass.
 */
export interface HierarchyScopeDefinition {
  scopes: readonly string[];
  hierarchyScopes?: readonly LocalHierarchyScope[];
}

/** Every scope a definition currently permits, stable order: contract scopes, COHORT (when ORG), then opt-in local scopes. */
export function allowedScopeNames(def: HierarchyScopeDefinition): string[] {
  const out = [...def.scopes];
  if (def.scopes.includes('ORG') && !out.includes('COHORT')) out.push('COHORT');
  for (const scope of def.hierarchyScopes ?? []) if (!out.includes(scope)) out.push(scope);
  return out;
}

export function allowsHierarchyScope(def: HierarchyScopeDefinition, scope: string): boolean {
  if (isLocalHierarchyScope(scope)) return !!def.hierarchyScopes?.includes(scope);
  if (scope === 'COHORT') return def.scopes.includes('ORG');
  return def.scopes.includes(scope);
}
