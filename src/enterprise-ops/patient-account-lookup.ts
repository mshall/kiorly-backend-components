import { createHash } from 'node:crypto';
import { notFound } from '../common/errors';
import type { PrismaService } from '../prisma/prisma.service';
import type { ZoneReads } from '../prisma/zone-reads';
import {
  assertPatientLookupRef,
  buildMaskedPatientAccountCard,
  type MaskedPatientAccountCard,
} from '../ops/ops-public';

function accountRefOf(sub: string): string {
  const h = createHash('sha256').update(`cc-patient-acct:${sub}`).digest('base64url').slice(0, 20);
  return `acct_${h}`;
}

async function resolveSub(prisma: PrismaService, zoneReads: ZoneReads, ref: string): Promise<{ sub: string; via: string } | null> {
  if (ref.startsWith('kx_bk_')) {
    const b = await zoneReads.of('BookingIntent').findUnique({ where: { id: ref }, select: { sub: true } });
    return b ? { sub: b.sub, via: `booking:${ref}` } : null;
  }
  if (ref.startsWith('kx_ph_')) {
    const o = await zoneReads.of('PharmacyOrder').findUnique({ where: { id: ref }, select: { sub: true } });
    return o ? { sub: o.sub, via: `pharmacy_order:${ref}` } : null;
  }
  if (ref.startsWith('pay_')) {
    const p = await prisma.paymentIntent.findUnique({ where: { id: ref }, select: { sub: true, bookingId: true } });
    if (p?.sub) return { sub: p.sub, via: `payment:${ref}` };
    if (p?.bookingId) {
      const b = await zoneReads.of('BookingIntent').findUnique({ where: { id: p.bookingId }, select: { sub: true } });
      if (b) return { sub: b.sub, via: `payment:${ref}` };
    }
    return null;
  }
  const byId = await prisma.patientProfile.findUnique({ where: { id: ref }, select: { sub: true } });
  if (byId) return { sub: byId.sub, via: `accountId:${ref}` };
  return null;
}

export async function maskedPatientAccountLookup(prisma: PrismaService, zoneReads: ZoneReads, refQ: string): Promise<MaskedPatientAccountCard> {
  const ref = assertPatientLookupRef(refQ);
  const resolved = await resolveSub(prisma, zoneReads, ref);
  if (!resolved) throw notFound('ACCOUNT_NOT_FOUND', 'No patient account linked to this reference');
  const { sub, via } = resolved;
  const profile = await prisma.patientProfile.findUnique({ where: { sub } });
  if (!profile) throw notFound('ACCOUNT_NOT_FOUND', 'No patient profile for this reference');

  const [sanctions, sessions, bookings, orders] = await Promise.all([
    prisma.accountSanction.findMany({ where: { sub }, select: { id: true, kind: true, status: true, endsAt: true }, orderBy: { createdAt: 'desc' }, take: 20 }),
    prisma.authSession.findMany({ where: { sub }, select: { revokedAt: true }, take: 50 }),
    zoneReads.of('BookingIntent').findMany({ where: { sub }, select: { id: true, status: true, startsAt: true }, orderBy: { startsAt: 'desc' }, take: 20 }),
    zoneReads.of('PharmacyOrder').findMany({ where: { sub }, select: { id: true, status: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take: 20 }),
  ]);
  const linkRefs = [...bookings.map((b) => b.id), ...orders.map((o) => o.id)];
  const supportTickets = linkRefs.length
    ? await prisma.controlCenterSupportTicket.findMany({
        where: { ref: { in: linkRefs } },
        select: { id: true, status: true, priority: true, ref: true, subject: true },
        orderBy: { updatedAt: 'desc' },
        take: 20,
      })
    : [];

  return buildMaskedPatientAccountCard({
    accountId: profile.id,
    accountRef: accountRefOf(sub),
    market: profile.market,
    nameEn: profile.nameEn,
    nameAr: profile.nameAr,
    phone: profile.phone,
    email: profile.email,
    deletedAt: profile.deletedAt,
    sanctions,
    activeSessionCount: sessions.filter((s) => !s.revokedAt).length,
    revokedSessionCount: sessions.filter((s) => !!s.revokedAt).length,
    bookings: bookings.map((b) => ({ id: b.id, status: b.status, at: b.startsAt })),
    pharmacyOrders: orders.map((o) => ({ id: o.id, status: o.status, at: o.createdAt })),
    supportTickets,
    resolvedVia: via,
  });
}