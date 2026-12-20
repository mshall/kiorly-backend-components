import {
  FOLLOWUP_MAX_ATTEMPTS,
  boundedTake,
  followupRetryDelayMs,
  followupRetryableFailure,
  followupSchedulerJobsAllowed,
  nextCursor,
} from './provider-followup-scheduler';
import { triggerMatches } from './provider-followup';
import { earliestCredentialExpiry } from './provider-followup-facts';

describe('R11-09 follow-up scheduler helpers', () => {
  it('stays off unless both JOBS_ENABLED and the follow-up flag are on', () => {
    expect(followupSchedulerJobsAllowed({}, false)).toBe(false);
    expect(followupSchedulerJobsAllowed({ CONTROL_CENTER_PROVIDER_FOLLOWUP_AUTOMATION_ENABLED: 'true' }, false)).toBe(
      false,
    );
    expect(followupSchedulerJobsAllowed({}, true)).toBe(false);
    expect(
      followupSchedulerJobsAllowed({ CONTROL_CENTER_PROVIDER_FOLLOWUP_AUTOMATION_ENABLED: 'true' }, true),
    ).toBe(true);
  });

  it('computes bounded retries and refuses retry of stale-fact failures', () => {
    expect(followupRetryDelayMs(0)).toBe(60_000);
    expect(followupRetryDelayMs(2)).toBe(240_000);
    expect(followupRetryableFailure('FACTS_STALE_ON_EXECUTE')).toBe(false);
    expect(followupRetryableFailure('FORBIDDEN_ACTION_GUARD')).toBe(false);
    expect(followupRetryableFailure('EXECUTE_ERROR')).toBe(true);
    expect(FOLLOWUP_MAX_ATTEMPTS).toBe(5);
    expect(boundedTake('nope', 25, 50)).toBe(25);
    expect(nextCursor(['a', 'b'], null)).toBe('b');
  });

  it('matches new triggers only when authoritative facts exist', () => {
    const now = new Date('2026-12-15T00:00:00Z');
    expect(triggerMatches('NEW_PROVIDER', {}, now).reason).toBe('NEW_PROVIDER_UNAVAILABLE');
    expect(
      triggerMatches('NEW_PROVIDER', { activatedAt: '2026-12-10T00:00:00Z' }, now, { newProviderDays: 14 }).match,
    ).toBe(true);
    expect(triggerMatches('CREDENTIAL_EXPIRING', { credentialFactsAvailable: false }, now).reason).toBe(
      'CREDENTIAL_FACTS_UNAVAILABLE',
    );
    expect(
      triggerMatches(
        'CREDENTIAL_EXPIRING',
        { credentialFactsAvailable: true, credentialExpiresOn: '2026-12-20' },
        now,
        { nearingDays: 14 },
      ).match,
    ).toBe(true);
    expect(triggerMatches('SUPPORT_SLA_BREACH', { supportSlaAvailable: false }, now).reason).toBe(
      'SUPPORT_SLA_UNAVAILABLE',
    );
    expect(triggerMatches('SUPPORT_SLA_BREACH', { supportSlaAvailable: true, supportSlaBreached: true }, now).match).toBe(
      true,
    );
    expect(triggerMatches('MIGRATION_BLOCKED', {}, now).reason).toBe('MIGRATION_FACTS_UNAVAILABLE');
    expect(
      triggerMatches(
        'MIGRATION_BLOCKED',
        {
          prospectStage: 'MIGRATION_ASSESSMENT',
          migrationAssessmentStatus: 'IN_PROGRESS',
          prospectUpdatedAt: '2026-11-01T00:00:00Z',
        },
        now,
        { staleDays: 14 },
      ).match,
    ).toBe(true);
    expect(triggerMatches('CUSTOMER_REACTIVATED', {}, now).reason).toBe('REACTIVATION_FACTS_UNAVAILABLE');
    expect(
      triggerMatches('CUSTOMER_REACTIVATED', { reEngagedAt: '2026-12-10T00:00:00Z' }, now, { reactivatedDays: 14 })
        .match,
    ).toBe(true);
    expect(triggerMatches('ONBOARDING_INCOMPLETE', { registrationComplete: false }, now).match).toBe(true);
  });

  it('reads earliest verified credential expiry without inventing dates', () => {
    expect(earliestCredentialExpiry(null)).toBeNull();
    expect(
      earliestCredentialExpiry({
        tasks: {
          licence: { status: 'VERIFIED', expiresOn: '2027-02-01' },
          other: { status: 'VERIFIED', expiresOn: '2027-01-10' },
          draft: { status: 'UNVERIFIED', expiresOn: '2026-01-01' },
        },
      }),
    ).toBe('2027-01-10');
  });
});
