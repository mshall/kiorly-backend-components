import {
  ACTIVITY_SIGNAL_SCHEMA,
  availableActivitySignal,
  classifyActivityCoverage,
  filterMeaningfulUsageCandidates,
  isMeaningfulUsageEventKind,
  loginOptsFromActivitySignal,
  passportActivitySignalEnabled,
  passportActivitySignalLiveCutoverEnabled,
  resolvePassportActivitySignal,
  resolveUnavailableActivitySignal,
  unavailableActivitySignal,
} from './activity-signal-contract';

describe('R10-02 activity signal contract', () => {
  it('classifies NEVER_OBSERVED / NEVER_USED / UNKNOWN without inventing timestamps', () => {
    expect(
      classifyActivityCoverage({
        sourceAvailable: false,
        lastSuccessfulAuthAt: null,
        lastInteractiveSessionAt: null,
        lastMeaningfulUsageAt: null,
      }),
    ).toBe('UNKNOWN');

    expect(
      classifyActivityCoverage({
        sourceAvailable: true,
        lastSuccessfulAuthAt: null,
        lastInteractiveSessionAt: null,
        lastMeaningfulUsageAt: null,
      }),
    ).toBe('NEVER_OBSERVED');

    expect(
      classifyActivityCoverage({
        sourceAvailable: true,
        lastSuccessfulAuthAt: '2027-01-01T00:00:00Z',
        lastInteractiveSessionAt: null,
        lastMeaningfulUsageAt: null,
      }),
    ).toBe('NEVER_USED');

    expect(
      classifyActivityCoverage({
        sourceAvailable: true,
        lastSuccessfulAuthAt: '2027-01-01T00:00:00Z',
        lastInteractiveSessionAt: '2027-01-02T00:00:00Z',
        lastMeaningfulUsageAt: '2027-01-03T00:00:00Z',
      }),
    ).toBe('UNKNOWN');
  });

  it('excludes refresh / health / poll / M2M from meaningful usage kinds', () => {
    expect(isMeaningfulUsageEventKind('APPLICATION_ACTIVITY')).toBe(true);
    expect(isMeaningfulUsageEventKind('CONNECTION_LIVE')).toBe(true);
    expect(isMeaningfulUsageEventKind('TOKEN_REFRESH')).toBe(false);
    expect(isMeaningfulUsageEventKind('refresh-token')).toBe(false);
    expect(isMeaningfulUsageEventKind('HEALTH_CHECK')).toBe(false);
    expect(isMeaningfulUsageEventKind('POLL')).toBe(false);
    expect(isMeaningfulUsageEventKind('M2M')).toBe(false);
    expect(isMeaningfulUsageEventKind('CLIENT_CREDENTIALS')).toBe(false);
    expect(isMeaningfulUsageEventKind('SERVICE_ACCOUNT')).toBe(false);
    expect(isMeaningfulUsageEventKind('AUTH_TOKEN_REFRESH')).toBe(false);

    const kept = filterMeaningfulUsageCandidates([
      { kind: 'TOKEN_REFRESH', at: 'a' },
      { kind: 'CONNECTION_LIVE', at: 'b' },
      { kind: 'HEALTH', at: 'c' },
      { kind: 'M2M', at: 'd' },
      { kind: 'MARKETPLACE_BOOKING', at: 'e' },
    ]);
    expect(kept.map((c) => c.kind)).toEqual(['CONNECTION_LIVE', 'MARKETPLACE_BOOKING']);
  });

  it('maps UNAVAILABLE port → loginSourceAvailable false (ACTIVITY_UNKNOWN path)', () => {
    const opts = loginOptsFromActivitySignal(
      unavailableActivitySignal({
        orgRef: 'org-1',
        productKey: 'DENTAL',
        reason: 'ACTIVITY_SIGNAL_PORT_UNAVAILABLE',
      }),
    );
    expect(opts.loginSourceAvailable).toBe(false);
    expect(opts.lastLoginAt).toBeNull();
    expect(opts.coverage).toBe('UNKNOWN');
    expect(opts.detail).toBe('LOGIN_SOURCE_UNAVAILABLE');
  });

  it('maps AVAILABLE DTO fields into login opts without inventing missing timestamps', () => {
    const avail = availableActivitySignal({
      orgRef: 'org-1',
      productKey: 'CLINIC',
      lastSuccessfulAuthAt: '2027-05-01T12:00:00Z',
      lastInteractiveSessionAt: '2027-05-01T13:00:00Z',
      lastMeaningfulUsageAt: null,
      source: 'SYNTHETIC_FIXTURE',
      freshness: 'LIVE',
      coverage: 'NEVER_USED',
      detail: 'synthetic',
      eventKinds: ['LOGIN'],
    });
    expect(avail.signal.schema).toBe(ACTIVITY_SIGNAL_SCHEMA);
    const opts = loginOptsFromActivitySignal(avail);
    expect(opts.loginSourceAvailable).toBe(true);
    expect(opts.lastLoginAt).toBe('2027-05-01T12:00:00Z');
    expect(opts.lastInteractiveSessionAt).toBe('2027-05-01T13:00:00Z');
    expect(opts.signalMeaningfulUsageAt).toBeNull();
    expect(opts.coverage).toBe('NEVER_USED');
  });

  it('default resolver always returns UNAVAILABLE (honest default)', () => {
    const r = resolveUnavailableActivitySignal({ orgRef: 'org-x', productKey: 'LAB' });
    expect(r.status).toBe('UNAVAILABLE');
    expect(r.reason).toBe('ACTIVITY_SIGNAL_PORT_UNAVAILABLE');
    expect(r.evidence).toBe('BUILT');
  });

  it('Passport resolver fails closed: flag OFF and FA-18 cutover OFF; null means call signed client', () => {
    expect(passportActivitySignalEnabled({})).toBe(false);
    expect(passportActivitySignalLiveCutoverEnabled({})).toBe(false);

    const off = resolvePassportActivitySignal({ orgRef: 'org-y' }, {});
    expect(off?.status).toBe('UNAVAILABLE');
    expect(off?.reason).toBe('PASSPORT_ACTIVITY_SIGNAL_DISABLED');

    const noCutover = resolvePassportActivitySignal(
      { orgRef: 'org-y' },
      { PASSPORT_ACTIVITY_SIGNAL_ENABLED: 'true' },
    );
    expect(noCutover?.status).toBe('UNAVAILABLE');
    expect(noCutover?.reason).toBe('BLOCKED_FOUNDER_FA18_LIVE_CUTOVER_OFF');
    expect(noCutover?.evidence).toBe('BLOCKED_FOUNDER');

    const syntheticOk = resolvePassportActivitySignal(
      { orgRef: 'synth-y', syntheticOrg: true, hasCredentials: true },
      { PASSPORT_ACTIVITY_SIGNAL_ENABLED: 'true' },
    );
    expect(syntheticOk).toBeNull();

    const noCreds = resolvePassportActivitySignal(
      { orgRef: 'synth-y', syntheticOrg: true, hasCredentials: false },
      { PASSPORT_ACTIVITY_SIGNAL_ENABLED: 'true' },
    );
    expect(noCreds?.status).toBe('UNAVAILABLE');
    expect(noCreds?.reason).toBe('PASSPORT_ACTIVITY_SIGNAL_NOT_CONFIGURED');
  });
});
