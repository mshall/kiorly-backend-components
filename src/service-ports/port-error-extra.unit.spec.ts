import { ForbiddenException, HttpException } from '@nestjs/common';
import { PortError, portErrorExtra, toPortError } from './port-contract';
import { ownerPortHttpError } from './owner-port-clients';

describe('the owner 4xx body crosses a port with its client-facing fields (launch gate parity)', () => {
  const gate = () => new ForbiddenException({ code: 'LAUNCH_GATE_CLOSED', message: 'This market is not open for this yet', state: 'PAUSED', action: 'NEW_MARKETPLACE_BOOKING', reason: 'PAUSED_BY_OPS' });

  it('keeps every field but the code, and the caller answers the same body', () => {
    const pe = toPortError(gate()) as PortError;
    expect(pe).toBeInstanceOf(PortError);
    expect(pe.extra).toEqual({ message: 'This market is not open for this yet', state: 'PAUSED', action: 'NEW_MARKETPLACE_BOOKING', reason: 'PAUSED_BY_OPS' });
    const he = ownerPortHttpError(pe, 'service-handle-marketplace') as HttpException;
    expect(he.getStatus()).toBe(403);
    expect(he.getResponse()).toMatchObject({ code: 'LAUNCH_GATE_CLOSED', state: 'PAUSED', action: 'NEW_MARKETPLACE_BOOKING', reason: 'PAUSED_BY_OPS' });
  });
  it('the extras never override the code or the port, and an oversized or empty body adds nothing', () => {
    const he = ownerPortHttpError(new PortError(403, 'X', undefined, { code: 'EVIL', port: 'evil' }), 'p') as HttpException;
    expect(he.getResponse()).toMatchObject({ code: 'X', port: 'p' });
    expect(portErrorExtra({ code: 'X' })).toBeUndefined();
    expect(portErrorExtra({ code: 'X', blob: 'a'.repeat(5000) })).toBeUndefined();
    expect(portErrorExtra('x')).toBeUndefined();
  });
});
