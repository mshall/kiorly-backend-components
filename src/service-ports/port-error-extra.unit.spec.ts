import { ForbiddenException, HttpException } from '@nestjs/common';
import { PortError, PortUnavailableError, portErrorExtra, toPortError } from './port-contract';
import { ApiError } from '../common/errors';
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

  it('a remote owner failure is an ApiError (the class every caller already catches) with the owner code, status and fields; an unreachable owner is an ApiError 503', () => {
    const e = ownerPortHttpError(new PortError(409, 'SLOT_TAKEN', undefined, { reason: 'x' }), 'p') as ApiError;
    expect(e).toBeInstanceOf(ApiError); expect(e.getStatus()).toBe(409); expect(e.code).toBe('SLOT_TAKEN'); expect(e.getResponse()).toMatchObject({ code: 'SLOT_TAKEN', reason: 'x' });
    const nf = ownerPortHttpError(new PortError(404, 'RECORD_NOT_FOUND'), 'p') as ApiError; expect([nf instanceof ApiError, nf.getStatus(), nf.code]).toEqual([true, 404, 'RECORD_NOT_FOUND']);
    const down = ownerPortHttpError(new PortUnavailableError('PORT_NETWORK'), 'p') as ApiError;
    expect([down instanceof ApiError, down.getStatus(), down.code]).toEqual([true, 503, 'OWNER_PORT_UNAVAILABLE']);
  });

  it('AH-C1: an unreachable Pay owner (payOrder, payReads) is the typed PAY_OWNER_UNAVAILABLE 503, so a product retries the same key and never assumes success; other owners keep the generic code', () => {
    for (const port of ['payOrder', 'payReads']) {
      const e = ownerPortHttpError(new PortUnavailableError('PORT_TIMEOUT'), 'service-handle-provider', port) as ApiError; // a handle call: the port is the zone's handle port, the handle key says which owner
      expect([e instanceof ApiError, e.getStatus(), e.code]).toEqual([true, 503, 'PAY_OWNER_UNAVAILABLE']);
      expect(e.getResponse()).toMatchObject({ port: 'service-handle-provider', reason: 'PORT_TIMEOUT' });
    }
    expect((ownerPortHttpError(new PortUnavailableError('PORT_TIMEOUT'), 'service-handle-provider', 'booking') as ApiError).code).toBe('OWNER_PORT_UNAVAILABLE');
  });
});
