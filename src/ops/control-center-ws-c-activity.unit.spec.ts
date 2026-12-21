import { activityOf } from './control-center-provider-360';
import type { CsOrgFacts } from './control-center-customer-success';

const NOW = new Date('2027-06-01T00:00:00Z');
const base = (o: Partial<CsOrgFacts>): CsOrgFacts => ({
  orgRef: 'SYN-ORG-1', market: 'EG', product: 'CLINIC', name: 'SYN', nameAr: null, canonicalOrgId: null, application: null, connection: null,
  listings: { live: 0, paused: 0, hasFees: false, hasNextSlot: false }, bookingsInWindow: 0, firstBookingAt: null, verticalBookingsInWindow: 0, firstVerticalBookingAt: null,
  integrationEventsInWindow: 0, firstIntegrationEventAt: null, partnerRegistrationActive: null, openSignals: [], activationScore: null, support: { open: 0, high: 0 },
  tasks: { openTasks: 0, openEscalations: 0, highEscalations: 0, overdue: 0 }, account: null, ...o,
} as CsOrgFacts);

describe('WS-C C-009: activity is never fabricated from window counts', () => {
  it('a booking somewhere in the 30-day window does not become "last used now" and never reads ACTIVE', () => {
    const a = activityOf(base({ bookingsInWindow: 1 }), { loginSourceAvailable: false }, NOW);
    expect(a.lastMeaningfulUsage.at).not.toBe(NOW.toISOString());
    expect(Date.parse(a.lastMeaningfulUsage.at as string)).toBeLessThanOrEqual(NOW.getTime() - 29 * 86_400_000);
    expect(a.lastMeaningfulUsage.sourceDetail).toBe('WINDOW_LOWER_BOUND_EXACT_TIME_UNKNOWN');
    expect(a.activityStatus).toBe('STALE');
  });
  it('an exact recent operational timestamp still reads ACTIVE, and no signal at all stays ACTIVITY_UNKNOWN (never zero days)', () => {
    const recent = new Date(NOW.getTime() - 2 * 86_400_000).toISOString();
    expect(activityOf(base({ firstBookingAt: recent }), {}, NOW).activityStatus).toBe('ACTIVE');
    const none = activityOf(base({}), {}, NOW);
    expect(none.activityStatus).toBe('ACTIVITY_UNKNOWN');
    expect(none.lastLogin.at).toBeNull();
  });
});
