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

  it('a domain command that cannot run keeps its 503 DOMAIN_COMMAND_UNAVAILABLE across the port; an arbitrary 503 stays an unknown outcome', () => {
    const domain = toPortError(new HttpException({ code: 'DOMAIN_COMMAND_UNAVAILABLE', message: 'plans door missing', faked: false }, 503)) as PortError;
    expect(domain).toBeInstanceOf(PortError); expect(domain).toMatchObject({ status: 503, code: 'DOMAIN_COMMAND_UNAVAILABLE', domain: true, extra: { message: 'plans door missing', faked: false } });
    const he = ownerPortHttpError(domain, 'owner-write-marketplace') as HttpException;
    expect(he.getStatus()).toBe(503); expect(he.getResponse()).toMatchObject({ code: 'DOMAIN_COMMAND_UNAVAILABLE', faked: false });
    const other = new HttpException({ code: 'SOMETHING_ELSE', message: 'x' }, 503);
    expect(toPortError(other)).toBe(other);
  });
});
