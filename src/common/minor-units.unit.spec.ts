import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatMinor } from '../finance-documents/finance-documents';
import * as policyPublic from '../policy/policy-public';
import { majorToMinor, minorExponent } from './minor-units';

// P12-04 (AH-C2, W779). Expected values are frozen literals produced by the implementation that lived in policy/policy.calc.ts before the move (same table, same default 2, same Math.round).
const AMOUNTS = [0, 1.005, 123.456, 0.5, 99999.9995];
const FROZEN: Array<[string | null | undefined, number, number[]]> = [
  ['EGP', 2, [0, 100, 12346, 50, 10000000]], ['SAR', 2, [0, 100, 12346, 50, 10000000]], ['AED', 2, [0, 100, 12346, 50, 10000000]], ['USD', 2, [0, 100, 12346, 50, 10000000]],
  ['EUR', 2, [0, 100, 12346, 50, 10000000]], ['GBP', 2, [0, 100, 12346, 50, 10000000]], ['KWD', 3, [0, 1005, 123456, 500, 100000000]], ['BHD', 3, [0, 1005, 123456, 500, 100000000]],
  ['OMR', 3, [0, 1005, 123456, 500, 100000000]], ['JOD', 3, [0, 1005, 123456, 500, 100000000]], ['TND', 3, [0, 1005, 123456, 500, 100000000]], ['JPY', 0, [0, 1, 123, 1, 100000]],
  ['KRW', 0, [0, 1, 123, 1, 100000]], ['kwd', 3, [0, 1005, 123456, 500, 100000000]], ['ZZZ', 2, [0, 100, 12346, 50, 10000000]], ['', 2, [0, 100, 12346, 50, 10000000]],
  [undefined, 2, [0, 100, 12346, 50, 10000000]], [null, 2, [0, 100, 12346, 50, 10000000]],
];

describe('minor-units (moved out of policy, P12-04)', () => {
  it.each(FROZEN)('%s: exponent and majorToMinor equal the pre-move results', (cur, exp, minors) => {
    expect(minorExponent(cur as string)).toBe(exp);
    expect(AMOUNTS.map((a) => majorToMinor(a, cur as string))).toEqual(minors);
  });
  it('policy.calc and the policy barrel re-export the very same functions (no copy)', () => {
    expect(policyPublic.minorExponent).toBe(minorExponent);
    expect(policyPublic.majorToMinor).toBe(majorToMinor);
  });
  it('finance-documents formats minor units with the same exponent for 2, 3 and 0 digit currencies', () => {
    expect(formatMinor(12346, 'EGP')).toBe('123.46');
    expect(formatMinor(123456, 'KWD')).toBe('123.456');
    expect(formatMinor(123, 'JPY')).toBe('123');
    expect(formatMinor(-5, 'KWD')).toBe('-0.005');
  });
  it('the module has no imports (no database, no policy, no Nest)', () => {
    const src = readFileSync(join(__dirname, 'minor-units.ts'), 'utf8');
    expect(src).not.toMatch(/^\s*(import|export)\s[^;]*\sfrom\s/m);
    expect(src).not.toMatch(/require\(/);
  });
  it('finance-documents no longer imports the policy module', () => {
    expect(readFileSync(join(__dirname, '../finance-documents/finance-documents.ts'), 'utf8')).not.toMatch(/from '\.\.\/policy\//);
  });
});
