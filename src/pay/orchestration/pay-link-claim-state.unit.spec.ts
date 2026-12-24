import { type LinkClaimState, allowsNewLink, deriveLinkClaimState, isLegalLinkTransition, recoveryFor } from './pay-link-claim-state';

/** AH-C1.e: the claim state is DERIVED from owner rows (nothing stored), fails closed on anything unknown, and only a replay of the same key repairs a half-written link. */
const NOW = new Date('2026-12-25T12:00:00Z');
const link = (o: Record<string, unknown> = {}) => ({ id: 'l1', cancelledAt: null, usedAt: null, paymentIntentId: null, createdAt: new Date(NOW.getTime() - 3600_000), expiresAt: new Date(NOW.getTime() + 86_400_000), ...o }) as never;
const intent = (o: Record<string, unknown> = {}) => ({ id: 'p1', status: 'CREATED', sub: 'sub_a', pspRef: null, disputeState: null, ...o }) as never;
const st = (l: unknown, i: unknown) => deriveLinkClaimState(l as never, i as never, NOW);

describe('deriveLinkClaimState', () => {
  it.each<[string, unknown, unknown, LinkClaimState]>([
    ['no link', null, null, 'NONE'],
    ['link without payment (crash window)', link(), null, 'LINK_NO_INTENT'],
    ['cancelled link without payment', link({ cancelledAt: NOW }), null, 'CANCELLED'],
    ['payment with payer', link(), intent(), 'LINK_BOUND'],
    ['payment without payer', link(), intent({ sub: null }), 'LINK_UNBOUND'],
    ['checkout started at the PSP', link(), intent({ pspRef: 'ps_1' }), 'PENDING'],
    ['processing', link(), intent({ status: 'PROCESSING' }), 'PENDING'],
    ['captured', link(), intent({ status: 'CAPTURED' }), 'SETTLED'],
    ['partly refunded', link(), intent({ status: 'PARTIALLY_REFUNDED' }), 'PARTIALLY_REFUNDED'],
    ['refunded', link(), intent({ status: 'REFUNDED' }), 'REFUNDED'],
    ['captured with open dispute', link(), intent({ status: 'CAPTURED', disputeState: 'OPEN' }), 'DISPUTED'],
    ['failed', link(), intent({ status: 'FAILED' }), 'FAILED'],
    ['canceled payment', link(), intent({ status: 'CANCELED' }), 'CANCELLED'],
    ['open payment, link expired', link({ expiresAt: new Date(NOW.getTime() - 1) }), intent(), 'EXPIRED'],
    ['open payment, link cancelled', link({ cancelledAt: NOW }), intent(), 'CANCELLED'],
    ['PSP outcome unknown', link(), intent({ status: 'UNKNOWN' }), 'UNKNOWN'],
    ['a status this code does not know', link(), intent({ status: 'SOMETHING_NEW' }), 'UNKNOWN'],
    ['an empty status', link(), intent({ status: '' }), 'UNKNOWN'],
  ])('%s', (_n, l, i, want) => { expect(st(l, i)).toBe(want); });

  it('an expired link whose payment already captured is SETTLED, not EXPIRED (a late success is never hidden)', () => {
    expect(st(link({ expiresAt: new Date(NOW.getTime() - 1) }), intent({ status: 'CAPTURED' }))).toBe('SETTLED');
  });
  it('a stuck PSP session on an expired link stays PENDING, never EXPIRED', () => { expect(st(link({ expiresAt: new Date(NOW.getTime() - 1) }), intent({ pspRef: 'ps_1' }))).toBe('PENDING'); });
  it('is a pure function: the same inputs give the same state after a "restart" (no stored state)', () => { expect(st(link(), intent())).toBe(st(link(), intent())); });
});

describe('transitions, new-link rule and recovery', () => {
  const ALL: LinkClaimState[] = ['NONE', 'LINK_NO_INTENT', 'LINK_UNBOUND', 'LINK_BOUND', 'PENDING', 'SETTLED', 'PARTIALLY_REFUNDED', 'REFUNDED', 'DISPUTED', 'FAILED', 'EXPIRED', 'CANCELLED', 'UNKNOWN'];
  it('the crash window moves only forward by replay: LINK_NO_INTENT -> LINK_BOUND, never straight to settled', () => {
    expect(isLegalLinkTransition('NONE', 'LINK_NO_INTENT')).toBe(true); expect(isLegalLinkTransition('LINK_NO_INTENT', 'LINK_BOUND')).toBe(true);
    expect(isLegalLinkTransition('LINK_NO_INTENT', 'SETTLED')).toBe(false); expect(isLegalLinkTransition('NONE', 'SETTLED')).toBe(false);
  });
  it('final states do not move on, except a late success on an expired link and a dispute round trip', () => {
    for (const f of ['FAILED', 'REFUNDED', 'CANCELLED'] as const) for (const t of ALL) expect(isLegalLinkTransition(f, t)).toBe(f === t);
    expect(isLegalLinkTransition('EXPIRED', 'SETTLED')).toBe(true); expect(isLegalLinkTransition('SETTLED', 'REFUNDED')).toBe(true); expect(isLegalLinkTransition('SETTLED', 'FAILED')).toBe(false);
  });
  it('a new link (next epoch) is allowed only after a CONFIRMED final non-paid state, never on unknown, in-flight, half-written or paid', () => {
    expect(ALL.filter(allowsNewLink).sort()).toEqual(['CANCELLED', 'EXPIRED', 'FAILED', 'NONE', 'REFUNDED']);
    for (const s of ['UNKNOWN', 'LINK_NO_INTENT', 'PENDING', 'SETTLED', 'LINK_BOUND', 'DISPUTED'] as const) expect(allowsNewLink(s)).toBe(false);
  });
  it('replay of the same key is the only repair, and only for the half-written link; unknown and disputed block and alert', () => {
    expect(ALL.filter((s) => recoveryFor(s) === 'REPLAY_SAME_KEY')).toEqual(['LINK_NO_INTENT']);
    expect(recoveryFor('UNKNOWN')).toBe('BLOCK_AND_ALERT'); expect(recoveryFor('DISPUTED')).toBe('BLOCK_AND_ALERT'); expect(recoveryFor('SETTLED')).toBe('NONE');
  });
});
