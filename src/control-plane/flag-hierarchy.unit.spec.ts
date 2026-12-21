import { EvalContext, EvalReason, EvalScope, evaluateFlag, SnapshotFlag } from './flag-evaluator';
import {
  allowedScopeNames,
  allowsHierarchyScope,
  FEATURE_HIERARCHY,
  HIERARCHY_RANK,
  LOCAL_HIERARCHY_SCOPES,
  LOCAL_OFF_LAYERS,
  LocalHierarchyScope,
  LocalOffMap,
  localOffVerdict,
  normalizeScopeId,
  OFF_REASON_BY_SCOPE,
  resolveEnvironmentScope,
  UNDECLARED_ENVIRONMENT,
} from './flag-hierarchy';

/**
 * D-37 hierarchical feature availability — marketplace-local layers on top of the read-only @kiorly/contracts evaluator.
 * Precedence (broad → narrow): GLOBAL → ENVIRONMENT → MARKET → PRODUCT → PLAN → ORG → COHORT → BRANCH → ROLE → USER.
 * Any OFF wins, a narrower level never re-enables, and the local layers can only turn an enabled contracts decision OFF.
 */

const KEY = 'kiorly.test_flag';
const PARENT = 'kiorly.test_parent';
const MIDDLE = 'kiorly.test_middle';
const CHILD = 'kiorly.test_child';

const flag = (key: string, extra: Partial<SnapshotFlag> = {}): SnapshotFlag => ({
  key,
  class: 'MODULE',
  scopes: ['GLOBAL', 'MARKET', 'ORG'],
  dependsOn: [],
  launchLocked: false,
  gateSatisfied: true,
  values: { markets: {}, orgs: {} },
  ...extra,
});
const mapOf = (...flags: SnapshotFlag[]): Map<string, SnapshotFlag> => new Map(flags.map((f) => [f.key, f]));

const ALL_CTX: EvalContext = {
  environment: 'test',
  market: 'EG',
  product: 'kiorly-clinic',
  plan: 'pro',
  orgId: 'org_1',
  cohort: 'pilot',
  branchId: 'br_1',
  role: 'clinician',
  userId: 'user_1',
};
const ALL_OFF: LocalOffMap = {
  ENVIRONMENT: { test: 'OFF' },
  PRODUCT: { 'kiorly-clinic': 'OFF' },
  PLAN: { pro: 'OFF' },
  BRANCH: { br_1: 'OFF' },
  ROLE: { clinician: 'OFF' },
  USER: { user_1: 'OFF' },
};

