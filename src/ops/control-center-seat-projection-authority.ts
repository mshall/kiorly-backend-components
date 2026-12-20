/**
 * FINAL-GAP-04: marketplace durable seat projection must NOT become an independent authz authority.
 *
 * Security-sensitive authorization continues to use Passport JWT structured claims
 * (`AuthUser.assignments` from `kx_role_assignments`). Projection rows are derived, versioned,
 * auditable inventory for Control Center ops — never a second permission kernel.
 */

export type ProjectionAuthorityCheck =
  | { ok: true; authority: 'PASSPORT'; projection: true }
  | { ok: false; code: string; message: string };

/**
 * Fail closed when Passport is unavailable or the local projection expands beyond Passport seats.
 * A narrower projection (lag after revoke) is allowed; expanded / ahead-of-Passport is not.
 */
export function reconcileSeatProjectionAgainstPassport(input: {
  passportAvailable: boolean;
  passport: ReadonlyArray<{ role: string; assignmentVersion?: number; status?: string }>;
  projection: ReadonlyArray<{ role: string; assignmentVersion?: number; status?: string }>;
}): ProjectionAuthorityCheck {
  if (!input.passportAvailable) {
    return {
      ok: false,
      code: 'PASSPORT_SYNC_UNAVAILABLE',
      message: 'Passport structured assignments unavailable; security-sensitive authz must not continue on a local projection',
    };
  }
  const passportActive = new Map(
    input.passport
      .filter((r) => !r.status || r.status === 'ACTIVE')
      .map((r) => [r.role, r.assignmentVersion ?? 0] as const),
  );
  for (const row of input.projection) {
    if (row.status && row.status !== 'ACTIVE') continue;
    const pv = passportActive.get(row.role);
    if (pv === undefined) {
      return {
        ok: false,
        code: 'PROJECTION_EXPANDS_PASSPORT',
        message: `Projection role ${row.role} is not ACTIVE in Passport — refusing stale expanded permissions`,
      };
    }
    if ((row.assignmentVersion ?? 0) > pv) {
      return {
        ok: false,
        code: 'PROJECTION_AHEAD_OF_PASSPORT',
        message: `Projection assignmentVersion for ${row.role} is ahead of Passport — local mutation refused`,
      };
    }
  }
  return { ok: true, authority: 'PASSPORT', projection: true };
}
