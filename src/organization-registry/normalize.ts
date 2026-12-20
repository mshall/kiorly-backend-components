/** Pure comparison keys for duplicate detection. They only ever propose candidates; they never link or merge anything. */
const digits = (s: string) => s.replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0));

/** Registration / licence number: case, spacing, punctuation, Arabic digits and leading zeros of each digit group do not make two numbers different. */
export function identifierKey(value: string): string {
  return digits(value.normalize('NFKC')).toUpperCase().replace(/\d+/g, (n) => n.replace(/^0+(?=\d)/, '')).replace(/[^\p{L}\p{N}]/gu, '');
}

export function nameKey(name: string): string {
  return digits(name.normalize('NFKD'))
    .replace(/[̀-ًͯ-ٰٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .toLowerCase().replace(/^\s*(dr\.?|prof\.?|د\.|دكتور)\s+/u, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}
