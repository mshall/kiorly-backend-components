import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { AuthUser } from '../common/auth';
import { badRequest, forbidden, notFound } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';
import {
  assertPatientLookupRef,
  buildMaskedPatientAccountCard,
  canAccessPatientAccountAdmin,
  type MaskedPatientAccountCard,
} from './control-center-patient-admin';

/** Opaque stable account ref — keyed hash prefix, never the Passport sub. */
function accountRefOf(sub: string): string {
  const h = createHash('sha256').update(`cc-patient-acct:${sub}`).digest('base64url').slice(0, 20);
  return `acct_${h}`;
}

@Injectable()
export class ControlCenterPatientAdminService {
  constructor(private readonly prisma: PrismaService, private readonly zoneReads: ZoneReads) {}

  private audit(u: AuthUser, action: string, resourceId: string | null, metadata: Record<string, unknown>) {
    return this.prisma.auditLog.create({
      data: { actor: u.sub, action, resource: 'control-center-patient-account', resourceId: resourceId ?? undefined, metadata: metadata as object },
    });
  }

  private assertAuthorized(u: AuthUser) {
    if (!canAccessPatientAccountAdmin(u.roles)) {
      throw forbidden('FORBIDDEN', 'Patient account administration requires support or ops authorization');
    }
  }

  /**
   * Governed masked patient-account lookup.
   * Accepts marketplace refs (booking / pharmacy order / payment) or PatientProfile.id — never phone, email, name or national id.
   */
  async lookup(u: AuthUser, refQ: string): Promise<MaskedPatientAccountCard> {
    this.assertAuthorized(u);
    let ref: string;
    try {
      ref = assertPatientLookupRef(refQ);
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'REF_FORBIDDEN') {
        throw badRequest('REF_FORBIDDEN', 'Do not look up by phone, email, name or national id — use a booking, order, payment or account id');
      }
      throw badRequest('REF_INVALID', 'Use a booking (kx_bk_), pharmacy order (kx_ph_), payment (pay_) or opaque account id');
    }

    const resolved = await this.resolveSub(ref);
    if (!resolved) {
      await this.audit(u, 'internal.patient_account_lookup', ref, { found: false });
      throw notFound('ACCOUNT_NOT_FOUND', 'No patient account linked to this reference');
    }

    const card = await this.cardForSub(resolved.sub, resolved.via);
    await this.audit(u, 'internal.patient_account_lookup', card.accountId, {
      found: true,
      via: resolved.via,
      status: card.status,
      masked: true,
    });
    return card;
  }

  private async resolveSub(ref: string): Promise<{ sub: string; via: string } | null> {
    if (ref.startsWith('kx_bk_')) {
      const b = await this.zoneReads.of('BookingIntent').findUnique({ where: { id: ref }, select: { sub: true } });
      return b ? { sub: b.sub, via: `booking:${ref}` } : null;
    }
    if (ref.startsWith('kx_ph_')) {
      const o = await this.zoneReads.of('PharmacyOrder').findUnique({ where: { id: ref }, select: { sub: true } });
      return o ? { sub: o.sub, via: `pharmacy_order:${ref}` } : null;
    }
    if (ref.startsWith('pay_')) {
      const p = await this.prisma.paymentIntent.findUnique({ where: { id: ref }, select: { sub: true, bookingId: true } });
      if (p?.sub) return { sub: p.sub, via: `payment:${ref}` };
      if (p?.bookingId) {
        const b = await this.zoneReads.of('BookingIntent').findUnique({ where: { id: p.bookingId }, select: { sub: true } });
        if (b) return { sub: b.sub, via: `payment:${ref}` };
      }
      return null;
    }
    // Opaque PatientProfile.id (cuid) — not a patient identifier in the PHI sense
    const byId = await this.prisma.patientProfile.findUnique({ where: { id: ref }, select: { sub: true } });
    if (byId) return { sub: byId.sub, via: `accountId:${ref}` };
    return null;
  }

  private async cardForSub(sub: string, via: string): Promise<MaskedPatientAccountCard> {
    const profile = await this.prisma.patientProfile.findUnique({ where: { sub } });
    if (!profile) throw notFound('ACCOUNT_NOT_FOUND', 'No patient profile for this reference');

    const [sanctions, sessions, bookings, orders] = await Promise.all([
      this.prisma.accountSanction.findMany({
        where: { sub },
        select: { id: true, kind: true, status: true, endsAt: true },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
      this.prisma.authSession.findMany({
        where: { sub },
        select: { revokedAt: true },
        take: 50,
      }),
      this.zoneReads.of('BookingIntent').findMany({
        where: { sub },
        select: { id: true, status: true, startsAt: true },
        orderBy: { startsAt: 'desc' },
        take: 20,
      }),
      this.zoneReads.of('PharmacyOrder').findMany({
        where: { sub },
        select: { id: true, status: true, createdAt: true },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
    ]);

    const bookingIds = bookings.map((b) => b.id);
    const orderIds = orders.map((o) => o.id);
    const linkRefs = [...bookingIds, ...orderIds].filter(Boolean);
    const supportTickets = linkRefs.length
      ? await this.prisma.controlCenterSupportTicket.findMany({
          where: { ref: { in: linkRefs } },
          select: { id: true, status: true, priority: true, ref: true, subject: true },
          orderBy: { updatedAt: 'desc' },
          take: 20,
        })
      : [];

    const activeSessionCount = sessions.filter((s) => !s.revokedAt).length;
    const revokedSessionCount = sessions.filter((s) => !!s.revokedAt).length;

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
      activeSessionCount,
      revokedSessionCount,
      bookings: bookings.map((b) => ({ id: b.id, status: b.status, at: b.startsAt })),
      pharmacyOrders: orders.map((o) => ({ id: o.id, status: o.status, at: o.createdAt })),
      supportTickets,
      resolvedVia: via,
    });
  }
}
