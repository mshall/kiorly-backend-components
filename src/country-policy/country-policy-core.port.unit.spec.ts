import { assertPolicyCore, loadPolicyCore } from './country-policy-core.port';

const FULL = { REQUIRED_VALIDATOR: { LEGAL: 'COUNSEL' }, transition: () => 0, evaluate: () => 0, effectiveStateAt: () => 0, stateAt: () => 0, windowEnd: () => undefined, verifyEventChain: () => null, contentHash: () => '', recordValidAt: () => true };

describe('the core must be policy-governance 1.2.0 or newer', () => {
  it('accepts a complete core and returns the same object', () => { expect(assertPolicyCore(FULL)).toBe(FULL); });
  it('refuses a core without windowEnd (engines older than 1.2.0): the store must not start without the window-close rule', () => {
    const { windowEnd: _w, ...old } = FULL; void _w;
    expect(() => assertPolicyCore(old)).toThrow(/too old or incomplete.*windowEnd/);
  });
  it.each(['transition', 'evaluate', 'effectiveStateAt', 'stateAt', 'verifyEventChain', 'contentHash', 'recordValidAt'])('refuses a core without %s', (k) => {
    expect(() => assertPolicyCore({ ...FULL, [k]: undefined })).toThrow(k);
  });
  it('refuses a missing REQUIRED_VALIDATOR table and a non-object core', () => {
    expect(() => assertPolicyCore({ ...FULL, REQUIRED_VALIDATOR: undefined })).toThrow(/REQUIRED_VALIDATOR/);
    expect(() => assertPolicyCore(undefined)).toThrow(/too old/);
    expect(() => assertPolicyCore(null)).toThrow(/too old/);
  });
  it('loadPolicyCore returns the vendored engines core (1.2.0): it has windowEnd and the per-key evaluator', () => {
    const c = loadPolicyCore();
    expect(typeof c.windowEnd).toBe('function');
    expect(c.windowEnd({ version: { id: 'v', setId: 's', versionNo: 1, country: 'ZZ', effectiveFrom: '2027-01-01T00:00:00.000Z', effectiveTo: '2027-03-01T00:00:00.000Z', params: [], makerId: 'm' }, events: [], records: [] })).toBe('2027-03-01T00:00:00.000Z');
  });
});
