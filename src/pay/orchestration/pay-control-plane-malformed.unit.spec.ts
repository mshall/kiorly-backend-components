import { PayControlPlaneService } from './pay-control-plane.service';
import { EMPTY_CONTROL_PLANE } from './types';

/** A malformed control-plane document is a 400 (PAY_CONTROL_PLANE_INVALID), never a TypeError (500). */
describe('PayControlPlaneService malformed documents', () => {
  const svc = () => {
    const s = new PayControlPlaneService({ auditLog: { create: async () => ({}) }, paymentAttempt: { findMany: async () => [] } } as never, { resolve: async () => ({ versionId: 'v0', version: 0, payload: EMPTY_CONTROL_PLANE, source: 'PROPOSED_DEFAULT' }) } as never, { of: () => ({}) } as never);
    return s;
  };
  it('check returns validation errors for {} without reading its collections', async () => {
    const { errors } = await svc().check({} as never);
    expect(errors.length).toBeGreaterThan(0);
  });
  it('propose refuses {} with PAY_CONTROL_PLANE_INVALID (400)', async () => {
    await expect(svc().propose({ sub: 'u', roles: [] }, {} as never, { reason: 'long enough reason' })).rejects.toMatchObject({ status: 400 });
  });
  it('dryRun reports invalid for {}', async () => {
    await expect(svc().dryRun({} as never)).resolves.toMatchObject({ valid: false });
  });
});
