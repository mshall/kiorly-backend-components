/**
 * FINAL-GAP-04: projection is not an authorization authority; disagree / sync-fail fail closed.
 */
import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { reconcileSeatProjectionAgainstPassport } from './control-center-seat-projection-authority';

describe('FINAL-GAP-04 seat projection authority', () => {
  it('fails closed when Passport sync is unavailable', () => {
    expect(
      reconcileSeatProjectionAgainstPassport({
        passportAvailable: false,
        passport: [],
        projection: [{ role: 'ops_admin' }],
      }),
    ).toMatchObject({ ok: false, code: 'PASSPORT_SYNC_UNAVAILABLE' });
  });

  it('refuses projection that expands beyond Passport', () => {
    expect(
      reconcileSeatProjectionAgainstPassport({
        passportAvailable: true,
        passport: [{ role: 'ops_admin', assignmentVersion: 1, status: 'ACTIVE' }],
        projection: [
          { role: 'ops_admin', assignmentVersion: 1, status: 'ACTIVE' },
          { role: 'platform_owner', assignmentVersion: 1, status: 'ACTIVE' },
        ],
      }),
    ).toMatchObject({ ok: false, code: 'PROJECTION_EXPANDS_PASSPORT' });
  });

  it('refuses local mutation when projection version is ahead of Passport', () => {
    expect(
      reconcileSeatProjectionAgainstPassport({
        passportAvailable: true,
        passport: [{ role: 'ops_admin', assignmentVersion: 1, status: 'ACTIVE' }],
        projection: [{ role: 'ops_admin', assignmentVersion: 9, status: 'ACTIVE' }],
      }),
    ).toMatchObject({ ok: false, code: 'PROJECTION_AHEAD_OF_PASSPORT' });
  });

  it('allows matching or narrower projection under Passport authority', () => {
    expect(
      reconcileSeatProjectionAgainstPassport({
        passportAvailable: true,
        passport: [
          { role: 'ops_admin', assignmentVersion: 2, status: 'ACTIVE' },
          { role: 'support', assignmentVersion: 1, status: 'ACTIVE' },
        ],
        projection: [{ role: 'ops_admin', assignmentVersion: 2, status: 'ACTIVE' }],
      }),
    ).toEqual({ ok: true, authority: 'PASSPORT', projection: true });
  });

  it('fitness: jwt-auth / scoped-role-assignments never read ControlCenterSeatAssignment for authz', () => {
    const root = join(__dirname, '..');
    const authFiles = [
      'auth/jwt-auth.guard.ts',
      'auth/scoped-role-assignments.ts',
      'auth/finance-scope.guard.ts',
      'common/auth.ts',
    ];
    for (const rel of authFiles) {
      const src = readFileSync(join(root, rel), 'utf8');
      expect(src).not.toMatch(/controlCenterSeatAssignment|ControlCenterSeatAssignment/);
      expect(src).not.toMatch(/seat-assignment-apply\.service/);
    }
  });
});
