/**
 * Card secrets never reach storage (G01 S14 R043). A PSP event is kept for replay, de-duplication and audit (WebhookReceipt.payload, PayWebhookInbox.eventEnc / rawEnc), so what is kept is the event
 * WITHOUT the full card number, the security code, track data and PIN. Kept: brand, last4, expiry, fingerprint, 3-D Secure result (the allowed set on PaymentIntent). Two rules, both applied:
 * by key name (the usual spellings) and by value (any 13-19 digit string that passes the Luhn check, wherever it sits).
 */
const SECRET_KEY = /^(number|pan|card[-_ ]?number|cardnumber|primary[-_ ]?account[-_ ]?number|cvv2?|cvc2?|cid|security[-_ ]?code|securitycode|card[-_ ]?code|track[-_ ]?[12]?(data)?|track|pin|pin[-_ ]?block)$/i;
const DIGITS = /\b\d(?:[ -]?\d){12,18}\b/g;
const luhn = (d: string): boolean => { let sum = 0; let dbl = false; for (let i = d.length - 1; i >= 0; i--) { let n = d.charCodeAt(i) - 48; if (dbl) { n *= 2; if (n > 9) n -= 9; } sum += n; dbl = !dbl; } return sum % 10 === 0; };
export const CARD_SECRET_MASK = '[REMOVED]';

const scrubString = (s: string): string => s.replace(DIGITS, (m) => { const d = m.replace(/[ -]/g, ''); return d.length >= 13 && d.length <= 19 && luhn(d) ? CARD_SECRET_MASK : m; });

export function scrubCardSecrets<T>(v: T, depth = 0): T {
  if (depth > 12) return v;
  if (typeof v === 'string') return scrubString(v) as unknown as T;
  if (Array.isArray(v)) return v.map((x) => scrubCardSecrets(x, depth + 1)) as unknown as T;
  if (v && typeof v === 'object' && !(v instanceof Date)) return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, SECRET_KEY.test(k) ? CARD_SECRET_MASK : scrubCardSecrets(x, depth + 1)])) as T;
  return v;
}

/** The raw request body as it is stored: parsed, scrubbed and written back; a body that is not JSON is scrubbed as text. */
export function scrubRawBody(raw: string): string {
  try { return JSON.stringify(scrubCardSecrets(JSON.parse(raw))); } catch { return scrubString(raw); }
}
