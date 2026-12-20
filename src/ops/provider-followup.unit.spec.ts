import {
  FORBIDDEN_FOLLOWUP_ACTIONS,
  PROVIDER_FOLLOWUP_ENABLE_ENV,
  buildIdempotencyKey,
  inCooldown,
  planFollowupRule,
  providerFollowupAutomationDenial,
  providerFollowupAutomationEnabled,
  triggerMatches,
} from './provider-followup';
import { parseFollowupEvalMode, stripClientFactsForExecution } from './provider-followup-facts';

describe('R10-20 provider follow-up pure rules', () => {
  it('flag defaults OFF', () => {
    expect(providerFollowupAutomationEnabled({})).toBe(false);
    expect(providerFollowupAutomationDenial({})?.key).toBe(PROVIDER_FOLLOWUP_ENABLE_ENV);
  });

  it('blocks financial mutation and live external messaging at plan time', () => {
    expect(planFollowupRule({
      key: 'bad-finance',
      triggerKind: 'FAILED_PAYMENT',
      title: 'Auto refund',
      allowFinancialMutation: true,
    }).ok).toBe(false);
    expect(planFollowupRule({
      key: 'bad-msg',
      triggerKind: 'TRIAL_EXPIRED',
      title: 'Blast SMS',
      allowExternalMessaging: true,
    }).ok).toBe(false);
    expect(FORBIDDEN_FOLLOWUP_ACTIONS).toContain('AUTO_DISCOUNT');
  });

  it('defaults new rules to disabled + requiresApproval + INTERNAL_TASK', () => {
    const p = planFollowupRule({
      key: 'registration-incomplete',
      triggerKind: 'REGISTRATION_INCOMPLETE',
      title: 'Complete registration',
    });
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.rule.enabled).toBe(false);
    expect(p.rule.requiresApproval).toBe(true);
    expect(p.rule.actionKind).toBe('INTERNAL_TASK');
  });

  it('matches deterministic triggers and refuses inventing activity for PAYING_INACTIVE', () => {
    const now = new Date('2026-12-15T00:00:00Z');
    expect(triggerMatches('REGISTRATION_INCOMPLETE', { registrationComplete: false }, now).match).toBe(true);
    expect(triggerMatches('ONBOARDING_INCOMPLETE', { registrationComplete: false }, now).match).toBe(true);
    expect(triggerMatches('NEW_PROVIDER', {}, now).reason).toBe('NEW_PROVIDER_UNAVAILABLE');
    expect(triggerMatches('TRIAL_EXPIRED', { trialEndsAt: '2026-12-01T00:00:00Z' }, now).match).toBe(true);
    expect(triggerMatches('NO_FIRST_USAGE', { registrationComplete: true, firstUsageAt: null }, now).match).toBe(true);
    expect(
      triggerMatches('PAYING_INACTIVE', { paying: true, activityAvailable: false }, now).reason,
    ).toBe('ACTIVITY_UNKNOWN_NO_INVENT');
    expect(
      triggerMatches(
        'PAYING_INACTIVE',
        { paying: true, activityAvailable: true, lastMeaningfulUsageAt: '2026-01-01T00:00:00Z' },
        now,
        { inactiveDays: 21 },
      ).match,
    ).toBe(true);
  });

  it('builds idempotency keys and respects cooldown', () => {
    expect(buildIdempotencyKey('{triggerKind}:{targetRef}:{day}', 'TRIAL_EXPIRED', 'org-1', '2026-12-15')).toBe(
      'TRIAL_EXPIRED:org-1:2026-12-15',
    );
    const now = new Date('2026-12-15T12:00:00Z');
    expect(inCooldown(new Date('2026-12-15T10:00:00Z'), 24, now)).toBe(true);
    expect(inCooldown(new Date('2026-12-01T00:00:00Z'), 24, now)).toBe(false);
  });

  it('R11-05: execution defaults and strips client facts (trust boundary)', () => {
    expect(parseFollowupEvalMode(undefined)).toBe('execution');
    expect(stripClientFactsForExecution({ paying: true, registrationComplete: false })).toEqual({});
  });
});
