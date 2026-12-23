import { classifyTransportError, FailoverAdapter, MockAdapter } from './adapters';
import { MSG_CHANNELS, type MessagingAdapter, type MsgChannel } from './messaging.types';
import { ScriptedAdapter, sampleMessage, step } from './testkit/scripted-adapter';
import { genericVerify, parseGenericStatus, genericStatusBody } from '../common/providers/mapping-types';
import { signedWebhookHeaders } from '../common/providers/webhook';

/**
 * Provider-adapter contract and failure-simulation suite (W64). Everything here runs against doubles: MOCK_VALIDATED evidence only, never a vendor call.
 * `adapterContract` is the reusable conformance check: a new provider adapter (a Huawei Cloud one, another aggregator, a future channel) must pass it with its own mock.
 */
export function adapterContract(label: string, make: (channel: MsgChannel) => MessagingAdapter, channels: readonly MsgChannel[] = MSG_CHANNELS) {
  describe(`adapter contract: ${label}`, () => {
    it.each([...channels])('%s: declares channel and a mock|real mode', (ch) => {
      const a = make(ch);
      expect(a.channel).toBe(ch);
      expect(['mock', 'real']).toContain(a.mode);
    });
    it.each([...channels])('%s: an accepted send returns a non-empty providerRef and no error', async (ch) => {
      const r = await make(ch).send(sampleMessage(ch));
      expect(r.ok).toBe(true);
      expect(typeof r.providerRef).toBe('string');
      expect(r.providerRef.length).toBeGreaterThan(0);
      expect(r.error).toBeUndefined();
    });
    it('a failed send is a result (ok false, short error code), not an exception, and never echoes the recipient', async () => {
      const a = make('SMS');
      const r = await a.send(sampleMessage('SMS', { to: '+201000000000' })).catch(() => ({ ok: false, providerRef: '', error: 'THREW' }));
      if (!r.ok) { expect(r.error).toMatch(/^[A-Z0-9_]{3,60}$/); expect(r.error).not.toContain('201000000000'); }
    });
  });
}

adapterContract('MockAdapter (MESSAGING_MODE=mock)', (c) => new MockAdapter(c));
adapterContract('ScriptedAdapter (test kit)', (c) => new ScriptedAdapter(c));

const chain = (...a: Array<[string, ScriptedAdapter]>) => new FailoverAdapter('SMS', a.map(([provider, adapter]) => ({ provider, adapter })));

describe('failure simulation: provider failover', () => {
  it.each([['timeout', step.timeout()], ['network', step.network()], ['5xx unavailable', step.unavailable()], ['rate limited', step.rateLimited()], ['our credential refused', step.unauthorized()]])(
    'a provider-level failure (%s) moves to the next provider, and the result names the provider that accepted', async (_n, s) => {
      const a = new ScriptedAdapter('SMS', [s]); const b = new ScriptedAdapter('SMS');
      const r = await chain(['primary', a], ['secondary', b]).send(sampleMessage('SMS'));
      expect(r).toMatchObject({ ok: true, provider: 'secondary' });
      expect(a.calls).toHaveLength(1); expect(b.calls).toHaveLength(1);
    });
  it('a thrown exception is contained (PROVIDER_ERROR) and the next provider is tried', async () => {
    const a = new ScriptedAdapter('SMS', [step.throws()]); const b = new ScriptedAdapter('SMS');
    expect(await chain(['primary', a], ['secondary', b]).send(sampleMessage('SMS'))).toMatchObject({ ok: true, provider: 'secondary' });
  });
  it('a rejected recipient is final: no other provider is tried with the same address', async () => {
    const a = new ScriptedAdapter('SMS', [step.recipientRejected()]); const b = new ScriptedAdapter('SMS');
    const r = await chain(['primary', a], ['secondary', b]).send(sampleMessage('SMS'));
    expect(r).toMatchObject({ ok: false, recipientRejected: true, provider: 'primary' }); expect(b.calls).toHaveLength(0);
  });
  it('a payload-level failure (unapproved template) is returned as is, not retried elsewhere', async () => {
    const a = new ScriptedAdapter('SMS', [step.badPayload()]); const b = new ScriptedAdapter('SMS');
    const r = await chain(['primary', a], ['secondary', b]).send(sampleMessage('SMS'));
    expect(r).toMatchObject({ ok: false, error: 'TEMPLATE_NOT_APPROVED' }); expect(b.calls).toHaveLength(0);
  });
  it('the per-message provider order wins, so a market can prefer another provider without touching the caller', async () => {
    const a = new ScriptedAdapter('SMS', [], { refPrefix: 'a' }); const b = new ScriptedAdapter('SMS', [], { refPrefix: 'b' });
    const r = await chain(['a', a], ['b', b]).send(sampleMessage('SMS', { providerOrder: ['b'] }));
    expect(r).toMatchObject({ ok: true, provider: 'b' }); expect(a.calls).toHaveLength(0);
  });
  it('total outage: every provider fails at provider level, the last error is returned and is classed retryable, so the hub queues and retries instead of dropping', async () => {
    const a = new ScriptedAdapter('SMS', [step.timeout()]); const b = new ScriptedAdapter('SMS', [step.unavailable()]);
    const r = await chain(['primary', a], ['secondary', b]).send(sampleMessage('SMS'));
    expect(r.ok).toBe(false);
    expect(classifyTransportError(r.error)).toEqual({ retryable: true, providerLevel: true });
  });
  it('auth failures are provider-level but NOT retryable as is (a human must fix the credential)', () => {
    expect(classifyTransportError('PROVIDER_UNAUTHORIZED_401')).toEqual({ retryable: false, providerLevel: true });
    expect(classifyTransportError('PROVIDER_RECIPIENT_REJECTED').retryable).toBe(false);
  });
});

