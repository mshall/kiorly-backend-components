// Contact normalisation (Egyptian mobile or e-mail): shared kernel, used by launch interest and support intake.
const digits = (s: string) => s.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)));

/** Egyptian mobile (01x, +20 1x, 0020 1x; Arabic digits ok) normalised to +20..., or a plain e-mail address lower-cased. */
export function normalizeContact(raw: string): { kind: 'PHONE' | 'EMAIL'; value: string } | null {
  const s = digits(raw).trim();
  if (/^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(s) && s.length <= 254) return { kind: 'EMAIL', value: s.toLowerCase() };
  const p = s.replace(/[\s()-]/g, '').replace(/^\+/, '').replace(/^00/, '');
  const m = /^(?:20)?(1[0125]\d{8})$/.exec(p) ?? /^0(1[0125]\d{8})$/.exec(p);
  return m ? { kind: 'PHONE', value: `+20${m[1]}` } : null;
}