describe('D-37 hierarchy: order and scope vocabulary', () => {
  it('declares the approved order broad → narrow with a total rank and a deterministic reason per scope', () => {
    expect([...FEATURE_HIERARCHY]).toEqual(['GLOBAL', 'ENVIRONMENT', 'MARKET', 'PRODUCT', 'PLAN', 'ORG', 'COHORT', 'BRANCH', 'ROLE', 'USER']);
    expect(FEATURE_HIERARCHY.map((s) => HIERARCHY_RANK[s])).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(Object.keys(HIERARCHY_RANK).sort()).toEqual([...FEATURE_HIERARCHY].sort());
    expect(FEATURE_HIERARCHY.map((s) => OFF_REASON_BY_SCOPE[s])).toEqual([
      'OFF_GLOBAL', 'OFF_ENVIRONMENT', 'OFF_MARKET', 'OFF_PRODUCT', 'OFF_PLAN', 'OFF_ORG', 'OFF_COHORT', 'OFF_BRANCH', 'OFF_ROLE', 'OFF_USER',
    ]);
    expect([...LOCAL_HIERARCHY_SCOPES]).toEqual(['ENVIRONMENT', 'PRODUCT', 'PLAN', 'BRANCH', 'ROLE', 'USER']);
    expect([...LOCAL_OFF_LAYERS]).toEqual(['ENVIRONMENT', 'PRODUCT', 'PLAN', 'COHORT', 'BRANCH', 'ROLE', 'USER']);
    // The new local layers sit in the D-37 positions around the pre-existing contract scopes.
    expect(HIERARCHY_RANK.ENVIRONMENT).toBeLessThan(HIERARCHY_RANK.MARKET);
    expect(HIERARCHY_RANK.PRODUCT).toBeGreaterThan(HIERARCHY_RANK.MARKET);
    expect(HIERARCHY_RANK.PLAN).toBeLessThan(HIERARCHY_RANK.ORG);
    expect(HIERARCHY_RANK.ORG).toBeLessThan(HIERARCHY_RANK.BRANCH);
    expect(HIERARCHY_RANK.BRANCH).toBeLessThan(HIERARCHY_RANK.ROLE);
    expect(HIERARCHY_RANK.ROLE).toBeLessThan(HIERARCHY_RANK.USER);
  });

  it('normalises scope ids deterministically (environment aliases, case rules, trimmed case-sensitive ids)', () => {
    expect(normalizeScopeId('ENVIRONMENT', ' KX-PRO ')).toBe('prod');
    expect(normalizeScopeId('ENVIRONMENT', 'Pro')).toBe('prod');
    expect(normalizeScopeId('ENVIRONMENT', 'KX-Test')).toBe('test');
    expect(normalizeScopeId('MARKET', ' eg ')).toBe('EG');
    expect(normalizeScopeId('PRODUCT', 'Kiorly-Clinic')).toBe('kiorly-clinic');
    expect(normalizeScopeId('PLAN', ' PRO ')).toBe('pro');
    expect(normalizeScopeId('COHORT', ' Pilot ')).toBe('pilot');
    expect(normalizeScopeId('ROLE', ' Clinician ')).toBe('clinician');
    expect(normalizeScopeId('ORG', ' Org_1 ')).toBe('Org_1');
    expect(normalizeScopeId('BRANCH', ' Br_1 ')).toBe('Br_1');
    expect(normalizeScopeId('USER', ' User-1 ')).toBe('User-1');
    expect(normalizeScopeId('GLOBAL', 'anything')).toBe('');
  });

  it('resolves the deployment environment from server config only (KX_ENV → KIORLY_ENV → ENV_TAG)', () => {
    expect(resolveEnvironmentScope({ KX_ENV: 'kx-test' })).toBe('test');
    expect(resolveEnvironmentScope({ KIORLY_ENV: 'PRO' })).toBe('prod');
    expect(resolveEnvironmentScope({ KX_ENV: 'kx-test', ENV_TAG: 'prod' })).toBe('test');
    expect(resolveEnvironmentScope({ ENV_TAG: ' KX-Staging ' })).toBe('staging');
    expect(resolveEnvironmentScope({ NODE_ENV: 'test' })).toBe('local');
    // A production deployment without a declared environment never silently becomes `local` or a real token.
    expect(resolveEnvironmentScope({ NODE_ENV: 'production' })).toBe(UNDECLARED_ENVIRONMENT);
    expect(UNDECLARED_ENVIRONMENT).not.toBe('local');
    expect(UNDECLARED_ENVIRONMENT).not.toBe('prod');
  });
});

