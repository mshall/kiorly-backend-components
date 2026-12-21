import { IsIn } from 'class-validator';
import { LOCALE_IDS, toLegacyLocale, toLocaleId, type LegacyLocale, type LocaleId } from '@kiorly/contracts/i18n';

/**
 * The language allowlist of the API (KIORLY_I18N_FR_ES, W2-MP-ROUTES / W2-MP-SAFETY): ar, en, fr and es from the shared contract, never a hand-written union.
 *
 * Wire rules (contract section 5, tolerant reader):
 *  - A request may carry any of the four. Old clients keep sending ar and en and nothing changes for them.
 *  - Unsupported, empty, hostile or corrupt values are NEVER stored and never throw out of these helpers: a validator answers the stable code `INVALID_LOCALE`, a tolerant
 *    reader (a stored value, a header, a cookie) falls back to the caller's default.
 *  - A region never selects another language (`fr-CA`, `es-419`, `ar-EG` normalise to fr, es, ar).
 *  - Anything that can only render ar or en TODAY (outbound messages whose fr and es templates are not human-reviewed, a partner that pins an older contract) must pass the
 *    value through `legacyLocale`: fr and es become en (the contract's approved fallback), never ar by accident.
 */
export const API_LOCALES: readonly LocaleId[] = LOCALE_IDS;
export type ApiLocale = LocaleId;
export type { LegacyLocale };

export const isApiLocale = (v: unknown): v is ApiLocale => typeof v === 'string' && (LOCALE_IDS as readonly string[]).includes(v);

/** class-validator: exactly one of the four ids (case sensitive, no region tags: a client sends the id the API advertises). */
export const IsApiLocale = () => IsIn([...LOCALE_IDS]);

/** Tolerant reader for a stored or header value: the language id when the tag's primary language is allowlisted (fr-CA gives fr), else `fallback`. */
export function coerceLocale(v: unknown, fallback: ApiLocale = 'ar'): ApiLocale {
  if (typeof v !== 'string' || v.length > 35) return fallback;
  const id = toLocaleId(v);
  return id && isApiLocale(id) ? id : fallback;
}

/** What an ar/en-only consumer can render: ar stays ar, en stays en, fr and es become en, anything unknown becomes `fallback` (Arabic, the platform default). */
export function legacyLocale(v: unknown, fallback: LegacyLocale = 'ar'): LegacyLocale {
  const id = typeof v === 'string' && v.length <= 35 ? toLocaleId(v) : null;
  return id && isApiLocale(id) ? toLegacyLocale(id) : fallback;
}

/**
 * Stable semantic error code with typed interpolation values (never a pre-formatted sentence): `{ code, message, params }`. The English `message` stays the source text for logs and old
 * clients; a client localises from `code` + `params` with its own catalogue, and `localizedMessage` does the same for the server-rendered cases below.
 */
export type ErrorParams = Readonly<Record<string, string | number | boolean | readonly (string | number)[]>>;
const ERROR_MESSAGES: Readonly<Record<string, Readonly<Partial<Record<ApiLocale, (p: ErrorParams) => string>>>>> = {
  INVALID_LOCALE: {
    ar: (p) => `اللغة غير مدعومة. القيم المسموحة: ${(p.allowed as string[]).join('، ')}`,
    en: (p) => `Unsupported language. Allowed values: ${(p.allowed as string[]).join(', ')}`,
    fr: (p) => `Langue non prise en charge. Valeurs autorisées : ${(p.allowed as string[]).join(', ')}`,
    es: (p) => `Idioma no admitido. Valores permitidos: ${(p.allowed as string[]).join(', ')}`,
  },
};
/** Localised display of a known semantic error at the boundary; an unknown code or a language without text falls back to English, then to null (the caller keeps its own message). */
export function localizedMessage(code: string, params: ErrorParams, locale: unknown): string | null {
  const table = ERROR_MESSAGES[code];
  if (!table) return null;
  const f = table[coerceLocale(locale, 'en')] ?? table.en;
  return f ? f(params) : null;
}
export const invalidLocaleParams = (): ErrorParams => ({ field: 'locale', allowed: [...LOCALE_IDS] });
