import { BreakerRegistry, CircuitBreaker } from './circuit-breaker';
import { FailoverAdapter, classifyTransportError } from './adapters';
import { ScriptedAdapter, sampleMessage, step } from './testkit/scripted-adapter';

const clock = () => { let t = 1_000_000; return { now: () => t, tick: (ms: number) => { t += ms; } }; };
const on = { enabled: true, failureThreshold: 3, windowMs: 10_000, openMs: 5_000, halfOpenProbes: 1 };

describe('circuit breaker (fake clock)', () => {
  it('is disabled by default: any number of failures leaves it CLOSED and allowing', () => {
    const c = clock(); const b = new CircuitBreaker({}, c.now);
    for (let i = 0; i < 50; i++) b.failure(); expect(b.state).toBe('CLOSED'); expect(b.allow()).toBe(true);
  });
  it('opens after the threshold inside the window, fails fast, then goes HALF_OPEN after openMs', () => {
    const c = clock(); const b = new CircuitBreaker(on, c.now);
    b.failure(); b.failure(); expect(b.state).toBe('CLOSED'); b.failure();
    expect(b.state).toBe('OPEN'); expect(b.allow()).toBe(false); expect(b.retryInMs()).toBe(5000);
    c.tick(4999); expect(b.state).toBe('OPEN'); c.tick(1); expect(b.state).toBe('HALF_OPEN');
  });
  it('failures older than the window do not count', () => {
    const c = clock(); const b = new CircuitBreaker(on, c.now);
    b.failure(); b.failure(); c.tick(10_001); b.failure(); expect(b.state).toBe('CLOSED');
  });
  it('half-open admits only the configured number of probes; a success closes, a failure re-opens for a full openMs', () => {
    const c = clock(); const b = new CircuitBreaker(on, c.now); for (let i = 0; i < 3; i++) b.failure();
    c.tick(5000); expect(b.allow()).toBe(true); expect(b.allow()).toBe(false);
    b.failure(); expect(b.state).toBe('OPEN'); c.tick(4000); expect(b.state).toBe('OPEN'); c.tick(1000); expect(b.allow()).toBe(true); b.success(); expect(b.state).toBe('CLOSED'); expect(b.allow()).toBe(true);
  });
  it('non provider-level failures (bad recipient, bad payload) never open it', () => {
    const c = clock(); const b = new CircuitBreaker(on, c.now); for (let i = 0; i < 20; i++) b.failure(false); expect(b.state).toBe('CLOSED');
  });
  it('consecutive-failure rule and a success resetting the streak', () => {
    const c = clock(); const b = new CircuitBreaker({ ...on, failureThreshold: 100, consecutiveFailures: 2 }, c.now);
    b.failure(); b.success(); b.failure(); expect(b.state).toBe('CLOSED'); b.failure(); expect(b.state).toBe('OPEN');
  });
});

describe('failover uses the breaker', () => {
  const mk = (a: ScriptedAdapter, b: ScriptedAdapter, reg?: BreakerRegistry) => new FailoverAdapter('SMS', [{ provider: 'p1', adapter: a }, { provider: 'p2', adapter: b }], reg);
  it('without a registry, behaviour is unchanged (every message still tries the failing primary first)', async () => {
    const a = new ScriptedAdapter('SMS', Array(5).fill(step.timeout())); const b = new ScriptedAdapter('SMS'); const f = mk(a, b);
    for (let i = 0; i < 5; i++) await f.send(sampleMessage('SMS', { messageId: `m${i}` }));
    expect(a.calls).toHaveLength(5);
  });
  it('an OPEN provider is skipped without a call; after openMs one probe goes through and a success closes it', async () => {
    const c = clock(); const reg = new BreakerRegistry(on, c.now);
    const a = new ScriptedAdapter('SMS', [step.timeout(), step.timeout(), step.timeout()]); const b = new ScriptedAdapter('SMS'); const f = mk(a, b, reg);
    for (let i = 0; i < 3; i++) expect(await f.send(sampleMessage('SMS', { messageId: `m${i}` }))).toMatchObject({ ok: true, provider: 'p2' });
    expect(reg.snapshot()['SMS:p1']).toBe('OPEN');
    await f.send(sampleMessage('SMS', { messageId: 'm3' })); expect(a.calls).toHaveLength(3); // skipped
    c.tick(5000); expect(await f.send(sampleMessage('SMS', { messageId: 'm4' }))).toMatchObject({ ok: true, provider: 'p1' });
    expect(reg.snapshot()['SMS:p1']).toBe('CLOSED');
  });
  it('a rejected recipient does not count against the provider', async () => {
    const reg = new BreakerRegistry(on); const a = new ScriptedAdapter('SMS', Array(10).fill(step.recipientRejected())); const f = mk(a, new ScriptedAdapter('SMS'), reg);
    for (let i = 0; i < 10; i++) await f.send(sampleMessage('SMS'));
    expect(reg.snapshot()['SMS:p1']).toBe('CLOSED');
  });
  it('all providers open: the result is CIRCUIT_OPEN, classed retryable and provider-level, so the hub queues it', async () => {
    const reg = new BreakerRegistry(on); const a = new ScriptedAdapter('SMS', Array(3).fill(step.timeout())); const b = new ScriptedAdapter('SMS', Array(3).fill(step.network())); const f = mk(a, b, reg);
    for (let i = 0; i < 3; i++) await f.send(sampleMessage('SMS'));
    const r = await f.send(sampleMessage('SMS'));
    expect(r).toMatchObject({ ok: false, error: 'CIRCUIT_OPEN', retryable: true }); expect(classifyTransportError(r.error)).toEqual({ retryable: true, providerLevel: true });
    expect(a.calls).toHaveLength(3); expect(b.calls).toHaveLength(3);
  });
});