describe('D-37 hierarchy: inheritance and overrides', () => {
  it('inherits (ON) by default: no local OFF, no matching context value or no context at all leaves the flag ON', () => {
    const m = mapOf(flag(KEY, { hierarchyOff: { ENVIRONMENT: { prod: 'OFF' }, USER: { user_1: 'OFF' } } }));
    expect(evaluateFlag(m, KEY, {})).toEqual({ effective: true, reason: 'ON' });
    expect(evaluateFlag(m, KEY, { environment: 'test', userId: 'user_2' })).toEqual({ effective: true, reason: 'ON' });
    expect(evaluateFlag(mapOf(flag(KEY)), KEY, ALL_CTX)).toEqual({ effective: true, reason: 'ON' });
  });

  it.each<[LocalHierarchyScope, EvalReason, EvalContext]>([
    ['ENVIRONMENT', 'OFF_ENVIRONMENT', { environment: 'KX-PRO' }],
    ['PRODUCT', 'OFF_PRODUCT', { product: 'Kiorly-Clinic' }],
    ['PLAN', 'OFF_PLAN', { plan: 'PRO' }],
    ['BRANCH', 'OFF_BRANCH', { branchId: 'br_1' }],
    ['ROLE', 'OFF_ROLE', { role: 'Clinician' }],
    ['USER', 'OFF_USER', { userId: 'user-1' }],
  ])('%s OFF applies only to its matching value, with reason %s', (scope, reason, matchingCtx) => {
    const stored: Record<LocalHierarchyScope, string> = {
      ENVIRONMENT: 'prod', PRODUCT: 'kiorly-clinic', PLAN: 'pro', BRANCH: 'br_1', ROLE: 'clinician', USER: 'user-1',
    };
    const m = mapOf(flag(KEY, { hierarchyOff: { [scope]: { [stored[scope]]: 'OFF' } } as LocalOffMap }));
    expect(evaluateFlag(m, KEY, matchingCtx)).toEqual({ effective: false, reason, scope });
    expect(evaluateFlag(m, KEY, {})).toEqual({ effective: true, reason: 'ON' });
    // wrong value for the same dimension inherits
    const wrong: Record<LocalHierarchyScope, EvalContext> = {
      ENVIRONMENT: { environment: 'test' },
      PRODUCT: { product: 'kiorly' },
      PLAN: { plan: 'lite' },
      BRANCH: { branchId: 'BR_1' }, // case-sensitive id
      ROLE: { role: 'admin' },
      USER: { userId: 'USER-1' }, // case-sensitive id
    };
    expect(evaluateFlag(m, KEY, wrong[scope])).toEqual({ effective: true, reason: 'ON' });
  });

  it('matches stored ids through the same normalisation (environment alias/prod, lower-case role/plan/product)', () => {
    const m = mapOf(flag(KEY, {
      hierarchyOff: {
        ENVIRONMENT: { 'KX-PRO': 'OFF' },
        PRODUCT: { 'Kiorly-Clinic': 'OFF' },
        PLAN: { PRO: 'OFF' },
        ROLE: { Clinician: 'OFF' },
      },
    }));
    expect(evaluateFlag(m, KEY, { environment: 'prod' })).toMatchObject({ effective: false, reason: 'OFF_ENVIRONMENT', scope: 'ENVIRONMENT' });
    expect(evaluateFlag(m, KEY, { product: 'kiorly-clinic' })).toMatchObject({ effective: false, reason: 'OFF_PRODUCT', scope: 'PRODUCT' });
    expect(evaluateFlag(m, KEY, { plan: 'pro' })).toMatchObject({ effective: false, reason: 'OFF_PLAN', scope: 'PLAN' });
    expect(evaluateFlag(m, KEY, { role: 'clinician' })).toMatchObject({ effective: false, reason: 'OFF_ROLE', scope: 'ROLE' });
  });

  it('ignores anything that is not the literal OFF (no re-enable tokens in a local map)', () => {
    const m = mapOf(flag(KEY, { hierarchyOff: { USER: { user_1: 'ON' as never, user_2: 'off' as never } } }));
    expect(evaluateFlag(m, KEY, { userId: 'user_1' })).toEqual({ effective: true, reason: 'ON' });
    expect(evaluateFlag(m, KEY, { userId: 'user_2' })).toEqual({ effective: true, reason: 'ON' });
  });

  it('any-OFF-wins: a narrower OFF wins when broader levels inherit; a narrower inherit/absence never re-enables a broader OFF', () => {
    // Broader levels ON/inherit, narrowest applicable level OFF → OFF at that level.
    for (const [scope, reason, ctx] of [
      ['ENVIRONMENT', 'OFF_ENVIRONMENT', { environment: 'test' }],
      ['PRODUCT', 'OFF_PRODUCT', { product: 'kiorly-clinic' }],
      ['PLAN', 'OFF_PLAN', { plan: 'pro' }],
      ['BRANCH', 'OFF_BRANCH', { branchId: 'br_1' }],
      ['ROLE', 'OFF_ROLE', { role: 'clinician' }],
      ['USER', 'OFF_USER', { userId: 'user_1' }],
    ] as Array<[LocalHierarchyScope, EvalReason, EvalContext]>) {
      const m = mapOf(flag(KEY, { hierarchyOff: { [scope]: { [Object.values(ctx)[0] as string]: 'OFF' } } as LocalOffMap }));
      expect(evaluateFlag(m, KEY, ctx)).toEqual({ effective: false, reason, scope });
    }
    // Broader OFF (contract scopes) + every narrower context present, no narrower OFF → still the broader OFF.
    const globalOff = mapOf(flag(KEY, { values: { global: 'OFF', markets: {}, orgs: {} } }));
    expect(evaluateFlag(globalOff, KEY, ALL_CTX)).toEqual({ effective: false, reason: 'OFF_GLOBAL', scope: 'GLOBAL' });
    const marketOff = mapOf(flag(KEY, { values: { markets: { EG: 'OFF' }, orgs: {} } }));
    expect(evaluateFlag(marketOff, KEY, ALL_CTX)).toEqual({ effective: false, reason: 'OFF_MARKET', scope: 'MARKET' });
    const orgOff = mapOf(flag(KEY, { values: { markets: {}, orgs: { org_1: 'OFF' } } }));
    expect(evaluateFlag(orgOff, KEY, ALL_CTX)).toEqual({ effective: false, reason: 'OFF_ORG', scope: 'ORG' });
    const cohortOff = mapOf(flag(KEY, { cohortOff: { pilot: 'OFF' } }));
    expect(evaluateFlag(cohortOff, KEY, ALL_CTX)).toEqual({ effective: false, reason: 'OFF_COHORT', scope: 'COHORT' });
    // Even with every narrower local map also OFF, the broader contract OFF is the reported (and effective) decision.
    const globalOffPlusAllLocal = mapOf(flag(KEY, { values: { global: 'OFF', markets: {}, orgs: {} }, hierarchyOff: ALL_OFF, cohortOff: { pilot: 'OFF' } }));
    expect(evaluateFlag(globalOffPlusAllLocal, KEY, ALL_CTX)).toEqual({ effective: false, reason: 'OFF_GLOBAL', scope: 'GLOBAL' });
    const cohortOffPlusNarrower = mapOf(flag(KEY, { cohortOff: { pilot: 'OFF' }, hierarchyOff: { USER: { user_1: 'OFF' }, BRANCH: { br_1: 'OFF' }, ROLE: { clinician: 'OFF' } } }));
    expect(evaluateFlag(cohortOffPlusNarrower, KEY, ALL_CTX)).toEqual({ effective: false, reason: 'OFF_COHORT', scope: 'COHORT' });
  });

  it('reports the first applicable local OFF in deterministic rank order when several local layers are OFF', () => {
    const ctx = ALL_CTX;
    const layers: LocalHierarchyScope[] = ['ENVIRONMENT', 'PRODUCT', 'PLAN', 'BRANCH', 'ROLE', 'USER'];
    const expected: Array<[string, EvalReason, EvalScope]> = [
      ['ENVIRONMENT', 'OFF_ENVIRONMENT', 'ENVIRONMENT'],
      ['PRODUCT', 'OFF_PRODUCT', 'PRODUCT'],
      ['PLAN', 'OFF_PLAN', 'PLAN'],
      ['COHORT', 'OFF_COHORT', 'COHORT'],
      ['BRANCH', 'OFF_BRANCH', 'BRANCH'],
      ['ROLE', 'OFF_ROLE', 'ROLE'],
      ['USER', 'OFF_USER', 'USER'],
    ];
    let remaining: LocalHierarchyScope[] = [...layers];
    let remainingCohort = true;
    for (const [scope, reason, expectedScope] of expected) {
      const hierarchyOff: LocalOffMap = {};
      for (const s of remaining) hierarchyOff[s] = ALL_OFF[s];
      const flagExtra: Partial<SnapshotFlag> = { hierarchyOff, ...(remainingCohort ? { cohortOff: { pilot: 'OFF' } } : {}) };
      expect(evaluateFlag(mapOf(flag(KEY, flagExtra)), KEY, ctx)).toEqual({ effective: false, reason, scope: expectedScope });
      if (scope === 'COHORT') remainingCohort = false;
      else remaining = remaining.filter((s) => s !== scope);
    }
    expect(evaluateFlag(mapOf(flag(KEY, { hierarchyOff: ALL_OFF, cohortOff: { pilot: 'OFF' } })), KEY, { ...ctx, environment: 'prod', product: 'kiorly', plan: 'lite', cohort: 'ga', branchId: 'br_2', role: 'admin', userId: 'user_2' })).toEqual({ effective: true, reason: 'ON' });
  });
});

