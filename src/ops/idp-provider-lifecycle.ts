/**
 * IDP-07 — governed provider-registration lifecycle state machine (scaffolding).
 *
 * Activation is NEVER a boolean toggle. Providers move DRAFT → … → ACTIVE only through
 * validated, maker-checker-approved transitions. Rollback uses explicit ROLLBACK_* states.
 *
 * Distinct from IDP-04 operating modes (COGNITO_ONLY / COEXISTENCE / …): this machine tracks
 * the lifecycle of a provider *configuration revision* in Control Center before it can affect
 * routing. Passport / `@kiorly/idp-provider` remains the eventual SoR for live mode apply (IDP-08).
 */

export type IdpProviderLifecycleState =
  | 'DRAFT'
  | 'PENDING_VALIDATION'
  | 'VALIDATED'
  | 'PENDING_APPROVAL'
  | 'APPROVED'
  | 'ACTIVE'
  | 'REJECTED'
  | 'SUPERSEDED'
  | 'ROLLBACK_PENDING'
  | 'ROLLBACK_IN_PROGRESS'
  | 'ROLLED_BACK';

export const IDP_PROVIDER_LIFECYCLE_STATES: readonly IdpProviderLifecycleState[] = [
  'DRAFT',
  'PENDING_VALIDATION',
  'VALIDATED',
  'PENDING_APPROVAL',
  'APPROVED',
  'ACTIVE',
  'REJECTED',
  'SUPERSEDED',
  'ROLLBACK_PENDING',
  'ROLLBACK_IN_PROGRESS',
  'ROLLED_BACK',
] as const;

/** Allowed directed edges. Invalid jumps (e.g. DRAFT → ACTIVE) are rejected. */
export const ALLOWED_LIFECYCLE_TRANSITIONS: ReadonlyArray<
  readonly [IdpProviderLifecycleState, IdpProviderLifecycleState]
> = [
  ['DRAFT', 'PENDING_VALIDATION'],
  ['PENDING_VALIDATION', 'VALIDATED'],
  ['PENDING_VALIDATION', 'DRAFT'], // validation failed → revise
  ['VALIDATED', 'PENDING_APPROVAL'], // maker submits for checker
  ['VALIDATED', 'DRAFT'], // withdraw to edit
  ['PENDING_APPROVAL', 'APPROVED'], // checker approves (must differ from maker)
  ['PENDING_APPROVAL', 'REJECTED'],
  ['PENDING_APPROVAL', 'VALIDATED'], // withdraw approval request
  ['APPROVED', 'ACTIVE'], // explicit activation transition — not a boolean flag
  ['APPROVED', 'SUPERSEDED'],
  ['REJECTED', 'DRAFT'],
  ['ACTIVE', 'SUPERSEDED'],
  ['ACTIVE', 'ROLLBACK_PENDING'], // maker proposes rollback
  ['ROLLBACK_PENDING', 'ROLLBACK_IN_PROGRESS'], // checker approves rollback
  ['ROLLBACK_PENDING', 'ACTIVE'], // withdraw rollback proposal
  ['ROLLBACK_IN_PROGRESS', 'ROLLED_BACK'],
  ['ROLLBACK_IN_PROGRESS', 'ACTIVE'], // abort rollback (rare; audited)
  ['ROLLED_BACK', 'DRAFT'], // reopen as a new revision draft
] as const;

const LIFE_EDGE_SET = new Set(ALLOWED_LIFECYCLE_TRANSITIONS.map(([a, b]) => `${a}->${b}`));

export class IdpLifecycleTransitionError extends Error {
  readonly from: IdpProviderLifecycleState;
  readonly to: IdpProviderLifecycleState;
  readonly code: 'INVALID_LIFECYCLE_TRANSITION' | 'SELF_APPROVE_FORBIDDEN' | 'MAKER_REQUIRED' | 'CHECKER_REQUIRED';

  constructor(
    from: IdpProviderLifecycleState,
    to: IdpProviderLifecycleState,
    code: IdpLifecycleTransitionError['code'] = 'INVALID_LIFECYCLE_TRANSITION',
    detail?: string,
  ) {
    super(detail ?? `Rejected lifecycle transition ${from} -> ${to}`);
    this.name = 'IdpLifecycleTransitionError';
    this.from = from;
    this.to = to;
    this.code = code;
  }
}

export function isValidLifecycleTransition(
  from: IdpProviderLifecycleState,
  to: IdpProviderLifecycleState,
): boolean {
  if (from === to) return false; // no-op transitions are not activations
  return LIFE_EDGE_SET.has(`${from}->${to}`);
}

