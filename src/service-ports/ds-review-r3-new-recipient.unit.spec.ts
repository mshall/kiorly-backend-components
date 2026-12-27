/** P12-02-4a review R3 (W966, Kimi C2, DeepSeek C2): a refused first-seen hit means "already seen": newRecipient is false for the loser of a race. Red first. */
import { SlidingWindowLimiter } from '../common/rate-limit';
import { spendDirectSendBudget } from './direct-send-budget';

const req = { op: 'sendSecure' as const, purpose: 'LEAD_REVEAL_OTP', caller: 'marketplace', recipientHash: 'h_race' };
describe('R3', () => {
  it('two racing requests for ONE new recipient: exactly one reports newRecipient', async () => {
    const l = new SlidingWindowLimiter();
    const r = await Promise.all([spendDirectSendBudget(l, req), spendDirectSendBudget(l, req)]);
    expect(r.filter((x) => x.newRecipient)).toHaveLength(1);
  });
  it('a later (non-racing) request for the same recipient is not new', async () => {
    const l = new SlidingWindowLimiter();
    expect((await spendDirectSendBudget(l, req)).newRecipient).toBe(true);
    expect((await spendDirectSendBudget(l, req)).newRecipient).toBe(false);
  });
});
