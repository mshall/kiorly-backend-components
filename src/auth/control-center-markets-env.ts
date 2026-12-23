import { allowedMarketsForAssignments as assignmentMarkets } from './assignments-public';
import type { RoleAssignment } from './assignments-public';
import { deploymentSupportedMarkets } from './control-center-p12-core';

/** Env-aware wrapper: intersects assignment markets with CONTROL_CENTER_MARKETS. */
export function allowedMarketsForAssignmentsEnv(
  assignments: readonly RoleAssignment[],
  opts: { product?: string; vertical?: string | null; env?: NodeJS.ProcessEnv; now?: Date } = {},
): string[] {
  return assignmentMarkets(assignments, {
    product: opts.product,
    vertical: opts.vertical,
    deploymentMarkets: deploymentSupportedMarkets(opts.env),
    now: opts.now,
  });
}
