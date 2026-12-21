/** Money in integer minor units of the currency (never floating point). */
const exponent = (currency: string): number => { try { return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2; } catch { return 2; } };
/** "6990.50" -> 699050: integer minor units of the currency, never floating point money. */
export function toMinor(amount: string, currency: string): number {
  const e = exponent(currency); const [whole = '0', frac = ''] = amount.split('.');
  return Number(whole) * 10 ** e + Number(frac.padEnd(e, '0').slice(0, e) || '0');
}

