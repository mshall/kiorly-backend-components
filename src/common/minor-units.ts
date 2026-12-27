// P12-04 (AH-C2, W779): the ISO 4217 minor-unit exponent table and the two pure functions over it, moved out of `policy/policy.calc.ts` so a consumer that only formats
// money (finance-documents) does not import the policy module. No imports, no database, no Nest. `policy.calc.ts` re-exports both names, so every existing import is unchanged.

/** ISO 4217 minor-unit exponent (digits after the decimal point). Unknown currencies default to 2. */
const EXPONENT: Record<string, number> = { EGP: 2, SAR: 2, AED: 2, USD: 2, EUR: 2, GBP: 2, KWD: 3, BHD: 3, OMR: 3, JOD: 3, TND: 3, JPY: 0, KRW: 0 };
export const minorExponent = (currency: string) => EXPONENT[(currency ?? '').toUpperCase()] ?? 2;
export const majorToMinor = (major: number, currency: string) => Math.round(major * 10 ** minorExponent(currency));
