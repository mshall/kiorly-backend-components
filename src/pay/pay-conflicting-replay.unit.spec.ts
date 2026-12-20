import { canonicalPayloadHash } from './pay.service';

describe('E4 canonical payload hash (conflicting-replay detection)', () => {
  it('is independent of key order and nesting order, and sensitive to any value change', () => {
    const a = { eventId: 'e1', amountMinor: 100, meta: { x: 1, y: [1, 2] } };
    const b = { meta: { y: [1, 2], x: 1 }, amountMinor: 100, eventId: 'e1' };
    expect(canonicalPayloadHash(a)).toBe(canonicalPayloadHash(b));
    expect(canonicalPayloadHash(a)).not.toBe(canonicalPayloadHash({ ...a, amountMinor: 101 }));
    expect(canonicalPayloadHash(a)).not.toBe(canonicalPayloadHash({ ...a, meta: { x: 1, y: [2, 1] } }));
  });
});
