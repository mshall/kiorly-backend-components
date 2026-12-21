import { LOCALE_IDS } from '@kiorly/contracts/i18n';

/** Language primitives of the public site and the provider site SEO (shared kernel: no module code). */
export const LOCALES = LOCALE_IDS;
export type Locale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: Locale = 'ar';
export const isLocale = (v: string): v is Locale => (LOCALES as readonly string[]).includes(v);
/** The languages that existed before the fr/es widening: they stay served and indexable in every deployment, whatever the configuration says. */
export const BASE_LOCALES = ['ar', 'en'] as const satisfies readonly Locale[];

/**
 * A comma list of languages from the environment, allowlisted against the contract registry (unknown, empty or hostile values are ignored, never fatal).
 * ar and en are always included: no setting can switch the languages that were live before the fr/es widening off.
 */
export function parseLocaleList(raw: string | undefined, within: readonly Locale[] = LOCALES): readonly Locale[] {
  const want = new Set<string>(BASE_LOCALES);
  for (const t of (raw ?? '').split(',')) { const v = t.trim().toLowerCase(); if ((within as readonly string[]).includes(v)) want.add(v); }
  return LOCALES.filter((l) => want.has(l));
}

export interface Alternate { hreflang: string; href: string }
