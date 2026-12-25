import { ControlCenterProvider360Service } from './control-center-provider-360.service';
import { proposedDefaultPolicyPayload } from './activity-policy';
import type { ActivityPolicyPort } from './activity-policy.port';

/** W433: Provider 360 asks the optional ACTIVITY_POLICY_PORT for the effective thresholds; without a provider it uses the proposed default (= no ACTIVE version). */
const make = (port?: ActivityPolicyPort) =>
  new ControlCenterProvider360Service({} as never, {} as never, {} as never, {} as never, port as never) as unknown as {
    activityThresholdsFor(f: { market: string; product: string | null }): Promise<{ activeDays: number; atRiskDays: number; inactiveDays: number }>;
  };

describe('Provider 360 activity thresholds through the optional port (W433)', () => {
  it('without a provider: the proposed default thresholds, as when no version is ACTIVE', async () => {
    const d = proposedDefaultPolicyPayload('ALL').thresholds;
    await expect(make().activityThresholdsFor({ market: 'EG', product: null })).resolves.toEqual({
      activeDays: d.activeDays, atRiskDays: d.atRiskDays, inactiveDays: d.inactiveDays,
    });
  });

  it('with a provider: exactly the thresholds it answers, asked with market and product (ALL when none)', async () => {
    const calls: Array<[string, string]> = [];
    const port: ActivityPolicyPort = {
      effectivePolicy: async (m, v) => { calls.push([m, v]); return { thresholds: { activeDays: 11, atRiskDays: 22, inactiveDays: 33 } }; },
    };
    await expect(make(port).activityThresholdsFor({ market: 'AE', product: null })).resolves.toEqual({ activeDays: 11, atRiskDays: 22, inactiveDays: 33 });
    await make(port).activityThresholdsFor({ market: 'EG', product: 'CLINIC' });
    expect(calls).toEqual([['AE', 'ALL'], ['EG', 'CLINIC']]);
  });
});
