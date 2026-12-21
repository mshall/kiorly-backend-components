import { DEFAULT_RULES, depositRuleApplies, expiryOf, fill, isLateCancel, ownsKey, providerKeyOf, summarise, validateRules, type FactLike } from './reliability-core';

const NOW = new Date('2027-06-01T10:00:00Z');
const day = (d: number) => new Date(NOW.getTime() - d * 86400_000);
const f = (kind: string, daysAgo: number, o: Partial<FactLike> = {}): FactLike => ({ kind, occurredAt: day(daysAgo), status: 'ACTIVE', urgent: false, expiresAt: expiryOf(day(daysAgo), 12), providerKey: 'CLINIC:-:tn_1', ...o });

describe('reliability rules (pure)', () => {
  it('NEW below the minimum, RELIABLE with nothing negative, NOTE with factual text', () => {
    expect(summarise([f('ATTENDED', 1)], DEFAULT_RULES, NOW)).toMatchObject({ indicator: 'NEW', label: { en: 'New' } });
    expect(summarise([], DEFAULT_RULES, NOW).indicator).toBe('NEW');
    expect(summarise([f('ATTENDED', 1), f('ATTENDED', 2), f('ATTENDED', 3)], DEFAULT_RULES, NOW)).toMatchObject({ indicator: 'RELIABLE', label: { en: 'Reliable', ar: 'ملتزم بالمواعيد' } });
    const s = summarise([f('ATTENDED', 1), f('NO_SHOW', 2), f('NO_SHOW', 3), f('ATTENDED', 4), f('ATTENDED', 5), f('ATTENDED', 6)], DEFAULT_RULES, NOW);
    expect(s).toMatchObject({ indicator: 'NOTE', noShows: 2, bookingsConsidered: 6 });
    expect(s.label.en).toBe('2 no-shows in the last 6 bookings');
    expect(s.label.ar).toBe('عدم حضور: 2 من آخر 6 حجوزات');
    expect(summarise([f('NO_SHOW', 1)], DEFAULT_RULES, NOW).label.en).toBe('1 no-show in the last 1 bookings');
  });
  it('a single negative makes NOTE even for a new patient (facts, not a score)', () => {
    expect(summarise([f('LATE_CANCEL', 1)], DEFAULT_RULES, NOW)).toMatchObject({ indicator: 'NOTE', label: { en: '1 late cancellation in the last 1 bookings' } });
    expect(summarise([f('PAYMENT_OVERDUE', 1), f('ATTENDED', 2)], DEFAULT_RULES, NOW).label.en).toBe('1 overdue payment');
  });
  it('disputed, excused, removed, expired and urgent facts never count', () => {
    for (const o of [{ status: 'DISPUTED' }, { status: 'EXCUSED' }, { status: 'REMOVED' }, { urgent: true }, { expiresAt: day(1) }])
      expect([o, summarise([f('NO_SHOW', 2, o)], DEFAULT_RULES, NOW).noShows]).toEqual([o, 0]);
  });
  it('the month window and the last-X-bookings window both apply', () => {
    expect(summarise([f('NO_SHOW', 400, { expiresAt: day(-1) })], DEFAULT_RULES, NOW).noShows).toBe(0); // outside 12 months even if not yet purged
    expect(summarise([f('NO_SHOW', 100)], { ...DEFAULT_RULES, windowMonths: 3 }, NOW).noShows).toBe(0);
    const facts = [f('ATTENDED', 1), f('ATTENDED', 2), f('ATTENDED', 3), f('NO_SHOW', 4)];
    expect(summarise(facts, { ...DEFAULT_RULES, windowBookings: 3 }, NOW)).toMatchObject({ indicator: 'RELIABLE', bookingsConsidered: 3, noShows: 0 });
  });
  it('badge: earned only with enough attended visits and nothing negative', () => {
    const five = [1, 2, 3, 4, 5].map((d) => f('ATTENDED', d));
    expect(summarise(five, DEFAULT_RULES, NOW).badgeEarned).toBe(true);
    expect(summarise([...five, f('NO_SHOW', 6)], DEFAULT_RULES, NOW).badgeEarned).toBe(false);
    expect(summarise(five.slice(0, 4), DEFAULT_RULES, NOW).badgeEarned).toBe(false);
  });
  it('deposit: advised at the threshold, never for URGENT or EMERGENCY', () => {
    const s = summarise([f('NO_SHOW', 1), f('NO_SHOW', 2)], DEFAULT_RULES, NOW);
    expect(s.depositAdvised).toBe(true);
    expect(depositRuleApplies(s, 'ROUTINE')).toBe(true);
    expect(depositRuleApplies(s, null)).toBe(true);
    expect(depositRuleApplies(s, 'URGENT')).toBe(false);
    expect(depositRuleApplies(s, 'EMERGENCY')).toBe(false);
    expect(summarise([f('NO_SHOW', 1)], DEFAULT_RULES, NOW).depositAdvised).toBe(false);
  });
  it('late cancellation window per provider type', () => {
    const start = new Date('2027-06-02T10:00:00Z');
    expect(isLateCancel(new Date('2027-06-02T08:00:00Z'), start, 24)).toBe(true);
    expect(isLateCancel(new Date('2027-05-31T08:00:00Z'), start, 24)).toBe(false);
    expect(isLateCancel(new Date('2027-06-02T08:00:00Z'), start, 0)).toBe(false);
  });
  it('provider keys: a caller owns only its own organisation', () => {
    expect(providerKeyOf('CLINIC', null, 'tn_1')).toBe('CLINIC:-:tn_1');
    expect(ownsKey({ product: 'CLINIC', orgRef: 'tn_1' }, 'CLINIC:-:tn_1')).toBe(true);
    expect(ownsKey({ product: 'CLINIC', orgRef: 'tn_1' }, 'NURSE:-:tn_1')).toBe(true);
    expect(ownsKey({ product: 'CLINIC', orgRef: 'tn_1' }, 'CLINIC:-:tn_2')).toBe(false);
    expect(ownsKey({ product: 'CLINIC', orgRef: 'tn_1' }, 'DENTAL:tn_1:x')).toBe(false);
    expect(ownsKey({ product: 'DENTAL', orgRef: 'pr_d' }, 'DENTAL:pr_d:org-a')).toBe(true);
    expect(ownsKey({ product: 'DENTAL', orgRef: 'pr_d' }, 'RADIOLOGY:pr_d:org-a')).toBe(false);
    expect(ownsKey({ product: 'RADIOLOGY', orgRef: 'pr_r' }, 'RADIOLOGY:pr_x:org-a')).toBe(false);
  });
  it('config validation: bounds, provider types, both languages', () => {
    expect(validateRules({ windowMonths: 12, windowBookings: 10 })).toEqual([]);
    expect(validateRules({ windowMonths: 0 })).toHaveLength(1);
    expect(validateRules({ windowBookings: 1.5 })).toHaveLength(1);
    expect(validateRules({ lateCancelHours: { CLINIC: 200 } })).toHaveLength(1);
    expect(validateRules({ lateCancelHours: { SPA: 2 } as never })).toHaveLength(1);
    expect(validateRules({ wording: { ...DEFAULT_RULES.wording, NEW: { en: 'New', ar: '' } } })).toHaveLength(1);
  });
  it('wording placeholders and plurals', () => {
    expect(fill('{n} {n:visit|visits} of {total}', { n: 1, total: 4 })).toBe('1 visit of 4');
    expect(fill('{n} {n:visit|visits} of {total}', { n: 3, total: 4 })).toBe('3 visits of 4');
  });
  it('expiry is the occurrence date plus the window', () => {
    expect(expiryOf(new Date('2027-01-15T00:00:00Z'), 12).toISOString()).toBe('2028-01-15T00:00:00.000Z');
  });
});
