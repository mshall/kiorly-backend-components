import {
  canCorrect, canEdit, costLineAccess, costLineHash, decide, effectiveLines, validateCostLine, type CostLineInput, type CountableLine, type ValidatedCostLine,
} from './control-center-cost-lines';

const base: CostLineInput = { category: 'CLOUD_HOSTING', amountMinor: 250_000n, currency: 'EGP', period: '2026-11', sourceClass: 'ACTUAL_INVOICED', owner: 'sub-owner', sourceRef: 'INV-1' };
const errs = (i: CostLineInput): string[] => { const v = validateCostLine(i); return v.ok ? [] : v.errors; };

describe('cost line validation', () => {
  it('accepts a complete line and defaults the market', () => {
    const v = validateCostLine(base);
    expect(v.ok).toBe(true);
    if (v.ok) { expect(v.value.market).toBe('EG'); expect(v.value.section).toBe('DIRECT'); }
  });
  it('requires every field class', () => {
    expect(errs({ ...base, category: 'PAYROLL' })).toContain('CATEGORY_INVALID');
    expect(errs({ ...base, currency: 'XXX' })).toContain('CURRENCY_INVALID');
    expect(errs({ ...base, period: '2026-13' })).toContain('PERIOD_INVALID');
    expect(errs({ ...base, period: '2026-1' })).toContain('PERIOD_INVALID');
    expect(errs({ ...base, sourceClass: 'GUESS' })).toContain('SOURCE_CLASS_INVALID');
    expect(errs({ ...base, owner: ' ' })).toContain('OWNER_REQUIRED');
    expect(errs({ ...base, amountMinor: null })).toContain('AMOUNT_REQUIRED');
    expect(errs({ ...base, amountMinor: -1n })).toContain('AMOUNT_OUT_OF_RANGE');
    expect(errs({ ...base, sourceRef: null })).toContain('INVOICE_REFERENCE_REQUIRED');
  });
  it('UNAVAILABLE carries no amount; other classes must', () => {
    expect(errs({ ...base, sourceClass: 'UNAVAILABLE', amountMinor: null, sourceRef: null })).toEqual([]);
    expect(errs({ ...base, sourceClass: 'UNAVAILABLE', amountMinor: 5n })).toContain('UNAVAILABLE_MUST_HAVE_NO_AMOUNT');
  });
  it('refuses individual compensation data and person fields', () => {
    expect(errs({ ...base, note: 'monthly salary for the on-call engineer' })).toContain('COMPENSATION_DATA_REFUSED:note');
    expect(errs({ ...base, vendor: 'Payroll run' })).toContain('COMPENSATION_DATA_REFUSED:vendor');
    expect(errs({ ...base, note: 'Q4 bonus' })).toContain('COMPENSATION_DATA_REFUSED:note');
    expect(errs({ ...base, employeeRef: 'e-1' })).toContain('FIELD_NOT_ALLOWED:employeeRef');
    expect(errs({ ...base, patientId: 'p-1' })).toContain('FIELD_NOT_ALLOWED:patientId');
  });
  it('has no payroll or per-person category by construction', () => {
    for (const c of ['PAYROLL', 'SALARY', 'COMPENSATION', 'STAFF_COST']) expect(errs({ ...base, category: c })).toContain('CATEGORY_INVALID');
  });
  it('hash is stable and changes with the amount', () => {
    const a = validateCostLine(base); const b = validateCostLine({ ...base, amountMinor: 250_001n });
    if (!a.ok || !b.ok) throw new Error('setup');
    expect(costLineHash(a.value)).toBe(costLineHash(a.value));
    expect(costLineHash(a.value)).not.toBe(costLineHash(b.value));
  });
});

describe('negative authorization (finance scope, deny by default)', () => {
  const READERS = ['sales', 'kiorly_ops', 'kiorly_admin', 'marketplace_super_admin', 'business_super_admin', 'kiorly_finance'];
  const WRITERS = ['finance', 'platform_owner', 'super_admin', 'ops_admin'];
  const DENIED = ['support', 'marketing', 'growth_admin', 'patient', 'provider', 'nobody', 'engineer', 'hr'];
  it('read: any GLOBAL_FINANCIAL_GOVERNANCE holder', () => {
    for (const r of [...READERS, ...WRITERS]) expect(costLineAccess([r], 'read')).toBe(true);
  });
  it('write actions: only write holders; read-only and product-scoped roles denied', () => {
    for (const r of WRITERS) for (const a of ['submit', 'approve', 'correct'] as const) expect(costLineAccess([r], a)).toBe(true);
    for (const r of READERS) for (const a of ['submit', 'approve', 'correct'] as const) expect(costLineAccess([r], a)).toBe(false);
  });
  it('unrelated roles and an empty token are denied everything', () => {
    for (const r of DENIED) for (const a of ['read', 'submit', 'approve', 'correct'] as const) {
      // marketing and growth_admin hold GLOBAL read only
      const expected = (r === 'marketing' || r === 'growth_admin') && a === 'read';
      expect(costLineAccess([r], a)).toBe(expected);
    }
    expect(costLineAccess([], 'read')).toBe(false);
  });
  it('finance role next to a Business-family role keeps governance only (still write on global)', () => {
    expect(costLineAccess(['finance', 'kiorly_ops'], 'approve')).toBe(true);
  });
});

