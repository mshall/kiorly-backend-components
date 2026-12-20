// Vendored Latin (WinAnsi) helpers from clinics-management apps/api/src/billing-platform/pdf-latin.ts (W1-ENG-1); keep in sync by copy.
/**
 * KIORLY_I18N_FR_ES W1-ENG-1: Latin (WinAnsi / Windows-1252) text support for the server PDF builders.
 *
 * The PDF builders draw Latin text with the built-in Helvetica font and `/WinAnsiEncoding`. That encoding
 * covers every glyph French and Spanish need (é è ê à ç œ ù ñ ¿ ¡ « » ’ ...), but only if each Unicode code
 * point is mapped to the right byte. Code points that have no byte are drawn as "?" (a visible missing glyph).
 * Nothing is embedded or bundled here, so there is no font licence to track for the Latin path.
 */

/** Unicode code points in the 0x80-0x9F block of Windows-1252, mapped to their byte. */
export const WIN_ANSI_EXTRA: Readonly<Record<number, number>> = {
  0x20ac: 0x80, 0x201a: 0x82, 0x0192: 0x83, 0x201e: 0x84, 0x2026: 0x85, 0x2020: 0x86, 0x2021: 0x87, 0x02c6: 0x88,
  0x2030: 0x89, 0x0160: 0x8a, 0x2039: 0x8b, 0x0152: 0x8c, 0x017d: 0x8e, 0x2018: 0x91, 0x2019: 0x92, 0x201c: 0x93,
  0x201d: 0x94, 0x2022: 0x95, 0x2013: 0x96, 0x2014: 0x97, 0x02dc: 0x98, 0x2122: 0x99, 0x0161: 0x9a, 0x203a: 0x9b,
  0x0153: 0x9c, 0x017e: 0x9e, 0x0178: 0x9f,
};

/** Space-like code points (French thousands separator is U+202F) that are drawn as a plain space. */
const SPACE_LIKE = new Set([0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x202f, 0x205f, 0x3000]);

/** Invisible format controls (bidi marks and isolates, joiners, zero-width space, BOM): never drawn. */
export function isInvisibleFormatControl(cp: number): boolean {
  return (
    (cp >= 0x200b && cp <= 0x200f) ||
    (cp >= 0x202a && cp <= 0x202e) ||
    (cp >= 0x2060 && cp <= 0x2064) ||
    (cp >= 0x2066 && cp <= 0x2069) ||
    cp === 0xfeff ||
    cp === 0x061c
  );
}

/** Byte used for a code point in WinAnsi, or `null` when no glyph exists (would be drawn as "?"). */
export function winAnsiByteOrNull(cp: number): number | null {
  if ((cp >= 32 && cp <= 126) || (cp >= 0xa0 && cp <= 0xff)) return cp;
  if (SPACE_LIKE.has(cp)) return 0x20;
  if (cp === 0x2011) return 0x2d; // non-breaking hyphen
  if (cp === 0x2212) return 0x2d; // minus sign
  return WIN_ANSI_EXTRA[cp] ?? null;
}

/** Code points of `text` that cannot be drawn with the Latin font (ignores invisible controls). */
export function unsupportedLatinCodePoints(text: string): number[] {
  const out: number[] = [];
  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (isInvisibleFormatControl(cp)) continue;
    if (cp === 9 || cp === 10 || cp === 13) continue;
    if (winAnsiByteOrNull(cp) == null) out.push(cp);
  }
  return out;
}

export function isWinAnsiEncodable(text: string): boolean {
  return unsupportedLatinCodePoints(text).length === 0;
}

/** Helvetica advance widths (1/1000 em) for ASCII 32..126. */
const HELVETICA_ASCII = [
  278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556,
  556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833,
  722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556,
  556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334,
  260, 334, 584,
];