describe('D-37 hierarchy: dependency inheritance', () => {
  it('an OFF on a dependency at a local level turns the dependent flag OFF (DEPENDENCY_OFF, blockedBy the dependency)', () => {
    const m = mapOf(
      flag(PARENT, { hierarchyOff: { USER: { user_1: 'OFF' }, ENVIRONMENT: { prod: 'OFF' } } }),
      flag(CHILD, { dependsOn: [PARENT] }),
    );
    expect(evaluateFlag(m, CHILD, { userId: 'user_1' })).toEqual({ effective: false, reason: 'DEPENDENCY_OFF', scope: 'DEPENDENCY', blockedBy: PARENT });
    expect(evaluateFlag(m, CHILD, { environment: 'prod' })).toEqual({ effective: false, reason: 'DEPENDENCY_OFF', scope: 'DEPENDENCY', blockedBy: PARENT });
    expect(evaluateFlag(m, CHILD, { userId: 'user_2', environment: 'test' })).toEqual({ effective: true, reason: 'ON' });
    expect(evaluateFlag(m, PARENT, { userId: 'user_1' })).toEqual({ effective: false, reason: 'OFF_USER', scope: 'USER' });
  });

  it('reports the deepest blocking ancestor in a transitive chain, and the flag’s own OFF before a dependency block', () => {
    const m = mapOf(
      flag(CHILD, { dependsOn: [MIDDLE], hierarchyOff: { ROLE: { clinician: 'OFF' } } }),
      flag(MIDDLE, { dependsOn: [PARENT] }),
      flag(PARENT, { hierarchyOff: { BRANCH: { br_1: 'OFF' } } }),
    );
    // Only the chain OFF applies.
    expect(evaluateFlag(m, CHILD, { branchId: 'br_1' })).toEqual({ effective: false, reason: 'DEPENDENCY_OFF', scope: 'DEPENDENCY', blockedBy: PARENT });
    // The child's own local OFF is reported first (contract evaluator checks own values before dependencies).
    expect(evaluateFlag(m, CHILD, { branchId: 'br_1', role: 'clinician' })).toEqual({ effective: false, reason: 'OFF_ROLE', scope: 'ROLE' });
    // Nothing applies.
    expect(evaluateFlag(m, CHILD, { branchId: 'br_2', role: 'admin' })).toEqual({ effective: true, reason: 'ON' });
  });

  it('propagates the existing COHORT layer through dependencies too (any-OFF-wins is not bypassed by calling a dependent flag)', () => {
    const m = mapOf(
      flag(PARENT, { cohortOff: { pilot: 'OFF' } }),
      flag(CHILD, { dependsOn: [PARENT] }),
    );
    expect(evaluateFlag(m, CHILD, { cohort: 'PILOT' })).toEqual({ effective: false, reason: 'DEPENDENCY_OFF', scope: 'DEPENDENCY', blockedBy: PARENT });
    expect(evaluateFlag(m, CHILD, { cohort: 'ga' })).toEqual({ effective: true, reason: 'ON' });
  });

  it('survives a cyclic dependsOn graph without hanging (the contracts evaluator already reports the cycle as DEPENDENCY_OFF)', () => {
    const m = mapOf(
      flag(PARENT, { dependsOn: [CHILD] }),
      flag(CHILD, { dependsOn: [PARENT], hierarchyOff: { USER: { user_1: 'OFF' } } }),
    );
    expect(evaluateFlag(m, PARENT, { userId: 'user_1' })).toMatchObject({ effective: false, reason: 'DEPENDENCY_OFF' });
    expect(evaluateFlag(m, CHILD, { userId: 'user_1' })).toMatchObject({ effective: false, reason: 'DEPENDENCY_OFF' });
    // The local walk itself never hangs on the cycle: the parent inherits CHILD's local USER OFF; CHILD's own OFF is its own verdict.
    expect(localOffVerdict(m, PARENT, { userId: 'user_1' })).toEqual({ effective: false, reason: 'DEPENDENCY_OFF', scope: 'DEPENDENCY', blockedBy: CHILD });
    expect(localOffVerdict(m, CHILD, { userId: 'user_1' })).toEqual({ effective: false, reason: 'OFF_USER', scope: 'USER' });
  });
});

