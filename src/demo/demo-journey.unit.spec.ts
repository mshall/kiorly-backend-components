import { DemoJourney, demoRoutesEnabled, STEPS } from './demo-journey';

describe('investor demo journey (T16 demo reset)', () => {
  it('runs the whole journey with nothing delivered, published or moved, then resets to the start', () => {
    const j = new DemoJourney();
    for (let i = 0; i < STEPS.length; i++) j.advance();
    const s = j.state();
    expect(s.done).toEqual([...STEPS]); expect(s.next).toBeNull();
    expect(s.appointment.status).toBe('COMPLETED');
    expect(s.captured.length).toBe(3); expect(s.captured.every((c) => c.delivered === false)).toBe(true);
    expect(s.review).toEqual({ text: expect.any(String), published: false });
    expect(s.payment).toMatchObject({ status: 'SIMULATED', moved: false });
    expect(s.tenantId.startsWith('demo-')).toBe(true); expect(s.label.ar).toMatch(/تجريبية/);
    const r = j.reset();
    expect(r.done).toEqual([]); expect(r.captured).toEqual([]); expect(r.review).toBeNull(); expect(r.payment.status).toBe('NONE'); expect(r.resets).toBe(1); expect(r.next).toBe('SEARCH');
  });
  it('state() returns a copy: editing it does not change the journey', () => {
    const j = new DemoJourney(); const s = j.state(); s.done.push('BOOK'); expect(j.state().done).toEqual([]);
  });
  it('routes are enabled only in INVESTOR_DEMO', () => {
    expect(demoRoutesEnabled('INVESTOR_DEMO')).toBe(true); expect(demoRoutesEnabled('investor-demo')).toBe(true);
    for (const v of [undefined, '', 'LIVE', 'INTERNAL_TEST', 'PUBLIC_PRELAUNCH']) expect(demoRoutesEnabled(v)).toBe(false);
  });
});