/** Helvetica widths for the non-ASCII glyphs that are not accented forms of an ASCII letter. */
const HELVETICA_SPECIAL: Readonly<Record<number, number>> = {
  0xa0: 278, 0xa1: 333, 0xa2: 556, 0xa3: 556, 0xa4: 556, 0xa5: 556, 0xa6: 260, 0xa7: 556, 0xa8: 333, 0xa9: 737,
  0xaa: 370, 0xab: 556, 0xac: 584, 0xad: 333, 0xae: 737, 0xaf: 333, 0xb0: 400, 0xb1: 584, 0xb2: 333, 0xb3: 333,
  0xb4: 333, 0xb5: 556, 0xb6: 537, 0xb7: 278, 0xb8: 333, 0xb9: 333, 0xba: 365, 0xbb: 556, 0xbc: 834, 0xbd: 834,
  0xbe: 834, 0xbf: 611, 0xc6: 1000, 0xd0: 722, 0xd7: 584, 0xd8: 778, 0xde: 667, 0xdf: 611, 0xe6: 889, 0xf0: 556,
  0xf7: 584, 0xf8: 611, 0xfe: 556, 0x0152: 1000, 0x0153: 944, 0x0160: 667, 0x0161: 500, 0x0178: 667, 0x017d: 611,
  0x017e: 500, 0x0192: 556, 0x2013: 556, 0x2014: 1000, 0x2018: 222, 0x2019: 222, 0x201a: 222, 0x201c: 333,
  0x201d: 333, 0x201e: 333, 0x2020: 556, 0x2021: 556, 0x2022: 350, 0x2026: 1000, 0x2030: 1000, 0x2039: 333,
  0x203a: 333, 0x20ac: 556, 0x2122: 1000, 0x02c6: 333, 0x02dc: 333,
};

/** Advance width (1/1000 em) of one code point in regular Helvetica. Accented letters take the base letter width. */
export function helveticaAdvance(cp: number): number {
  if (cp >= 32 && cp <= 126) return HELVETICA_ASCII[cp - 32]!;
  if (SPACE_LIKE.has(cp)) return 278;
  if (cp === 0x2011 || cp === 0x2212) return cp === 0x2212 ? 584 : 333;
  const special = HELVETICA_SPECIAL[cp];
  if (special != null) return special;
  if (cp === 0xe7) return 500; // ç
  if (cp === 0xc7) return 722; // Ç
  const base = String.fromCodePoint(cp).normalize("NFD").codePointAt(0)!;
  if (base >= 32 && base <= 126 && base !== cp) return HELVETICA_ASCII[base - 32]!;
  return 556;
}

/** PDF literal string `( ... )` for the code points, encoded as WinAnsi bytes (unknown code points become "?"). */
export function winAnsiPdfLiteral(cps: number[]): string {
  let s = "(";
  for (const cp of cps) {
    if (isInvisibleFormatControl(cp)) continue;
    const b = winAnsiByteOrNull(cp) ?? 0x3f;
    if (b === 0x28 || b === 0x29 || b === 0x5c) s += `\\${String.fromCharCode(b)}`;
    else if (b < 32 || b > 126) s += `\\${b.toString(8).padStart(3, "0")}`;
    else s += String.fromCharCode(b);
  }
  return `${s})`;
}

/** True when `text` has non-ASCII characters and every one of them can be drawn in WinAnsi. */
export function needsWinAnsiPath(texts: string[]): boolean {
  let nonAscii = false;
  for (const t of texts) {
    for (const ch of t) {
      const cp = ch.codePointAt(0)!;
      if (cp > 126) {
        nonAscii = true;
        if (winAnsiByteOrNull(cp) == null && !isInvisibleFormatControl(cp)) return false;
      }
    }
  }
  return nonAscii;
}

/** Wrap LTR content (an identifier, phone number, invoice id) so it keeps its order inside Arabic text. */
export function isolateLtr(text: string): string {
  return `⁦${text}⁩`;
}

/** Wrap RTL content (an Arabic name) so it keeps its order inside French or Spanish text. */
export function isolateRtl(text: string): string {
  return `⁧${text}⁩`;
}
