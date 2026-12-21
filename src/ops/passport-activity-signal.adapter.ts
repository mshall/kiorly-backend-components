/**
 * R11-04 Passport-backed ActivitySignalPort — signed client to Passport Activity API.
 *
 * Evidence: BUILT / FIXTURE_TESTED. Do not claim FA-18 production closed or hosted PASS.
 */
import { Injectable } from '@nestjs/common';
import type { ActivitySignalAvailability } from './activity-signal-contract';
import type { ActivitySignalPort, ActivitySignalQuery } from './activity-signal.port';
import { PassportActivityClient } from './passport-activity.client';
import { resolvePassportOrgActivity } from './passport-activity-signal';

export {
  PASSPORT_ACTIVITY_DISABLED_REASON,
  PASSPORT_ACTIVITY_FA18_REASON,
  PASSPORT_ACTIVITY_NO_CREDENTIALS_REASON,
} from './activity-signal-contract';

export { isSyntheticActivityOrgRef } from './passport-activity-signal';

@Injectable()
export class PassportActivitySignalAdapter implements ActivitySignalPort {
  constructor(private readonly client: PassportActivityClient) {}

  async getOrgActivitySignal(query: ActivitySignalQuery): Promise<ActivitySignalAvailability> {
    return resolvePassportOrgActivity({
      orgRef: query.orgRef,
      productKey: query.productKey ?? null,
      configured: this.client.configured(),
      fetchBatch: (input) => this.client.batchOrgSignals(input),
    });
  }
}
