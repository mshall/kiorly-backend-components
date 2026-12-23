import { InMemorySendIntentStore, IntentGuardedAdapter, SEND_STATE_UNKNOWN } from './send-intent';
import { ScriptedAdapter, sampleMessage, step } from './testkit/scripted-adapter';

const m = (id = 'comm_1:1') => sampleMessage('SMS', { messageId: id });

describe('send intent: duplicate-send protection (MOCK_VALIDATED)', () => {
  it('happy path: SUBMITTING is written before the provider call, then ACCEPTED; a repeat returns the stored ref without a second call', async () => {
    const store = new InMemorySendIntentStore(); const p = new ScriptedAdapter('SMS');
    let seenDuringCall: string | undefined;
    const spy = { ...p, channel: p.channel, mode: p.mode, send: async (x: any) => { seenDuringCall = store.rows.get('comm_1:1')?.state; return p.send(x); } };
    const g = new IntentGuardedAdapter(spy as any, store);
    const a = await g.send(m()); const b = await g.send(m());
    expect(seenDuringCall).toBe('SUBMITTING');
    expect(a.ok && b.ok && a.providerRef === b.providerRef).toBe(true);
    expect(p.calls).toHaveLength(1); expect(store.rows.get('comm_1:1')!.state).toBe('ACCEPTED');
  });
  it.each([['timeout', step.timeout()], ['network loss', step.network()], ['thrown error', step.throws()]])('%s after submit: UNKNOWN, and a retry never re-sends', async (_n, s) => {
    const store = new InMemorySendIntentStore(); const p = new ScriptedAdapter('SMS', [s]); const g = new IntentGuardedAdapter(p, store);
    const first = await g.send(m()); const retry = await g.send(m());
    expect(first).toMatchObject({ ok: false, error: SEND_STATE_UNKNOWN, retryable: false }); expect(retry.error).toBe(SEND_STATE_UNKNOWN);
    expect(p.calls).toHaveLength(1); expect(store.rows.get('comm_1:1')!.state).toBe('UNKNOWN');
  });
  it('crash simulation: the process dies after SUBMITTING was stored (adapter never answered); the restarted sender finds SUBMITTING and does not send', async () => {
    const store = new InMemorySendIntentStore();
    await store.begin('comm_1:1', 1); // what the crashed process left behind
    const p = new ScriptedAdapter('SMS'); const restarted = new IntentGuardedAdapter(p, store);
    expect(await restarted.send(m())).toMatchObject({ ok: false, error: SEND_STATE_UNKNOWN });
    expect(p.calls).toHaveLength(0);
  });
  it('crash after the provider accepted but before ACCEPTED was stored: still no resend; reconciliation by webhook closes it as ACCEPTED and the next call returns that ref', async () => {
    const store = new InMemorySendIntentStore(); await store.begin('comm_1:1', 1);
    const p = new ScriptedAdapter('SMS'); const g = new IntentGuardedAdapter(p, store);
    expect(await g.resolve('comm_1:1', { accepted: true, providerRef: 'prov_77' })).toBe(true);
    expect(await g.send(m())).toMatchObject({ ok: true, providerRef: 'prov_77' }); expect(p.calls).toHaveLength(0);
  });
  it('reconciliation that proves "not sent" re-opens the key for exactly one controlled resend', async () => {
    const store = new InMemorySendIntentStore(); const p = new ScriptedAdapter('SMS', [step.timeout()]); const g = new IntentGuardedAdapter(p, store);
    await g.send(m());
    expect(await g.resolve('comm_1:1', { accepted: false, reason: 'provider status: not found' })).toBe(true);
    expect(await g.send(m())).toMatchObject({ ok: true }); expect(p.calls).toHaveLength(2); expect(store.rows.get('comm_1:1')!.attempts).toBe(2);
  });
  it.each([['rate limited', step.rateLimited()], ['credential refused', step.unauthorized()], ['recipient rejected', step.recipientRejected()], ['unapproved template', step.badPayload()]])('%s is a definite refusal: FAILED, and a later retry may send again', async (_n, s) => {
    const store = new InMemorySendIntentStore(); const p = new ScriptedAdapter('SMS', [s]); const g = new IntentGuardedAdapter(p, store);
    const first = await g.send(m()); expect(first.ok).toBe(false); expect(first.error).not.toBe(SEND_STATE_UNKNOWN);
    expect(await g.send(m())).toMatchObject({ ok: true }); expect(p.calls).toHaveLength(2);
  });
  it('two concurrent sends of the same key reach the provider once (begin is atomic)', async () => {
    const store = new InMemorySendIntentStore(); const p = new ScriptedAdapter('SMS'); const g = new IntentGuardedAdapter(p, store);
    const [a, b] = await Promise.all([g.send(m()), g.send(m())]);
    expect(p.calls).toHaveLength(1); expect([a.ok, b.ok].sort()).toEqual([false, true]); expect([a.error, b.error].filter(Boolean)).toEqual([SEND_STATE_UNKNOWN]);
  });
  it('resolve does nothing for an unknown key or an already settled intent', async () => {
    const store = new InMemorySendIntentStore(); const g = new IntentGuardedAdapter(new ScriptedAdapter('SMS'), store);
    expect(await g.resolve('nope', { accepted: true, providerRef: 'x' })).toBe(false);
    await g.send(m()); expect(await g.resolve('comm_1:1', { accepted: false, reason: 'x' })).toBe(false);
  });
  it('a message with no id is passed through unguarded (documented)', async () => {
    const p = new ScriptedAdapter('SMS'); const g = new IntentGuardedAdapter(p, new InMemorySendIntentStore());
    expect((await g.send(sampleMessage('SMS', { messageId: undefined }))).ok).toBe(true);
  });
});
