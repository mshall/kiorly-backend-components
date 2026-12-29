/**
 * Q-397 country-aware redaction configuration (Q-393 policy 6.2 D2/D5; defaults mirrored from the Clinic market redaction table).
 * Pure validation/merge only: the actual redaction of outbound text stays the Q-399/Q-396 adapter/wrapper step.
 */
import type { AiCountry } from './ai-types';

export interface AiRedactionPatterns {
  namePattern: string;
  nationalIdPattern: string;
  phonePattern: string;
  emailPattern: string;
}

export const AI_REDACTION_MAX_PATTERN_LENGTH = 512;
export const AI_REDACTION_FIELDS = ['namePattern', 'nationalIdPattern', 'phonePattern', 'emailPattern'] as const;
export type AiRedactionField = (typeof AI_REDACTION_FIELDS)[number];

const EMAIL = '\\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}\\b';

/** EG defaults (Arabic + Latin names; Egyptian national id / mobile shapes). */
const EGYPT_DEFAULT: AiRedactionPatterns = Object.freeze({
  namePattern: '(?:\\b[\\u0600-\\u06FF]{2,}(?:\\s+[\\u0600-\\u06FF]{2,}){1,4}\\b)|(?:\\b[A-Z][a-z]+(?:\\s+[A-Z][a-z]+){1,3}\\b)',
  nationalIdPattern: '\\b(?:\\+?20|0)?1[0125]\\d{8}\\b|\\b\\d{14}\\b',
  phonePattern: '\\b(?:\\+?20|0)?1[0125]\\d{8}\\b',
  emailPattern: EMAIL,
}) as AiRedactionPatterns;

/** AE defaults (Latin names only today: the Arabic-script gap is recorded in the policy, not silently widened here). */
const UAE_DEFAULT: AiRedactionPatterns = Object.freeze({
  namePattern: '(?:\\b[A-Z][a-z]+(?:\\s+[A-Z][a-z]+){1,3}\\b)',
  nationalIdPattern: '\\b784-[0-9]{4}-[0-9]{7}-[0-9]\\b',
  phonePattern: '\\b(?:\\+?971|0)?5[0-9]{8}\\b',
  emailPattern: EMAIL,
}) as AiRedactionPatterns;

export const AI_REDACTION_DEFAULTS: Readonly<Record<AiCountry, AiRedactionPatterns>> = Object.freeze({ EG: EGYPT_DEFAULT, AE: UAE_DEFAULT });

const asCountry = (country: unknown): AiCountry | null => {
  if (typeof country !== 'string') return null;
  const c = country.trim().toUpperCase();
  return c === 'EG' || c === 'AE' ? c : null;
};

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function patternValue(v: unknown): { ok: true; value: string } | { ok: false } {
  if (typeof v !== 'string') return { ok: false };
  const value = v.trim();
  if (!value) return { ok: false };
  // N3 hardening: bound operator-supplied regex size. Catastrophic backtracking cannot be decided in general here; the Q-396/Q-399 adapter
  // must still run redaction with a bounded timeout. This cap only refuses pathological configuration sizes.
  if (value.length > AI_REDACTION_MAX_PATTERN_LENGTH) return { ok: false };
  try {
    const re = new RegExp(value);
    // D5: a pattern must compile and must not match the empty string (it would replace between every character).
    if (re.test('')) return { ok: false };
  } catch {
    return { ok: false };
  }
  return { ok: true, value };
}

/**
 * D5 validation: an override may provide a stricter subset of the four required patterns, but a present field must be a non-empty,
 * compiling regex that does not match the empty string. A non-object redaction value is invalid rather than ignored.
 */
export function validateAiRedactionOverride(raw: unknown): { valid: boolean; invalidFields: string[] } {
  if (raw === undefined || raw === null) return { valid: true, invalidFields: [] };
  if (!isRecord(raw)) return { valid: false, invalidFields: ['redaction'] };
  const invalidFields: string[] = [];
  for (const field of AI_REDACTION_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(raw, field)) continue;
    if (!patternValue(raw[field]).ok) invalidFields.push(field);
  }
  return { valid: invalidFields.length === 0, invalidFields };
}

/** Country defaults merged with the valid override fields. Invalid fields never replace the country default. */
export function mergeAiRedaction(country: AiCountry, raw: unknown): AiRedactionPatterns {
  const base = AI_REDACTION_DEFAULTS[country];
  if (!isRecord(raw)) return { ...base };
  const out: AiRedactionPatterns = { ...base };
  for (const field of AI_REDACTION_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(raw, field)) continue;
    const v = patternValue(raw[field]);
    if (v.ok) out[field] = v.value;
  }
  return out;
}

/**
 * Resolve the effective redaction patterns for a country from `providerConfig.ai`. Unknown country returns null: the policy refuses
 * the country before any redaction pattern is chosen (never the Clinic legacy EG fallback for an unknown market).
 */
export function resolveAiRedaction(country: unknown, aiConfig: unknown = null): AiRedactionPatterns | null {
  const c = asCountry(country);
  if (!c) return null;
  const raw = isRecord(aiConfig) ? aiConfig.redaction : undefined;
  return mergeAiRedaction(c, raw);
}

export { asCountry as aiCountryCode };
