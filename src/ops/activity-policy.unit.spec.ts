import {
  ACTIVITY_POLICY_ENABLE_ENV,
  DEFAULT_ACTIVITY_THRESHOLDS,
  activityPolicyDenial,
  activityPolicyEnabled,
  classifyActivityBucket,
  proposedDefaultPolicyPayload,
  signalInputFromActivityPort,
  validateThresholds,
} from './activity-policy';

describe('R10-19 activity policy pure rules', () => {
  it('flag defaults OFF', () => {
    expect(activityPolicyEnabled({})).toBe(false);
    expect(activityPolicyDenial({})?.key).toBe(ACTIVITY_POLICY_ENABLE_ENV);
  });

  it('proposed defaults are labelled PROPOSED_DEFAULT (not immutable)', () => {
    const d = proposedDefaultPolicyPayload('CLINIC');
    expect(d.marker).toBe('PROPOSED_DEFAULT');
    expect(d.meaningfulActivityKinds.length).toBeGreaterThan(0);
    expect(d.productMilestones).toContain('CONNECTION_LIVE');
  });

  it('rejects unordered thresholds', () => {
    const bad = validateThresholds({ recentlyActiveDays: 10, activeDays: 5, atRiskDays: 20, inactiveDays: 30 });
    expect(bad).toEqual(expect.objectContaining({ error: expect.stringContaining('ordered') }));
  });

  it('preserves ACTIVITY_UNKNOWN when signal unavailable (no invent)', () => {
    const r = classifyActivityBucket({ available: false, unavailableReason: 'PORT_UNAVAILABLE' });
    expect(r.bucket).toBe('ACTIVITY_UNKNOWN');
    expect(r.usedAt).toBeNull();
    expect(r.source).toBe('UNAVAILABLE');
  });

  it('maps ActivitySignalPort UNAVAILABLE without inventing timestamps', () => {
    const input = signalInputFromActivityPort({ status: 'UNAVAILABLE', reason: 'FA-18' });
    expect(input.available).toBe(false);
    const r = classifyActivityBucket(input, DEFAULT_ACTIVITY_THRESHOLDS, new Date('2026-12-15T00:00:00Z'));
    expect(r.bucket).toBe('ACTIVITY_UNKNOWN');
  });

  it('classifies meaningful usage into configurable buckets', () => {
    const now = new Date('2026-12-15T00:00:00Z');
    const recent = classifyActivityBucket(
      { available: true, lastMeaningfulUsageAt: '2026-12-14T00:00:00Z', eventKinds: ['MARKETPLACE_BOOKING'] },
      DEFAULT_ACTIVITY_THRESHOLDS,
      now,
      ['MARKETPLACE_BOOKING'],
    );
    expect(recent.bucket).toBe('RECENTLY_ACTIVE');

    const dormant = classifyActivityBucket(
      { available: true, lastMeaningfulUsageAt: '2026-01-01T00:00:00Z', eventKinds: ['MARKETPLACE_BOOKING'] },
      DEFAULT_ACTIVITY_THRESHOLDS,
      now,
    );
    expect(dormant.bucket).toBe('DORMANT');
  });

  it('login-only never upgrades to ACTIVE/RECENTLY_ACTIVE', () => {
    const r = classifyActivityBucket(
      { available: true, lastSuccessfulAuthAt: '2026-12-14T00:00:00Z', lastMeaningfulUsageAt: null },
      DEFAULT_ACTIVITY_THRESHOLDS,
      new Date('2026-12-15T00:00:00Z'),
    );
    expect(r.source).toBe('LOGIN_ONLY');
    expect(['AT_RISK', 'INACTIVE', 'DORMANT']).toContain(r.bucket);
  });
});
