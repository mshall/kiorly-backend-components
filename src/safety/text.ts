import { foldLatin, unifyHyphens } from '../common/latin-fold';

/**
 * Normalise Arabic, English, French and Spanish free text for keyword matching.
 * Arabic: strip diacritics, unify alef, yaa, taa-marbuta, the hamza carriers, Persian ya and kaf, Arabic-Indic and Persian digits.
 * Latin: strip accents, the Spanish n with tilde, ligatures (oe, ae, ss) and every kind of apostrophe ("j'etouffe", "j\u2019\u00e9touffe" and "jetouffe" are one key), unify hyphens.
 * The same function normalises the keyword lists and the typed text, so every fold only ever WIDENS what matches (ADR-025: emergency detection can widen, never narrow).
 */
export function normalizeText(s: string): string {
  const arabicFolded = s
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[ً-ٰٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/[ىی]/g, 'ي')
    .replace(/ک/g, 'ك')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/\s+/g, ' ')
    .trim();
  return unifyHyphens(foldLatin(arabicFolded)).replace(/\s+/g, ' ').trim();
}
