import { SERVICE_HANDLE_EXPOSURE } from './owner-port-catalogue';

describe('attribution correction command', () => {
  it('is a keyed provider command on the booking handle', () => {
    const ex = SERVICE_HANDLE_EXPOSURE.booking;
    expect(ex.command).toContain('applyAttributionCorrection');
    expect(ex.wire!.applyAttributionCorrection(['b1', 'MARKETPLACE', 'd1'])).toEqual({ args: ['b1', 'MARKETPLACE', 'd1'], businessKey: 'attr-correct:d1' });
    expect(() => ex.wire!.applyAttributionCorrection(['b1', '', 'd1'])).toThrow();
  });
});
