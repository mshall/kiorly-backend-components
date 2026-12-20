/**
 * R10-02 default ActivitySignalPort — always UNAVAILABLE.
 *
 * Preserves honesty: Provider 360 maps this to ACTIVITY_UNKNOWN / LOGIN_SOURCE_UNAVAILABLE.
 * Does not invent timestamps or claim hosted Passport PASS.
 */
import { Injectable } from '@nestjs/common';
import {
  resolveUnavailableActivitySignal,
  type ActivitySignalAvailability,
} from './activity-signal-contract';
import type { ActivitySignalPort, ActivitySignalQuery } from './activity-signal.port';

export { UNAVAILABLE_ACTIVITY_SIGNAL_REASON } from './activity-signal-contract';

@Injectable()
export class UnavailableActivitySignalAdapter implements ActivitySignalPort {
  async getOrgActivitySignal(query: ActivitySignalQuery): Promise<ActivitySignalAvailability> {
    return resolveUnavailableActivitySignal({
      orgRef: query.orgRef,
      productKey: query.productKey ?? null,
    });
  }
}