describe('maker-checker', () => {
  const row = { id: 'c1', status: 'PENDING_CHECK' as const, makerSub: 'maker' };
  it('independent checker with write scope approves', () => {
    expect(decide(row, { sub: 'checker', roles: ['finance'] }, 'APPROVE')).toEqual({ ok: true, status: 'APPROVED' });
  });
  it('maker cannot approve their own line, even with a write role', () => {
    expect(decide(row, { sub: 'maker', roles: ['finance'] }, 'APPROVE')).toEqual({ ok: false, code: 'SELF_APPROVAL' });
    expect(decide(row, { sub: 'maker', roles: ['platform_owner'] }, 'REJECT', 'x')).toEqual({ ok: false, code: 'SELF_APPROVAL' });
  });
  it('a read-only role cannot decide', () => {
    expect(decide(row, { sub: 'checker', roles: ['kiorly_ops'] }, 'APPROVE')).toEqual({ ok: false, code: 'FORBIDDEN_FINANCE_SCOPE' });
  });
  it('rejection needs a reason', () => {
    expect(decide(row, { sub: 'checker', roles: ['finance'] }, 'REJECT')).toEqual({ ok: false, code: 'REASON_REQUIRED' });
    expect(decide(row, { sub: 'checker', roles: ['finance'] }, 'REJECT', 'wrong period')).toEqual({ ok: true, status: 'REJECTED' });
  });
  it('an approved line is immutable: no second decision, no edit', () => {
    const approved = { ...row, status: 'APPROVED' as const, checkerSub: 'checker' };
    expect(decide(approved, { sub: 'other', roles: ['finance'] }, 'REJECT', 'oops')).toEqual({ ok: false, code: 'IMMUTABLE' });
    expect(canEdit(approved)).toEqual({ ok: false, code: 'IMMUTABLE' });
    expect(canEdit(row)).toEqual({ ok: true });
  });
  it('corrections target approved lines only and need write scope', () => {
    expect(canCorrect({ status: 'APPROVED' }, { roles: ['finance'] })).toEqual({ ok: true });
    expect(canCorrect({ status: 'PENDING_CHECK' }, { roles: ['finance'] })).toEqual({ ok: false, code: 'SUPERSEDE_TARGET_NOT_APPROVED' });
    expect(canCorrect({ status: 'APPROVED' }, { roles: ['sales'] })).toEqual({ ok: false, code: 'FORBIDDEN_FINANCE_SCOPE' });
  });
});

function line(id: string, over: Partial<CountableLine> = {}): CountableLine {
  const v = validateCostLine(base);
  if (!v.ok) throw new Error('setup');
  const val: ValidatedCostLine = v.value;
  return { ...val, id, status: 'APPROVED', approvedAt: `2026-12-01T00:00:0${id.length}Z`, ...over };
}

describe('effective lines (double count prevention)', () => {
  it('a correction supersedes its target in full', () => {
    const a = line('a', { amountMinor: 100n, sourceRef: 'INV-9', approvedAt: '2026-12-01T00:00:00Z' });
    const b = line('b', { amountMinor: 120n, sourceRef: 'INV-9', supersedesId: 'a', approvedAt: '2026-12-05T00:00:00Z' });
    const r = effectiveLines([a, b]);
    expect(r.counted.map((x) => x.id)).toEqual(['b']);
    expect(r.superseded).toEqual(['a']);
  });
  it('the same source reference is counted once', () => {
    const a = line('a', { approvedAt: '2026-12-01T00:00:00Z' });
    const b = line('b', { approvedAt: '2026-12-02T00:00:00Z' });
    const r = effectiveLines([b, a]);
    expect(r.counted.map((x) => x.id)).toEqual(['a']);
    expect(r.duplicates).toEqual(['b']);
  });
  it('pending and rejected lines never count', () => {
    const r = effectiveLines([line('a', { status: 'PENDING_CHECK' }), line('b', { status: 'REJECTED' }), line('c', { sourceRef: 'INV-3' })]);
    expect(r.counted.map((x) => x.id)).toEqual(['c']);
  });
});
