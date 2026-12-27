import { contactVerificationOf, maskDisplayName, type ContactVerification } from '../common/contact-masks';

/**
 * AH-C2 P12-11b-bc N5 `maskedAccountCard` (W949 REV2 section 1.3). The owner returns ONLY the profile-derived inputs of the unchanged `buildMaskedPatientAccountCard`, masked with the SHARED helpers
 * (`maskDisplayName`, `contactVerificationOf`: no re-implemented masking): the caller keeps its own sanctions, sessions, bookings, orders and tickets reads, derives `status` and `accountRef` itself, and passes
 * this bundle to the builder through its pre-masked inputs (`displayNameMasked`, `contact`, `deleted`), so a name, phone or email is never masked twice and never crosses raw.
 * PRIVACY NOTE (class B review): `maskDisplayName` keeps the FIRST name token whole and masks only later tokens to an initial plus dots; "masked" does not mean initials only. `contact` carries the
 * existing masked phone (first 4 and last 3 characters) and masked email (first letter and domain). Both are what the admin cards show today; nothing new crosses.
 * `accountId` is the profile's own opaque id (the input of N4). An unknown or malformed subject answers null.
 */
export interface MaskedAccountCardBundle { accountId: string; market: string | null; displayNameMasked: string | null; contact: ContactVerification; deleted: boolean }
export interface CardProfileRow { id: string; market?: string | null; nameEn?: string | null; nameAr?: string | null; phone?: string | null; email?: string | null; deletedAt?: Date | null }

export function maskedAccountCardOf(row: CardProfileRow | null | undefined): MaskedAccountCardBundle | null {
  if (!row) return null;
  return { accountId: row.id, market: row.market ?? null, displayNameMasked: maskDisplayName(row.nameEn || row.nameAr), contact: contactVerificationOf({ phone: row.phone, email: row.email }), deleted: !!row.deletedAt };
}

/** The op: one narrow read (only the columns the masks need), then `maskedAccountCardOf`. A subject is a non-blank string of at most 200 characters, exactly as sent; anything else is null without a read. */
export async function maskedAccountCard(db: { findUnique(args: { where: { sub: string }; select: Record<string, boolean> }): Promise<CardProfileRow | null> }, input: { sub?: unknown } | undefined): Promise<MaskedAccountCardBundle | null> {
  const sub = input?.sub;
  if (typeof sub !== 'string' || !sub.trim() || sub.length > 200) return null;
  return maskedAccountCardOf(await db.findUnique({ where: { sub }, select: { id: true, market: true, nameEn: true, nameAr: true, phone: true, email: true, deletedAt: true } }));
}
