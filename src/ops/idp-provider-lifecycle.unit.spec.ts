import { describe, expect, it } from '@jest/globals';
import {
  ALLOWED_LIFECYCLE_TRANSITIONS,
  assertGovernedLifecycleTransition,
  assertLifecycleTransition,
  IdpLifecycleTransitionError,
  isValidLifecycleTransition,
  IDP_PROVIDER_LIFECYCLE_STATES,
} from './idp-provider-lifecycle';

describe('IDP-07 provider lifecycle state machine', () => {
  it('documents DRAFT through ACTIVE and ROLLBACK_* states', () => {
    expect(IDP_PROVIDER_LIFECYCLE_STATES).toContain('DRAFT');
    expect(IDP_PROVIDER_LIFECYCLE_STATES).toContain('ACTIVE');
    expect(IDP_PROVIDER_LIFECYCLE_STATES).toContain('ROLLBACK_PENDING');
    expect(IDP_PROVIDER_LIFECYCLE_STATES).toContain('ROLLBACK_IN_PROGRESS');
    expect(IDP_PROVIDER_LIFECYCLE_STATES).toContain('ROLLED_BACK');
    expect(ALLOWED_LIFECYCLE_TRANSITIONS.length).toBeGreaterThan(10);
  });

  it('rejects invalid jumps (no boolean toggle DRAFT→ACTIVE)', () => {
    expect(isValidLifecycleTransition('DRAFT', 'ACTIVE')).toBe(false);
    expect(isValidLifecycleTransition('DRAFT', 'APPROVED')).toBe(false);
    expect(isValidLifecycleTransition('VALIDATED', 'ACTIVE')).toBe(false);
    expect(isValidLifecycleTransition('PENDING_APPROVAL', 'ACTIVE')).toBe(false);
    expect(() => assertLifecycleTransition('DRAFT', 'ACTIVE')).toThrow(IdpLifecycleTransitionError);
  });

  it('allows the governed happy path toward ACTIVE', () => {
    expect(isValidLifecycleTransition('DRAFT', 'PENDING_VALIDATION')).toBe(true);
    expect(isValidLifecycleTransition('PENDING_VALIDATION', 'VALIDATED')).toBe(true);
    expect(isValidLifecycleTransition('VALIDATED', 'PENDING_APPROVAL')).toBe(true);
    expect(isValidLifecycleTransition('PENDING_APPROVAL', 'APPROVED')).toBe(true);
    expect(isValidLifecycleTransition('APPROVED', 'ACTIVE')).toBe(true);
  });

  it('allows rollback path from ACTIVE', () => {
    expect(isValidLifecycleTransition('ACTIVE', 'ROLLBACK_PENDING')).toBe(true);
    expect(isValidLifecycleTransition('ROLLBACK_PENDING', 'ROLLBACK_IN_PROGRESS')).toBe(true);
    expect(isValidLifecycleTransition('ROLLBACK_IN_PROGRESS', 'ROLLED_BACK')).toBe(true);
    expect(isValidLifecycleTransition('ROLLED_BACK', 'DRAFT')).toBe(true);
  });

  it('enforces maker-checker: checker ≠ maker on approve', () => {
    expect(() =>
      assertGovernedLifecycleTransition({
        from: 'PENDING_APPROVAL',
        to: 'APPROVED',
        actorSub: 'maker_1',
        makerSub: 'maker_1',
      }),
    ).toThrow(/differ from maker/);

    expect(() =>
      assertGovernedLifecycleTransition({
        from: 'PENDING_APPROVAL',
        to: 'APPROVED',
        actorSub: 'checker_1',
        makerSub: 'maker_1',
      }),
    ).not.toThrow();
  });

  it('enforces activator ≠ maker/approver (no self-toggle activation)', () => {
    expect(() =>
      assertGovernedLifecycleTransition({
        from: 'APPROVED',
        to: 'ACTIVE',
        actorSub: 'maker_1',
        makerSub: 'maker_1',
        checkerSub: 'checker_1',
      }),
    ).toThrow(IdpLifecycleTransitionError);

    expect(() =>
      assertGovernedLifecycleTransition({
        from: 'APPROVED',
        to: 'ACTIVE',
        actorSub: 'activator_1',
        makerSub: 'maker_1',
        checkerSub: 'checker_1',
      }),
    ).not.toThrow();
  });

  it('enforces rollback checker ≠ proposer', () => {
    expect(() =>
      assertGovernedLifecycleTransition({
        from: 'ROLLBACK_PENDING',
        to: 'ROLLBACK_IN_PROGRESS',
        actorSub: 'proposer',
        makerSub: 'proposer',
      }),
    ).toThrow(/differ from proposer/);
  });
});