describe('D-37 hierarchy: no bypass of authorization, clinical safeguards or commercial entitlements', () => {
  it('launch-locked (clinical/gate) flags stay AWAITING_GATE whatever the local context says — local layers can never enable', () => {
    const locked = mapOf(flag(KEY, { class: 'LAUNCH_LOCKED', launchLocked: true, gateSatisfied: false }));
    expect(evaluateFlag(locked, KEY, {})).toEqual({ effective: false, reason: 'AWAITING_GATE', scope: 'GATE' });
    expect(evaluateFlag(locked, KEY, ALL_CTX)).toEqual({ effective: false, reason: 'AWAITING_GATE', scope: 'GATE' });
    const lockedWithLocalOff = mapOf(flag(KEY, { class: 'LAUNCH_LOCKED', launchLocked: true, gateSatisfied: false, hierarchyOff: ALL_OFF, cohortOff: { pilot: 'OFF' } }));
    expect(evaluateFlag(lockedWithLocalOff, KEY, ALL_CTX)).toEqual({ effective: false, reason: 'AWAITING_GATE', scope: 'GATE' });
    // Gate evidence recorded: the same flag is then subject only to its local OFF layers.
    const unlocked = mapOf(flag(KEY, { class: 'LAUNCH_LOCKED', launchLocked: true, gateSatisfied: true, hierarchyOff: { USER: { user_1: 'OFF' } } }));
    expect(evaluateFlag(unlocked, KEY, {})).toEqual({ effective: true, reason: 'ON' });
    expect(evaluateFlag(unlocked, KEY, { userId: 'user_1' })).toEqual({ effective: false, reason: 'OFF_USER', scope: 'USER' });
  });

  it('commercial entitlement: entitled=false is NOT_ENTITLED whatever any scope says; a plan/role/user scope can never re-enable it', () => {
    const plain = mapOf(flag(KEY));
    expect(evaluateFlag(plain, KEY, { entitled: false })).toEqual({ effective: false, reason: 'NOT_ENTITLED', scope: 'ENTITLEMENT' });
    expect(evaluateFlag(plain, KEY, { entitled: false, ...ALL_CTX })).toEqual({ effective: false, reason: 'NOT_ENTITLED', scope: 'ENTITLEMENT' });
    expect(evaluateFlag(plain, KEY, { entitled: true, ...ALL_CTX })).toEqual({ effective: true, reason: 'ON' });
    // A plan-scoped override is not an entitlement: with entitlement present it still only narrows availability.
    const planOff = mapOf(flag(KEY, { hierarchyOff: { PLAN: { pro: 'OFF' } } }));
    expect(evaluateFlag(planOff, KEY, { entitled: true, plan: 'pro' })).toEqual({ effective: false, reason: 'OFF_PLAN', scope: 'PLAN' });
    expect(evaluateFlag(planOff, KEY, { entitled: false, plan: 'pro' })).toEqual({ effective: false, reason: 'NOT_ENTITLED', scope: 'ENTITLEMENT' });
    // No context value in ROLE/USER can grant anything: a role or user token alone leaves an untargeted flag exactly as it was.
    expect(evaluateFlag(plain, KEY, { role: 'super_admin', userId: 'founder' })).toEqual({ effective: true, reason: 'ON' });
  });

  it('dependencies: a parent OFF by gate/global/market/org stays OFF for every local context (no re-enable through a child)', () => {
    const cases: Array<[SnapshotFlag, EvalReason]> = [
      [flag(PARENT, { launchLocked: true, gateSatisfied: false }), 'DEPENDENCY_OFF'],
      [flag(PARENT, { values: { global: 'OFF', markets: {}, orgs: {} } }), 'DEPENDENCY_OFF'],
      [flag(PARENT, { values: { markets: { EG: 'OFF' }, orgs: {} } }), 'DEPENDENCY_OFF'],
      [flag(PARENT, { values: { markets: {}, orgs: { org_1: 'OFF' } } }), 'DEPENDENCY_OFF'],
    ];
    for (const [parent, reason] of cases) {
      const m = mapOf(parent, flag(CHILD, { dependsOn: [PARENT] }));
      expect(evaluateFlag(m, CHILD, ALL_CTX)).toEqual({ effective: false, reason, scope: 'DEPENDENCY', blockedBy: PARENT });
    }
  });

  it('is OFF-only: for every disabled contracts decision and every local context the result never becomes effective', () => {
    const bases: Array<{ flag: SnapshotFlag; ctx: EvalContext; reason: EvalReason }> = [
      { flag: flag(KEY, { values: { global: 'OFF', markets: {}, orgs: {} } }), ctx: {}, reason: 'OFF_GLOBAL' },
      { flag: flag(KEY, { values: { markets: { EG: 'OFF' }, orgs: {} } }), ctx: { market: 'EG' }, reason: 'OFF_MARKET' },
      { flag: flag(KEY, { values: { markets: {}, orgs: { org_1: 'OFF' } } }), ctx: { orgId: 'org_1' }, reason: 'OFF_ORG' },
      { flag: flag(KEY, { launchLocked: true, gateSatisfied: false }), ctx: {}, reason: 'AWAITING_GATE' },
      { flag: flag(KEY, { dependsOn: [PARENT] }), ctx: {}, reason: 'DEPENDENCY_OFF' },
    ];
    const localVariants: Array<{ flagExtra: Partial<SnapshotFlag>; ctx: EvalContext }> = [
      { flagExtra: {}, ctx: {} },
      { flagExtra: {}, ctx: ALL_CTX },
      { flagExtra: { hierarchyOff: ALL_OFF, cohortOff: { pilot: 'OFF' } }, ctx: ALL_CTX },
      { flagExtra: { hierarchyOff: { USER: { user_2: 'OFF' } } }, ctx: { userId: 'user_2' } },
      { flagExtra: { hierarchyOff: { PLAN: { pro: 'ON' as never } } }, ctx: { plan: 'pro' } },
    ];
    for (const base of bases) {
      for (const variant of localVariants) {
        const parent = flag(PARENT, { values: { global: 'OFF', markets: {}, orgs: {} } });
        const m = mapOf({ ...base.flag, ...variant.flagExtra }, parent);
        const r = evaluateFlag(m, KEY, { entitled: false, ...base.ctx, ...variant.ctx });
        if (r.effective) throw new Error(`local context enabled a disabled flag: ${JSON.stringify({ base: base.reason, variant, r })}`);
        expect(r.effective).toBe(false);
      }
    }
    // entitled=false stays NOT_ENTITLED for every local variant on an otherwise enabled flag.
    for (const variant of localVariants) {
      const m = mapOf(flag(KEY, variant.flagExtra));
      expect(evaluateFlag(m, KEY, { entitled: false, ...variant.ctx })).toEqual({ effective: false, reason: 'NOT_ENTITLED', scope: 'ENTITLEMENT' });
    }
  });

  it('an unknown flag stays UNKNOWN_FLAG and is never turned ON/OFF by local maps that do not exist for it', () => {
    expect(evaluateFlag(mapOf(flag(KEY)), 'kiorly.not_registered', ALL_CTX)).toEqual({ effective: true, reason: 'UNKNOWN_FLAG' });
  });
});

