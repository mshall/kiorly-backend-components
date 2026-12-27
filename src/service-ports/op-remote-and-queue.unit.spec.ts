/** P12-02-4a (W955) part 2, item 1: per-op REMOTE flags (`isOpRemote`) and the `queue:false` call option. Synthetic data only; nothing is sent. Red-first. */
import { PortUnavailableError } from './port-contract';
import { isOpRemote, assertPortTransportConfig, OP_REMOTE_FLAGS } from './port-config';
import { PortClients } from './port-clients';
import { PortRegistry } from './port-registry';
import { MemoryPortStateStore } from './port-state-store';
import type { HttpPortTransport } from './http-port-transport';

describe('isOpRemote: per-op flags for the three new notify ops, default LOCAL', () => {
  it('the flag names are the design names', () => {
    expect(OP_REMOTE_FLAGS).toEqual({
      'notify.sendDirect': 'SEPARATION_PORT_NOTIFY_SENDDIRECT_REMOTE', 'notify.sendSecure': 'SEPARATION_PORT_NOTIFY_SENDSECURE_REMOTE', 'notify.receiveInbound': 'SEPARATION_PORT_NOTIFY_RECEIVEINBOUND_REMOTE',
    });
  });
  it('unset or blank = LOCAL, even when the whole service is in http mode and the global notify flag is true', () => {
    for (const op of ['sendDirect', 'sendSecure', 'receiveInbound']) {
      expect(isOpRemote('notify', op, {})).toBe(false);
      expect(isOpRemote('notify', op, { SEPARATION_PORT_NOTIFY_SENDDIRECT_REMOTE: '  ' })).toBe(false);
      expect(isOpRemote('notify', op, { SEPARATION_PORT_NOTIFY_REMOTE: 'true', KIORLY_PORT_TRANSPORT: 'http', KIORLY_SERVICE_ROLE: 'marketplace' })).toBe(false);
    }
  });
  it('rolling back one op does not touch the others', () => {
    const env = { SEPARATION_PORT_NOTIFY_SENDSECURE_REMOTE: 'true', SEPARATION_PORT_NOTIFY_SENDDIRECT_REMOTE: 'false' };
    expect(isOpRemote('notify', 'sendSecure', env)).toBe(true);
    expect(isOpRemote('notify', 'sendDirect', env)).toBe(false);
    expect(isOpRemote('notify', 'receiveInbound', env)).toBe(false);
  });
  it('a value other than true or false is a start-up error naming the variable, never its value', () => {
    expect(() => isOpRemote('notify', 'sendSecure', { SEPARATION_PORT_NOTIFY_SENDSECURE_REMOTE: 'yes-secret-ish' })).toThrow(/SEPARATION_PORT_NOTIFY_SENDSECURE_REMOTE/);
    let m = ''; try { isOpRemote('notify', 'sendSecure', { SEPARATION_PORT_NOTIFY_SENDSECURE_REMOTE: 'yes-secret-ish' }); } catch (e) { m = (e as Error).message; }
    expect(m).not.toContain('yes-secret-ish');
    expect(() => assertPortTransportConfig({ SEPARATION_PORT_NOTIFY_SENDDIRECT_REMOTE: '1' })).toThrow(/SEPARATION_PORT_NOTIFY_SENDDIRECT_REMOTE/);
  });
  it('every other op keeps the port-level rule (notify.send follows the global notify flag)', () => {
    expect(isOpRemote('notify', 'send', { SEPARATION_PORT_NOTIFY_REMOTE: 'true' })).toBe(true);
    expect(isOpRemote('notify', 'send', {})).toBe(false);
    expect(isOpRemote('booking', 'hold', { SEPARATION_PORT_BOOKING_REMOTE: 'true' })).toBe(true);
  });
  it('the start-up check demands the peer URL and secret when only one op is remote', () => {
    expect(() => assertPortTransportConfig({ SEPARATION_PORT_NOTIFY_SENDSECURE_REMOTE: 'true' })).toThrow(/SEPARATION_PEER_SHARED_URL/);
    expect(assertPortTransportConfig({})).toEqual([]);
  });
});

describe('PortClients: the op flag decides LOCAL or REMOTE; queue:false opts a durable call out of the outbox', () => {
  const mk = (env: Record<string, string>) => {
    const enqueue = jest.fn(async () => undefined);
    const transport = { call: jest.fn(async () => { throw new PortUnavailableError('PORT_NETWORK', 'down'); }) } as unknown as HttpPortTransport;
    const registry = new PortRegistry();
    const clients = new PortClients(registry, new MemoryPortStateStore(), transport, { enqueue, register: jest.fn() } as any, {} as any);
    clients.env = env;
    return { clients, enqueue, transport, registry };
  };
  const input = { purpose: 'AVAILABILITY_NOTICE' };
  it('sendDirect with its flag unset runs LOCAL (the registered handler), never the transport', async () => {
    const { clients, transport, registry } = mk({ SEPARATION_PORT_NOTIFY_REMOTE: 'true' });
    registry.register('notify', 'sendDirect', async () => ({ outcome: 'SENT' }));
    await expect(clients.call('notify', 'sendDirect', input, { idempotencyKey: 'k1' })).resolves.toEqual({ outcome: 'SENT' });
    expect((transport.call as jest.Mock)).not.toHaveBeenCalled();
  });
  it('sendDirect with its flag true goes REMOTE and is queued when the owner is down (default)', async () => {
    const { clients, enqueue } = mk({ SEPARATION_PORT_NOTIFY_SENDDIRECT_REMOTE: 'true' });
    await expect(clients.call('notify', 'sendDirect', input, { idempotencyKey: 'k2' })).resolves.toMatchObject({ queued: true });
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
  it('queue:false: the typed 503 reaches the caller and nothing is enqueued (the alert state machine owns its retry)', async () => {
    const { clients, enqueue } = mk({ SEPARATION_PORT_NOTIFY_SENDDIRECT_REMOTE: 'true' });
    await expect(clients.call('notify', 'sendDirect', input, { idempotencyKey: 'k3', queue: false })).rejects.toBeInstanceOf(PortUnavailableError);
    expect(enqueue).not.toHaveBeenCalled();
  });
  it('queue:true never turns a non-durable op into a queued one (opt out only, never in)', async () => {
    const { clients, enqueue } = mk({ SEPARATION_PORT_NOTIFY_SENDSECURE_REMOTE: 'true' });
    await expect(clients.call('notify', 'sendSecure', input, { idempotencyKey: 'k4', queue: true })).rejects.toBeInstanceOf(PortUnavailableError);
    expect(enqueue).not.toHaveBeenCalled();
  });
  it('the proxy from get() forwards the option', async () => {
    const { clients, enqueue } = mk({ SEPARATION_PORT_NOTIFY_SENDDIRECT_REMOTE: 'true' });
    await expect(clients.get('notify').sendDirect(input, { idempotencyKey: 'k5', queue: false })).rejects.toBeInstanceOf(PortUnavailableError);
    expect(enqueue).not.toHaveBeenCalled();
  });
});
