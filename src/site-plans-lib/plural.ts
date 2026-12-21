/**
 * Plural forms of the public plan limits (ICU / CLDR through Intl.PluralRules). Arabic has six categories: zero (0), one (1), two (2), few (3 to 10), many (11 to 99)
 * and other (100 and over). `other` is required and is the fallback. Counts are written in Western digits, as in the approved wording table.
 */
export type PluralCategory = 'zero' | 'one' | 'two' | 'few' | 'many' | 'other';
export type PluralForms = Partial<Record<PluralCategory, string>> & { other: string };

const RULES = { ar: new Intl.PluralRules('ar'), en: new Intl.PluralRules('en') } as const;

export function plural(n: number, forms: PluralForms, lang: 'ar' | 'en'): string {
  const form = forms[RULES[lang].select(n) as PluralCategory] ?? forms.other;
  return form.replace('{n}', String(n));
}

/** The founder's wording table (12 Dec 2026): "حتى 1 من الأطباء" is now "طبيب واحد", "حتى 2 من المساعدين" is "مساعدان", "حتى 2 فروع" is "حتى فرعين". */
export const CLINICIANS: { ar: PluralForms; en: PluralForms } = {
  ar: { zero: 'بدون أطباء', one: 'طبيب واحد', two: 'طبيبان', few: 'حتى {n} أطباء', many: 'حتى {n} طبيبًا', other: 'حتى {n} طبيب' },
  en: { one: '1 clinician', other: 'Up to {n} clinicians' },
};
export const BRANCHES: { ar: PluralForms; en: PluralForms } = {
  ar: { zero: 'بدون فروع', one: 'فرع واحد', two: 'حتى فرعين', few: 'حتى {n} فروع', many: 'حتى {n} فرعًا', other: 'حتى {n} فرع' },
  en: { one: '1 branch', other: 'Up to {n} branches' },
};
export const ASSISTANTS: { ar: PluralForms; en: PluralForms } = {
  ar: { zero: 'بدون مساعدين', one: 'مساعد واحد', two: 'مساعدان', few: 'حتى {n} مساعدين', many: 'حتى {n} مساعدًا', other: 'حتى {n} مساعد' },
  en: { one: '1 assistant seat', other: 'Up to {n} assistant seats' },
};
