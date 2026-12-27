/** P12-02-4b F-TIER-1 (Kimi review of aeeb0353): an unknown `tier` must never enqueue a row of a type with no handler. Synthetic data, fake transport and outbox. */
import { PortError, PortUnavailableError } from './port-contract';
import { MemoryPortStateStore } from './port-state-store';
import { PortClients } from './port-clients';
import { PortRegistry } from './port-registry';
import { SEND_DIRECT_TIERS, asNonRetryableOutcome } from './port-retry-tiers';
import { NonRetryableOutboxError } from '../outbox/outbox-retry-policy';
import type { HttpPortTransport } from './http-port-transport';

const input = { purpose: 'AI_COST_ALERT', templateId: 'cost_cap', locale: 'en', market: 'EG', body: 'Cap reached', issuedAt: '2026-12-27T00:00:00.000Z', targets: [{ channel: 'EMAIL', kind: 'EMAIL', value: 'ops@example.test' }] };
const setup = (down = true) => {
  const enqueue = jest.fn(async () => undefined);
  const call = jest.fn(async () => { if (down) throw new PortUnavailableError('PORT_NETWORK', 'down'); return { ok: true }; });
  const clients = new PortClients(new PortRegistry(), new MemoryPortStateStore(), { call } as unknown as HttpPortTransport, { enqueue, register: jest.fn() } as any, {} as any);
  clients.env = { SEPARATION_PORT_NOTIFY_SENDDIRECT_REMOTE: 'true' };
  return { clients, enqueue, call };
};

describe('F-TIER-1: opts.tier is validated before anything is sent or enqueued', () => {
  it.each(['bogus', 'toString', 'constructor', '__proto__', 'CONV', ''])('tier %j is a 400 INVALID_INPUT, transport and outbox untouched', async (tier) => {
    const { clients, enqueue, call } = setup();
    await expect(clients.call('notify', 'sendDirect', input, { idempotencyKey: 'k1', tier: tier as never })).rejects.toMatchObject({ status: 400, code: 'INVALID_INPUT' });
    await expect(clients.call('notify', 'sendDirect', input, { idempotencyKey: 'k1', tier: tier as never })).rejects.toBeInstanceOf(PortError);
    expect(enqueue).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });
  it('an invalid tier is refused even when the peer is healthy (synchronous option error, not a queue-time surprise)', async () => {
    const { clients, call } = setup(false);
    await expect(clients.call('notify', 'sendDirect', input, { idempotencyKey: 'k2', tier: 'bogus' as never })).rejects.toMatchObject({ status: 400, code: 'INVALID_INPUT' });
    expect(call).not.toHaveBeenCalled();
  });
  it.each(Object.keys(SEND_DIRECT_TIERS))('valid tier %s still enqueues exactly svc.port.notify.sendDirect:%s', async (tier) => {
    const { clients, enqueue } = setup();
    await expect(clients.call('notify', 'sendDirect', input, { idempotencyKey: `k-${tier}`, tier: tier as never })).resolves.toMatchObject({ queued: true });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect((enqueue.mock.calls[0] as any[])[1]).toMatchObject({ type: `svc.port.notify.sendDirect:${tier}` });
  });
  it('no tier: the single default type, unchanged', async () => {
    const { clients, enqueue } = setup();
    await clients.call('notify', 'sendDirect', input, { idempotencyKey: 'k-default' });
    expect((enqueue.mock.calls[0] as any[])[1]).toMatchObject({ type: 'svc.port.notify.sendDirect' });
  });
});

describe('tier handlers: terminal owner answers are dead at once (Kimi non-blocking note)', () => {
  it('422 DIRECT_SEND_NO_ELIGIBLE_CHANNEL (stored final answer, same on every replay) is NonRetryable', () => {
    expect(() => asNonRetryableOutcome(new PortError(422, 'DIRECT_SEND_NO_ELIGIBLE_CHANNEL'))).toThrow(NonRetryableOutboxError);
  });
  it('needs the 422 status AND the code; 400 DIRECT_SEND_BAD_INPUT stays retryable on purpose (a newer caller against a not-yet-upgraded owner is refused as bad input and succeeds after the owner is upgraded)', () => {
    const wrongStatus = new PortError(400, 'DIRECT_SEND_NO_ELIGIBLE_CHANNEL');
    expect(() => asNonRetryableOutcome(wrongStatus)).toThrow(wrongStatus);
    const bad = new PortError(400, 'DIRECT_SEND_BAD_INPUT');
    expect(() => asNonRetryableOutcome(bad)).toThrow(bad);
  });
});
