import {
  PASSPORT_ACTIVITY_DISABLED_REASON,
  PASSPORT_ACTIVITY_FA18_REASON,
  PASSPORT_ACTIVITY_NO_CREDENTIALS_REASON,
  PASSPORT_ACTIVITY_UNREACHABLE_REASON,
} from './activity-signal-contract';
import { isSyntheticActivityOrgRef, resolvePassportOrgActivity } from './passport-activity-signal';

describe('R11-04 Passport activity resolve (signed consume)', () => {
  it('recognises synthetic org refs', () => {
    expect(isSyntheticActivityOrgRef('synth-org-a')).toBe(true);
    expect(isSyntheticActivityOrgRef('org_live')).toBe(false);
  });

  it('fails closed when flag OFF', async () => {
    const fetchBatch = jest.fn();
    const r = await resolvePassportOrgActivity({
      orgRef: 'synth-a',
      configured: true,
      fetchBatch,
      env: {},
    });
    expect(r.status).toBe('UNAVAILABLE');
    if (r.status === 'UNAVAILABLE') expect(r.reason).toBe(PASSPORT_ACTIVITY_DISABLED_REASON);
    expect(fetchBatch).not.toHaveBeenCalled();
  });

  it('does not attribute live org without FA-18 cutover (ACTIVITY_UNKNOWN path)', async () => {
    const fetchBatch = jest.fn();
    const r = await resolvePassportOrgActivity({
      orgRef: 'org_customer_a',
      productKey: 'CLINIC',
      configured: true,
      fetchBatch,
      env: { PASSPORT_ACTIVITY_SIGNAL_ENABLED: 'true' },
    });
    expect(r.status).toBe('UNAVAILABLE');
    if (r.status === 'UNAVAILABLE') {
      expect(r.reason).toBe(PASSPORT_ACTIVITY_FA18_REASON);
      expect(r.evidence).toBe('BLOCKED_FOUNDER');
    }
    expect(fetchBatch).not.toHaveBeenCalled();
  });

  it('maps login for synth-org-a without leaking to synth-org-b', async () => {
    const fetchBatch = jest.fn(async ({ orgRefs }: { orgRefs: string[] }) => ({
      schema: 'kiorly.activity-signal.v1',
      apiVersion: 'v1',
      missing: [] as string[],
      signals: orgRefs.map((orgRef) =>
        orgRef === 'synth-org-a'
          ? {
              schema: 'kiorly.activity-signal.v1',
              orgRef,
              productKey: 'DENTAL',
              lastSuccessfulAuthAt: '2026-06-01T12:00:00.000Z',
              lastInteractiveSessionAt: '2026-06-01T13:00:00.000Z',
              lastMeaningfulUsageAt: null,
              source: 'SYNTHETIC_FIXTURE',
              freshness: 'LIVE',
              coverage: 'NEVER_USED',
              detail: 'OK',
              eventKinds: ['LOGIN'],
            }
          : {
              schema: 'kiorly.activity-signal.v1',
              orgRef,
              productKey: 'DENTAL',
              lastSuccessfulAuthAt: null,
              lastInteractiveSessionAt: null,
              lastMeaningfulUsageAt: null,
              source: 'SYNTHETIC_FIXTURE',
              freshness: 'LIVE',
              coverage: 'NEVER_OBSERVED',
              detail: 'NEVER_OBSERVED',
              eventKinds: [],
            },
      ),
    }));

    const a = await resolvePassportOrgActivity({
      orgRef: 'synth-org-a',
      productKey: 'DENTAL',
      configured: true,
      fetchBatch,
      env: { PASSPORT_ACTIVITY_SIGNAL_ENABLED: 'true' },
    });
    const b = await resolvePassportOrgActivity({
      orgRef: 'synth-org-b',
      productKey: 'DENTAL',
      configured: true,
      fetchBatch,
      env: { PASSPORT_ACTIVITY_SIGNAL_ENABLED: 'true' },
    });
    expect(a.status).toBe('AVAILABLE');
    expect(b.status).toBe('AVAILABLE');
    if (a.status === 'AVAILABLE' && b.status === 'AVAILABLE') {
      expect(a.signal.lastSuccessfulAuthAt).toBe('2026-06-01T12:00:00.000Z');
      expect(b.signal.lastSuccessfulAuthAt).toBeNull();
      expect(b.signal.coverage).toBe('NEVER_OBSERVED');
    }
  });

  it('returns NOT_CONFIGURED when credentials missing', async () => {
    const r = await resolvePassportOrgActivity({
      orgRef: 'synth-x',
      configured: false,
      fetchBatch: jest.fn(),
      env: { PASSPORT_ACTIVITY_SIGNAL_ENABLED: 'true' },
    });
    expect(r.status).toBe('UNAVAILABLE');
    if (r.status === 'UNAVAILABLE') expect(r.reason).toBe(PASSPORT_ACTIVITY_NO_CREDENTIALS_REASON);
  });

  it('maps unreachable Passport → ACTIVITY_UNKNOWN (UNAVAILABLE), never fake zeros', async () => {
    const r = await resolvePassportOrgActivity({
      orgRef: 'synth-down',
      configured: true,
      fetchBatch: async () => {
        throw new Error('down');
      },
      env: { PASSPORT_ACTIVITY_SIGNAL_ENABLED: 'true' },
    });
    expect(r.status).toBe('UNAVAILABLE');
    if (r.status === 'UNAVAILABLE') expect(r.reason).toBe(PASSPORT_ACTIVITY_UNREACHABLE_REASON);
  });
});
