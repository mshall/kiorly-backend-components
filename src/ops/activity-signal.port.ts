/**
 * R10-02 — Injectable activity signal port.
 *
 * Replaces hard-coded `loginOpts()` forever-null as the final design.
 * Default adapter is UNAVAILABLE → Provider 360 keeps ACTIVITY_UNKNOWN (honest).
 * Live Passport org-auth read stays BLOCKED_FOUNDER (FA-18); Cognito default; cutover OFF.
 */
import type { ActivitySignalAvailability } from './activity-signal-contract';

export const ACTIVITY_SIGNAL_PORT = Symbol('ACTIVITY_SIGNAL_PORT');

export interface ActivitySignalQuery {
  orgRef: string;
  productKey?: string | null;
  canonicalOrgId?: string | null;
}

export interface ActivitySignalPort {
  /**
   * Org-scoped privacy-minimized activity. Fail closed → UNAVAILABLE (never invent timestamps).
   * No PHI. No historical backfill.
   */
  getOrgActivitySignal(query: ActivitySignalQuery): Promise<ActivitySignalAvailability>;
}