export function assertLifecycleTransition(
  from: IdpProviderLifecycleState,
  to: IdpProviderLifecycleState,
): void {
  if (!isValidLifecycleTransition(from, to)) {
    throw new IdpLifecycleTransitionError(
      from,
      to,
      'INVALID_LIFECYCLE_TRANSITION',
      `Rejected transition ${from} -> ${to}. Boolean toggle activation is not allowed; use governed edges only.`,
    );
  }
}

/** Transitions that require a second person (checker ≠ maker). */
export const CHECKER_REQUIRED_TARGETS: ReadonlySet<IdpProviderLifecycleState> = new Set([
  'APPROVED',
  'REJECTED',
  'ROLLBACK_IN_PROGRESS',
  'ACTIVE', // activation after APPROVED still needs a distinct activator in scaffolding (step-up + not maker)
]);

/** Transitions that record the maker (submitter). */
export const MAKER_TARGETS: ReadonlySet<IdpProviderLifecycleState> = new Set([
  'PENDING_VALIDATION',
  'PENDING_APPROVAL',
  'ROLLBACK_PENDING',
]);

export type LifecycleTransitionContext = {
  from: IdpProviderLifecycleState;
  to: IdpProviderLifecycleState;
  actorSub: string;
  /** Who submitted the pending approval / rollback proposal (if any). */
  makerSub?: string | null;
  /** Who last approved (if any). */
  checkerSub?: string | null;
};

/**
 * Validate edge + maker-checker scaffolding.
 * - PENDING_APPROVAL → APPROVED/REJECTED: actor must differ from maker.
 * - APPROVED → ACTIVE: actor must differ from the approver (and preferably from maker).
 * - ROLLBACK_PENDING → ROLLBACK_IN_PROGRESS: actor must differ from rollback proposer.
 */
export function assertGovernedLifecycleTransition(ctx: LifecycleTransitionContext): void {
  assertLifecycleTransition(ctx.from, ctx.to);

  if (ctx.from === 'PENDING_APPROVAL' && (ctx.to === 'APPROVED' || ctx.to === 'REJECTED')) {
    if (!ctx.makerSub) {
      throw new IdpLifecycleTransitionError(ctx.from, ctx.to, 'MAKER_REQUIRED', 'Approval requires a recorded maker');
    }
    if (ctx.actorSub === ctx.makerSub) {
      throw new IdpLifecycleTransitionError(
        ctx.from,
        ctx.to,
        'SELF_APPROVE_FORBIDDEN',
        'Checker must differ from maker (trusted-approval scaffolding)',
      );
    }
  }

  if (ctx.from === 'APPROVED' && ctx.to === 'ACTIVE') {
    if (ctx.checkerSub && ctx.actorSub === ctx.checkerSub) {
      throw new IdpLifecycleTransitionError(
        ctx.from,
        ctx.to,
        'SELF_APPROVE_FORBIDDEN',
        'Activator must differ from approver (no boolean self-toggle)',
      );
    }
    if (ctx.makerSub && ctx.actorSub === ctx.makerSub) {
      throw new IdpLifecycleTransitionError(
        ctx.from,
        ctx.to,
        'SELF_APPROVE_FORBIDDEN',
        'Activator must differ from maker',
      );
    }
  }

  if (ctx.from === 'ROLLBACK_PENDING' && ctx.to === 'ROLLBACK_IN_PROGRESS') {
    if (!ctx.makerSub) {
      throw new IdpLifecycleTransitionError(ctx.from, ctx.to, 'MAKER_REQUIRED', 'Rollback approval requires a proposer');
    }
    if (ctx.actorSub === ctx.makerSub) {
      throw new IdpLifecycleTransitionError(
        ctx.from,
        ctx.to,
        'SELF_APPROVE_FORBIDDEN',
        'Rollback checker must differ from proposer',
      );
    }
  }
}

export type ProviderLifecycleRecord = {
  id: string;
  provider: 'cognito' | 'keycloak';
  revision: number;
  state: IdpProviderLifecycleState;
  makerSub: string | null;
  checkerSub: string | null;
  updatedAt: string;
  updatedBy: string;
  note: string | null;
};

export function parseLifecycleState(raw: string): IdpProviderLifecycleState {
  const v = raw.trim().toUpperCase() as IdpProviderLifecycleState;
  if (!(IDP_PROVIDER_LIFECYCLE_STATES as readonly string[]).includes(v)) {
    throw new Error(`Unknown IdP lifecycle state: ${raw}`);
  }
  return v;
}
