/**
 * Latin-script text rules for the four-language programme (KIORLY_I18N_FR_ES, W2-MP-ROUTES / W2-MP-SAFETY). Pure, no framework imports.
 *
 * TWO DIFFERENT THINGS, kept apart on purpose:
 *
 *  - `foldLatin` is a SEARCH and MATCHING fold: accents, cedilla, tilde (n with tilde), umlaut, ligatures (oe, ae, ss), stroked letters, and every kind of apostrophe are
 *    removed, so "Hôpital", "hopital" and "HOPITAL", "niño" and "nino", "l'hôpital", "l’hôpital" (curly) and "lhopital" are one key. It is lossy by design and must
 *    NEVER be used to decide that two people, two accounts or two records are the same.
 *  - `identityKey` is EXACT identity matching: Unicode composition and case only. "José" and "Jose" stay different. A record keeps ONE identifier whatever language the
 *    user reads (no per-language ids, no duplicate patient records because a name was typed with or without an accent).
 */

const APOSTROPHES = /['‘’‛ʼʻ`´′ʹ＇]/g;
/** Letters that do not decompose into a base letter plus a mark. Lower case only (the input is lower-cased first). */
const SPECIAL: Record<string, string> = { 'œ': 'oe', 'æ': 'ae', 'ß': 'ss', 'ø': 'o', 'ł': 'l', 'đ': 'd', 'ð': 'd', 'þ': 'th', 'ı': 'i', 'ŋ': 'n' };
const SPECIAL_RE = /[œæßøłđðþıŋ]/g;
const HYPHENS = /[‐‑‒–—−­-]/g;

/** Accent, ñ, ligature and apostrophe fold (see above). Arabic letters pass through unchanged apart from the case/NFC step: fold Arabic with the Arabic rules first. */
export function foldLatin(input: string | null | undefined): string {
  if (!input) return '';
  return input
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(SPECIAL_RE, (c) => SPECIAL[c] ?? c)
    .replace(APOSTROPHES, '')
    .normalize('NFC');
}

/** Hyphens and dashes of every kind become one space ("saint-joseph", "saint–joseph" and "saint joseph" are one search phrase). */
export const unifyHyphens = (s: string): string => s.replace(HYPHENS, ' ');

/** Exact identity key: NFC, lower case, single spaces. Keeps every accent and every letter: never folds. */
export function identityKey(input: string | null | undefined): string {
  if (!input) return '';
  return input.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
}
