import { WebhookRouteRegistry } from './webhook-routes';
import { SINK_CONSENT_REVOKED, type ConsentRevocationSink } from './patient-identity-sinks';

/** Port contract of the inbound webhook routing (service separation R3): the semantics the former switch had, now owned by the registry. */
describe('WebhookRouteRegistry (inbound webhook routing port)', () => {
  const ctx = { registrationId: null };
  it('an unregistered type is IGNORED (forward compatible)', async () => {
    expect(await new WebhookRouteRegistry().route({ type: 'SomethingNew' }, ctx)).toBe('IGNORED');
  });
  it('the exact type decides; the handler outcome passes through unchanged', async () => {
    const r = new WebhookRouteRegistry().on('A', () => 'APPLIED').on(['B', 'C'], async (e) => `got:${e.type}`);
    expect(await r.route({ type: 'A' }, ctx)).toBe('APPLIED');
    expect(await r.route({ type: 'C' }, ctx)).toBe('got:C');
  });
  it('a type has exactly one primary handler: a second registration fails at boot', () => {
    const r = new WebhookRouteRegistry().on('A', () => 'APPLIED');
    expect(() => r.on(['X', 'A'], () => 'IGNORED')).toThrow(/already has a handler/);
  });
  it('prefix routes match case-insensitively, after the exact types', async () => {
    const r = new WebhookRouteRegistry().on('telehealth.special', () => 'EXACT').onPrefix('telehealth.', () => 'PREFIX');
    expect(await r.route({ type: 'Telehealth.Started' }, ctx)).toBe('PREFIX');
    expect(await r.route({ type: 'telehealth.special' }, ctx)).toBe('EXACT');
  });
  it('observers run before / after the primary in order, and not after a failing primary', async () => {
    const calls: string[] = [];
    const r = new WebhookRouteRegistry().on('E', () => { calls.push('primary'); return 'APPLIED'; })
      .observe('E', 'after', () => { calls.push('after10'); }, 10).observe('E', 'after', () => { calls.push('after0'); }, 0).observe('E', 'before', () => { calls.push('before'); });
    expect(await r.route({ type: 'E' }, ctx)).toBe('APPLIED');
    expect(calls).toEqual(['before', 'primary', 'after0', 'after10']);
    const f = new WebhookRouteRegistry().on('F', () => { throw new Error('boom'); }).observe('F', 'after', () => { calls.push('never'); });
    await expect(f.route({ type: 'F' }, ctx)).rejects.toThrow('boom');
    expect(calls).not.toContain('never');
  });
  it('an observer alone does not make an event routed: the outcome is IGNORED but the observer still runs', async () => {
    let ran = false;
    const r = new WebhookRouteRegistry().observe('O', 'after', () => { ran = true; });
    expect(await r.route({ type: 'O' }, ctx)).toBe('IGNORED');
    expect(ran).toBe(true);
  });
  it('restricted sources fail closed: only the types a zone permitted', () => {
    const r = new WebhookRouteRegistry();
    expect(r.sourcePermits('radiology', 'RadiologyReportReleased')).toBe(false);
    r.permitSourceEvents('radiology', ['RadiologyReportReleased']).permitSourceEvents('radiology', new Set(['FormSubmitted']));
    expect(r.sourcePermits('radiology', 'RadiologyReportReleased')).toBe(true);
    expect(r.sourcePermits('radiology', 'FormSubmitted')).toBe(true);
    expect(r.sourcePermits('dental', 'RadiologyReportReleased')).toBe(false);
  });
  it('sinks keep registration order; the first that handles the purpose decides', () => {
    const r = new WebhookRouteRegistry();
    const a: ConsentRevocationSink = { handles: (p) => p === 'RADIO', onClinicConsentRevoked: async () => 'A' };
    const b: ConsentRevocationSink = { handles: (p) => p !== 'RADIO', onClinicConsentRevoked: async () => 'B' };
    r.addSink(SINK_CONSENT_REVOKED, a).addSink(SINK_CONSENT_REVOKED, b);
    const pick = (p: string) => r.sinks<ConsentRevocationSink>(SINK_CONSENT_REVOKED).find((s) => s.handles(p));
    expect(pick('RADIO')).toBe(a); expect(pick('OTHER')).toBe(b);
    expect(r.sinks('missing')).toEqual([]);
  });
});