describe('D-37 hierarchy: definition opt-in (no existing flag gains a settable scope)', () => {
  it('a GMO flag allows GLOBAL/MARKET/ORG and ORG-derived COHORT only; every new local scope is rejected without opt-in', () => {
    const gmo = { scopes: ['GLOBAL', 'MARKET', 'ORG'] };
    expect(allowedScopeNames(gmo)).toEqual(['GLOBAL', 'MARKET', 'ORG', 'COHORT']);
    expect(allowsHierarchyScope(gmo, 'GLOBAL')).toBe(true);
    expect(allowsHierarchyScope(gmo, 'MARKET')).toBe(true);
    expect(allowsHierarchyScope(gmo, 'ORG')).toBe(true);
    expect(allowsHierarchyScope(gmo, 'COHORT')).toBe(true);
    expect(allowsHierarchyScope(gmo, 'PRODUCT')).toBe(false); // only in FLAG_CATALOGUE scope list, local scopes need opt-in
    for (const scope of LOCAL_HIERARCHY_SCOPES) expect(allowsHierarchyScope(gmo, scope)).toBe(false);
  });

  it('COHORT follows ORG exactly as before, and unknown/traversal scope names are never allowed', () => {
    const gm = { scopes: ['GLOBAL', 'MARKET'] };
    expect(allowsHierarchyScope(gm, 'COHORT')).toBe(false);
    expect(allowsHierarchyScope(gm, 'ORG')).toBe(false);
    expect(allowedScopeNames(gm)).toEqual(['GLOBAL', 'MARKET']);
    expect(allowsHierarchyScope({ scopes: ['GLOBAL', 'MARKET', 'ORG'] }, '')).toBe(false);
    expect(allowsHierarchyScope({ scopes: ['GLOBAL', 'MARKET', 'ORG'] }, 'COHORT ')).toBe(false);
    expect(allowsHierarchyScope({ scopes: ['GLOBAL', 'MARKET', 'ORG'] }, 'global')).toBe(false);
    expect(allowsHierarchyScope({ scopes: ['GLOBAL', 'MARKET', 'ORG'] }, '__proto__')).toBe(false);
    expect(allowsHierarchyScope({ scopes: ['GLOBAL', 'MARKET', 'ORG'] }, 'constructor')).toBe(false);
  });

  it('a definition opts in explicitly per local level; allowed list keeps stable scope order', () => {
    const opted = { scopes: ['GLOBAL', 'MARKET', 'ORG'], hierarchyScopes: ['ENVIRONMENT', 'USER'] as const };
    expect(allowsHierarchyScope(opted, 'ENVIRONMENT')).toBe(true);
    expect(allowsHierarchyScope(opted, 'USER')).toBe(true);
    expect(allowsHierarchyScope(opted, 'PRODUCT')).toBe(false);
    expect(allowsHierarchyScope(opted, 'PLAN')).toBe(false);
    expect(allowsHierarchyScope(opted, 'BRANCH')).toBe(false);
    expect(allowsHierarchyScope(opted, 'ROLE')).toBe(false);
    expect(allowedScopeNames(opted)).toEqual(['GLOBAL', 'MARKET', 'ORG', 'COHORT', 'ENVIRONMENT', 'USER']);
    // An opt-in never removes contract scopes or COHORT.
    expect(allowsHierarchyScope(opted, 'GLOBAL')).toBe(true);
    expect(allowsHierarchyScope(opted, 'COHORT')).toBe(true);
  });
});