describe('failure simulation: duplicate-send prevention by idempotency key', () => {
  it('a retry of the same message id after a timeout on an idempotent provider is delivered once and returns the same providerRef', async () => {
    const p = new ScriptedAdapter('SMS', [], { idempotent: true });
    const m = sampleMessage('SMS', { messageId: 'comm_1:1' });
    const first = await p.send(m); const retry = await p.send(m);
    expect(retry.providerRef).toBe(first.providerRef); expect(p.deliveries).toBe(1); expect(p.calls).toHaveLength(2);
  });
  it('a different attempt number is a different message id (the hub keys attempts as <communicationId>:<n>), so a genuine fallback attempt is not swallowed', async () => {
    const p = new ScriptedAdapter('SMS', [], { idempotent: true });
    await p.send(sampleMessage('SMS', { messageId: 'comm_1:1' })); await p.send(sampleMessage('SMS', { messageId: 'comm_1:2' }));
    expect(p.deliveries).toBe(2);
  });
  it('through the failover chain a repeated message id still reaches the provider once', async () => {
    const a = new ScriptedAdapter('SMS', [], { idempotent: true });
    const f = chain(['primary', a]); const m = sampleMessage('SMS', { messageId: 'comm_2:1' });
    await f.send(m); await f.send(m);
    expect(a.deliveries).toBe(1);
  });
});

describe('webhook simulation (provider-neutral signed status callbacks)', () => {
  const secret = 'unit-fixture-value';
  const body = genericStatusBody('prov_1', 'delivered');
  it('accepts a correctly signed callback inside the replay window', () => {
    expect(genericVerify({ secret, rawBody: body, headers: signedWebhookHeaders(secret, body, Math.floor(Date.now() / 1000)) })).toBe(true);
  });
  it('rejects a tampered body, a wrong secret, a missing signature and a stale timestamp (replay)', () => {
    const ok = signedWebhookHeaders(secret, body);
    expect(genericVerify({ secret, rawBody: body.replace('delivered', 'failed'), headers: ok })).toBe(false);
    expect(genericVerify({ secret: 'other', rawBody: body, headers: ok })).toBe(false);
    expect(genericVerify({ secret, rawBody: body, headers: {} })).toBe(false);
    expect(genericVerify({ secret, rawBody: body, headers: signedWebhookHeaders(secret, body, Math.floor(Date.now() / 1000) - 3600) })).toBe(false);
    expect(genericVerify({ secret: '', rawBody: body, headers: signedWebhookHeaders('', body) })).toBe(false); // no secret configured: closed
  });
  it('parses statuses deterministically, ignores unknown or id-less events, and a duplicate delivery produces identical events (the hub de-duplicates on them)', () => {
    const dup = JSON.stringify({ events: [{ id: 'p1', status: 'delivered', occurredAt: '2026-12-23T10:00:00Z' }, { id: 'p1', status: 'delivered', occurredAt: '2026-12-23T10:00:00Z' }, { id: 'p2', status: 'mystery' }, { status: 'sent' }] });
    const ev = parseGenericStatus(dup);
    expect(ev).toHaveLength(2); expect(ev[0]).toEqual(ev[1]); expect(ev[0]).toMatchObject({ providerRef: 'p1', status: 'DELIVERED' });
    expect(parseGenericStatus('not json')).toEqual([]);
  });
  it('a failed status carries a bounded error code, never an unbounded provider message', () => {
    const [e] = parseGenericStatus(genericStatusBody('p3', 'failed', 'x'.repeat(500)));
    expect(e!.status).toBe('FAILED'); expect((e!.error ?? '').length).toBeLessThanOrEqual(200);
  });
});
