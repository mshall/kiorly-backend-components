import { UNALLOCATED, allocate, allocateMany, policyHash, reconcile, validatePolicy, type AllocationPolicy } from './control-center-cost-allocation';

const pol = (weights: Array<{ target: string; bps: number }>, over: Partial<AllocationPolicy> = {}): AllocationPolicy => ({
  policyKey: 'shared-cloud', version: 1, categories: ['CLOUD_HOSTING'], driver: 'paying organizations per product at period end', rationale: 'Proportional to paying orgs (PROPOSED_DEFAULT)',
  weights, effectiveFrom: '2026-11', status: 'APPROVED', ...over,
});
const amt = (r: ReturnType<typeof allocate>, t: string): bigint => (r.shares.find((s) => s.target === t) as { amountMinor: bigint }).amountMinor;

describe('allocation with an explicit UNALLOCATED bucket', () => {
  it('100,001 at 50/30/10 percent: 50000, 30000, 10000 and 10001 left UNALLOCATED', () => {
    const p = pol([{ target: 'clinic', bps: 5000 }, { target: 'pharmacy', bps: 3000 }, { target: 'lab', bps: 1000 }]);
    const r = allocate(100_001n, 'EGP', p);
    expect([amt(r, 'clinic'), amt(r, 'pharmacy'), amt(r, 'lab')]).toEqual([50_000n, 30_000n, 10_000n]);
    expect(r.unallocatedMinor).toBe(10_001n);
    expect(r.reconciles).toBe(true);
    expect(reconcile(r, p).ok).toBe(true);
  });
  it('101 at 33.33/33.33/33.34: remainder units by largest fraction then key: 34, 33, 34, nothing left over', () => {
    const p = pol([{ target: 'a', bps: 3333 }, { target: 'b', bps: 3333 }, { target: 'c', bps: 3334 }]);
    const r = allocate(101n, 'EGP', p);
    expect([amt(r, 'a'), amt(r, 'b'), amt(r, 'c')]).toEqual([34n, 33n, 34n]);
    expect(r.unallocatedMinor).toBe(0n);
  });
  it('no weights at all means everything is UNALLOCATED, never silently spread', () => {
    const r = allocate(500n, 'EGP', pol([{ target: 'a', bps: 0 }]));
    expect(amt(r, 'a')).toBe(0n);
    expect(r.unallocatedMinor).toBe(500n);
  });
  it('credits (negative sources) allocate by magnitude with the sign kept', () => {
    const p = pol([{ target: 'a', bps: 3333 }, { target: 'b', bps: 3333 }, { target: 'c', bps: 3334 }]);
    const r = allocate(-101n, 'EGP', p);
    expect([amt(r, 'a'), amt(r, 'b'), amt(r, 'c')]).toEqual([-34n, -33n, -34n]);
    expect(r.reconciles).toBe(true);
  });
  it('reconciliation detects a tampered result', () => {
    const p = pol([{ target: 'a', bps: 10_000 }]);
    const r = allocate(1_000n, 'EGP', p);
    expect(reconcile({ ...r, unallocatedMinor: 1n }, p)).toEqual({ ok: false, problems: ['SUM_MISMATCH'] });
    expect(reconcile({ ...r, shares: [{ ...r.shares[0], target: 'zzz' }] }, p).problems).toContain('UNKNOWN_TARGET:zzz');
  });
  it('explains every share', () => {
    const r = allocate(1_000n, 'EGP', pol([{ target: 'a', bps: 2500 }]));
    expect(r.shares[0].explain).toContain('2500 bps');
    expect(r.shares[0].explain).toContain('shared-cloud v1');
  });
  it('exhaustive: allocated plus residual always equals the source', () => {
    const p = pol([{ target: 'a', bps: 1234 }, { target: 'b', bps: 4321 }, { target: 'c', bps: 777 }, { target: 'd', bps: 1 }]);
    for (let s = 0n; s < 2_000n; s += 7n) {
      const r = allocate(s, 'EGP', p);
      expect(r.shares.reduce((a, x) => a + x.amountMinor, 0n) + r.unallocatedMinor).toBe(s);
      expect(r.unallocatedMinor >= 0n).toBe(true);
    }
  });
});

describe('policy validation and versioning', () => {
  it('rejects weights above 100 percent, duplicates, the reserved bucket name, empty explanation', () => {
    expect(validatePolicy(pol([{ target: 'a', bps: 6000 }, { target: 'b', bps: 5000 }]))).toContain('WEIGHTS_EXCEED_100_PERCENT');
    expect(validatePolicy(pol([{ target: 'a', bps: 1 }, { target: 'a', bps: 2 }]))).toContain('TARGET_DUPLICATE:a');
    expect(validatePolicy(pol([{ target: UNALLOCATED, bps: 1 }]))).toContain('TARGET_INVALID');
    expect(validatePolicy(pol([{ target: 'a', bps: 1.5 }]))).toContain('WEIGHT_INVALID:a');
    expect(validatePolicy(pol([{ target: 'a', bps: 1 }], { rationale: ' ' }))).toContain('EXPLANATION_REQUIRED');
    expect(validatePolicy(pol([]))).toContain('NO_TARGETS');
    expect(() => allocate(10n, 'EGP', pol([{ target: 'a', bps: 20_000 }]))).toThrow('INVALID_POLICY');
  });
  it('a new version has a different hash; the same content hashes identically regardless of weight order', () => {
    const w = [{ target: 'a', bps: 1000 }, { target: 'b', bps: 2000 }];
    expect(policyHash(pol(w))).toBe(policyHash(pol([...w].reverse())));
    expect(policyHash(pol(w))).not.toBe(policyHash(pol(w, { version: 2 })));
    expect(policyHash(pol(w))).not.toBe(policyHash(pol([{ target: 'a', bps: 1001 }, w[1]])));
  });
});

describe('allocateMany never crosses currencies', () => {
  it('EGP 1000 and USD 500 at 50 percent', () => {
    const r = allocateMany([{ currency: 'EGP', amountMinor: 1_000n }, { currency: 'USD', amountMinor: 500n }, { currency: 'EGP', amountMinor: 3n }], pol([{ target: 'a', bps: 5000 }]));
    expect(r.perCurrency.EGP).toMatchObject({ sourceMinor: 1_003n, reconciles: true });
    // hand: 1000 -> 500 (residual 500); 3 -> allocated floor(1.5)=1 (residual 2). Totals 501 allocated, 502 UNALLOCATED, 501+502 = 1003.
    expect(r.perCurrency.EGP.byTarget.a).toBe(501n);
    expect(r.perCurrency.EGP.unallocatedMinor).toBe(502n);
    expect(r.perCurrency.USD).toMatchObject({ sourceMinor: 500n, unallocatedMinor: 250n, reconciles: true });
    expect(r.perCurrency.USD.byTarget.a).toBe(250n);
  });
});
