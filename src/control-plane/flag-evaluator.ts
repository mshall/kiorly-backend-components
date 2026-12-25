/**
 * Flag evaluation delegates to @kiorly/contracts evaluateFlag (KX-08 §08: any-OFF-wins, launch-locked gate,
 * dependencies) and adds the D-37 local hierarchy layers on top (environment, product, subscription plan,
 * branch, role, user). This file only adapts the decision shape used by Kiorly modules.
 *
 * D-37 precedence, broad to narrow: GLOBAL → ENVIRONMENT → MARKET → PRODUCT → PLAN → ORG → COHORT → BRANCH →
 * ROLE → USER. Every level is an OFF-only kill switch (any OFF wins; a narrower level never re-enables a
 * broader OFF). The contracts decision for global/market/org, commercial entitlement and the launch gate stays
 * authoritative first; the local layers can only turn an enabled decision OFF, never ON. See flag-hierarchy.ts.
 */
import { evaluateFlag as contractEvaluate, FlagSnapshotShape } from '@kiorly/contracts';
import { localOffVerdict, type LocalOffMap } from './flag-hierarchy';

export type OffScope = 'GLOBAL' | 'MARKET' | 'ORG';

export interface SnapshotFlag {
  key: string;
  class: string;
  scopes: string[];
  dependsOn: string[];
  launchLocked: boolean;
  gateSatisfied: boolean;
  values: { global?: 'OFF'; markets: Record<string, 'OFF'>; orgs: Record<string, 'OFF'> };
  expiresAt?: string;
  /** Tenant-level flags only: cohorts the flag is OFF for (G-COHORT). Never serialised into the product snapshot; the service expands it to the member organisations there. */
  cohortOff?: Record<string, 'OFF'>;
  /** D-37 local hierarchy overrides: scope → scope id → 'OFF' (see flag-hierarchy.ts). Never serialised into the signed product snapshot. */
  hierarchyOff?: LocalOffMap;
}
export interface EvalContext {
  market?: string;
  orgId?: string;
  /** release cohort of the organisation (G-COHORT); FlagsService fills it from the organisation attribute when only orgId is given */
  cohort?: string;
  /** D-37 local levels. Omitted/blank = the level does not apply (same convention as market/org/cohort). */
  environment?: string;
  product?: string;
  /** Subscription-plan scope (e.g. a plan key). Not a commercial-entitlement check: that is `entitled` below. */
  plan?: string;
  branchId?: string;
  role?: string;
  userId?: string;
  /** Commercial entitlement (contracts rule 4). Pass false when the customer's plan lacks the capability; default: entitled. A plan-scoped or role/user-scoped override can never bypass it. */
  entitled?: boolean;
}

export type EvalReason =
  | 'ON'
  | 'OFF_GLOBAL'
  | 'OFF_ENVIRONMENT'
  | 'OFF_MARKET'
  | 'OFF_PRODUCT'
  | 'OFF_PLAN'
  | 'OFF_ORG'
  | 'OFF_COHORT'
  | 'OFF_BRANCH'
  | 'OFF_ROLE'
  | 'OFF_USER'
  | 'NOT_ENTITLED'
  | 'AWAITING_GATE'
  | 'DEPENDENCY_OFF'
  | 'OFF_SNAPSHOT'
  | 'UNKNOWN_FLAG';

export type EvalScope =
  | OffScope
  | 'ENVIRONMENT'
  | 'PRODUCT'
  | 'PLAN'
  | 'COHORT'
  | 'BRANCH'
  | 'ROLE'
  | 'USER'
  | 'ENTITLEMENT'
  | 'GATE'
  | 'DEPENDENCY';

export interface EvalResult {
  effective: boolean;
  reason: EvalReason;
  scope?: EvalScope;
  blockedBy?: string;
}

const shapes = new WeakMap<Map<string, SnapshotFlag>, FlagSnapshotShape>();

export function evaluateFlag(flags: Map<string, SnapshotFlag>, key: string, ctx: EvalContext = {}): EvalResult {
  let shape = shapes.get(flags);
  if (!shape) {
    // AH-B8: a per-flag `expiresAt` is stripped before the contracts evaluator sees the shape. An OFF override is lifted only by the
    // authoritative sweep (a new snapshot version), never by the evaluating process's own clock; `load()` already drops expired rows.
    shape = { product: 'kiorly', version: 0, generatedAt: new Date(0).toISOString(), flags: [...flags.values()].map(({ expiresAt: _expiresAt, ...rest }) => rest) as FlagSnapshotShape['flags'] };
    shapes.set(flags, shape);
  }
  // `entitled` is forwarded to the contracts rule 4: an unentitled plan stays OFF whatever any scope says.
  const d = contractEvaluate(shape, key, { market: ctx.market, orgId: ctx.orgId, entitled: ctx.entitled });
  if (d.enabled) {
    // D-37 local extension (ENVIRONMENT, PRODUCT, PLAN, and the existing COHORT, BRANCH, ROLE, USER layers): an OFF
    // at any local level wins and never re-enables; local OFFs on a dependency block the dependent flag as well.
    // No local context / no matching OFF = no effect. Never grants anything: it can only turn this enabled decision OFF.
    const local = localOffVerdict(flags, key, ctx);
    if (local) {
      return local.blockedBy
        ? { effective: false, reason: local.reason, scope: local.scope, blockedBy: local.blockedBy }
        : { effective: false, reason: local.reason, scope: local.scope };
    }
    return { effective: true, reason: flags.has(key) ? 'ON' : 'UNKNOWN_FLAG' };
  }
  switch (d.reason) {
    case 'global_off': return { effective: false, reason: 'OFF_GLOBAL', scope: 'GLOBAL' };
    case 'market_off': return { effective: false, reason: 'OFF_MARKET', scope: 'MARKET' };
    case 'org_off': return { effective: false, reason: 'OFF_ORG', scope: 'ORG' };
    case 'not_entitled': return { effective: false, reason: 'NOT_ENTITLED', scope: 'ENTITLEMENT' };
    case 'dependency_off': return { effective: false, reason: 'DEPENDENCY_OFF', scope: 'DEPENDENCY', blockedBy: d.blockedBy };
    default: return { effective: false, reason: 'AWAITING_GATE', scope: 'GATE' };
  }
}
