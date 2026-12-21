/**
 * CLOSE-006: WS1 security fitness — authoritative inventories stay aligned with enforcement gates.
 */
import { describe, expect, it } from '@jest/globals';
import { emergencyGateForRouteKey } from './control-center-emergency-gates';
import { CLIENT_AUTHORITY_FIELDS } from './control-center-seat-assignment-apply';

describe('CLOSE-006 auth / emergency inventory fitness', () => {
  it('seat assignment apply is elevation-gated with step-up (migration_apply)', () => {
    const g = emergencyGateForRouteKey('POST admin/internal/control-center/seat-assignments/apply');
    expect(g).toMatchObject({ capability: 'elevation', category: 'migration_apply', serviceAssert: true });
  });

  it('client authority fields include inline approval and deployment env attestations', () => {
    expect(CLIENT_AUTHORITY_FIELDS).toEqual(expect.arrayContaining(['maprApproval', 'deploymentEnv', 'targetEnvironment']));
  });
});