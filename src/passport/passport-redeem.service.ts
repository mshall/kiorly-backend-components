import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { buildEvent, type HmacKey, type PassportPurpose } from '@kiorly/patient-identity';
import { decryptField } from '../common/crypto';
import { ApiError, badRequest, forbidden } from '../common/errors';
import { OutboxService } from '../outbox/outbox-public';
import { PrismaService } from '../prisma/prisma.service';
import { PASSPORT_KEYS } from './passport-keys';
import { PassportPartnerAuthService, type PassportPartnerAuth } from './passport-partner-auth.service';
import { PassportService } from './passport.service';
import { VERIFY_HTTP, guardianMayShare, kiorlyPatientRef, projectFields, sanitiseFields, verifyPassport, type SubjectSource, PASSPORT_PRODUCTS } from './passport-core';

export const HEALTH_PASSPORT_REDEEMED = 'HealthPassportRedeemed';
const num = (k: string, d: number) => { const n = Number(process.env[k]); return Number.isFinite(n) && process.env[k] !== undefined && process.env[k] !== '' ? n : d; };

export interface RedeemInput { token: string; providerProduct: string; requestedFields?: string[]; purpose?: string; providerName?: string }
export type RedeemResult = { http: 200 | 202; body: Record<string, unknown> };

/**
 * Provider side: redeem a scanned kxhp1 token. Order of checks: signature, expiry, purpose, scope (cryptographic, no DB), then the token row (revoked, session signed out, replayed), then the subject
 * (guardian authority), then the grant. The single-use claim is one conditional UPDATE, so two concurrent scans cannot both win. No medical history is ever returned.
 */
@Injectable()
export class PassportRedeemService implements OnModuleInit {
  constructor(private readonly prisma: PrismaService, private readonly outbox: OutboxService, private readonly auth: PassportPartnerAuthService, private readonly passport: PassportService, @Inject(PASSPORT_KEYS) private readonly keys: HmacKey[]) {}

  /** HealthPassportRedeemed is an INTERNAL audit-style event (ids and codes only); nothing consumes it yet, so the handler only acknowledges it. */
  onModuleInit() { this.outbox.register(HEALTH_PASSPORT_REDEEMED, async () => undefined); }

  private async refuse(a: PassportPartnerAuth, code: string, row: { jti: string; subjectSub: string; dependantId: string | null; purpose: string } | null, show: boolean, providerName?: string) {
    await this.prisma.auditLog.create({ data: { actor: `partner:${a.clientKey}`, action: 'passport.redeem_refused', resource: 'PassportToken', resourceId: row?.jti ?? null, metadata: { code, product: a.product, orgRef: a.orgRef } } });
    if (row && show) await this.passport.event({ subjectSub: row.subjectSub, dependantId: row.dependantId, kind: 'REDEEM_REFUSED', jti: row.jti, providerOrgId: a.orgRef, providerProduct: a.product, providerName, purpose: row.purpose, reasonCode: code });
    const m = VERIFY_HTTP[code] ?? { status: 403, code: `PASSPORT_${code}` };
    return new ApiError(m.status, m.code, 'The passport token cannot be used');
  }

  private async source(row: { subjectSub: string; dependantId: string | null }): Promise<SubjectSource | null> {
    const p = await this.prisma.patientProfile.findUnique({ where: { sub: row.subjectSub } });
    if (row.dependantId) {
      const d = await this.prisma.dependant.findUnique({ where: { id: row.dependantId } });
      if (!d) return null;
      return { nameEn: d.nameEn, nameAr: d.nameAr, dateOfBirth: d.dateOfBirth, gender: d.gender, phone: p?.phone, market: p?.market }; // a dependant has no phone or national id of their own: the guardian's phone is the contact (see the docs)
    }
    if (!p || p.deletedAt) return null;
    let nid: string | null = null; try { nid = p.nationalIdEnc ? decryptField(p.nationalIdEnc) : null; } catch { nid = null; }
    return { nameEn: p.nameEn, nameAr: p.nameAr, dateOfBirth: p.dateOfBirth, gender: p.gender, phone: p.phone, market: p.market, nationalId: nid };
  }

  private activeGrant(row: { subjectSub: string; dependantId: string | null }, a: PassportPartnerAuth, now: Date) {
    return this.prisma.passportShareGrant.findFirst({ where: { subjectSub: row.subjectSub, dependantId: row.dependantId, providerOrgId: a.orgRef, providerProduct: a.product, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }, orderBy: { grantedAt: 'desc' } });
  }

  private async release(a: PassportPartnerAuth, row: { jti: string; subjectSub: string; dependantId: string | null; purpose: string }, grant: { id: string; fields: string[] }, requested: string[] | undefined, providerName?: string) {
    const src = await this.source(row);
    if (!src) throw forbidden('PASSPORT_SUBJECT_UNAVAILABLE', 'The person behind this passport is no longer available');
    const out = projectFields(src, grant.fields, requested);
    const ref = kiorlyPatientRef(row.subjectSub, row.dependantId, a.orgRef, a.product);
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await this.passport.event({ subjectSub: row.subjectSub, dependantId: row.dependantId, kind: 'REDEEMED', grantId: grant.id, jti: row.jti, providerOrgId: a.orgRef, providerProduct: a.product, providerName, purpose: row.purpose, fields: out.released }, tx as never);
      await tx.auditLog.create({ data: { actor: `partner:${a.clientKey}`, action: 'passport.redeemed', resource: 'PassportToken', resourceId: row.jti, metadata: { product: a.product, orgRef: a.orgRef, purpose: row.purpose, fields: out.released } } });
      const ev = buildEvent(HEALTH_PASSPORT_REDEEMED, { eventId: `hp_${row.jti}`, occurredAt: now.toISOString(), tenantId: a.orgRef, correlationId: row.jti }, { subjectRef: ref, jti: row.jti, purpose: row.purpose, providerTenantId: a.orgRef });
      await this.outbox.enqueue(tx as never, { type: HEALTH_PASSPORT_REDEEMED, aggregateType: 'Passport', aggregateId: row.jti, payload: ev as unknown as Record<string, unknown>, dedupeKey: `hp-redeemed:${row.jti}` });
    });
    return { status: 'GRANTED', kiorexPatientRef: ref, subjectKind: row.dependantId ? 'DEPENDANT' : 'SELF', ...(row.dependantId ? { contactIsGuardian: true } : {}), purpose: row.purpose, grantedFields: grant.fields.filter((f) => out.released.includes(f as never)), notGrantedFields: out.notGranted, fields: out.fields };
  }

  async redeem(a: PassportPartnerAuth, i: RedeemInput): Promise<RedeemResult> {
    if (!(PASSPORT_PRODUCTS as readonly string[]).includes(i.providerProduct)) throw badRequest('PASSPORT_PRODUCT_INVALID', 'providerProduct must be CLINIC, PHARMACY, LAB, RADIOLOGY or DENTAL');
    if (i.providerProduct !== a.product) throw forbidden('PARTNER_PRODUCT_MISMATCH', 'providerProduct does not match the authenticated partner');
    const providerName = i.providerName?.trim().slice(0, 80) || undefined;
    const now = new Date();
    const v = verifyPassport(i.token, this.keys, { now, providerOrgId: a.orgRef, expectedPurpose: i.purpose as PassportPurpose | undefined });
    if (!v.ok) {
      let row = null as Awaited<ReturnType<typeof this.prisma.passportTokenIssue.findUnique>>;
      if (v.code === 'WRONG_SCOPE' || v.code === 'WRONG_PURPOSE' || v.code === 'EXPIRED') { // the signature was verified before the claims, so the jti in the body is trustworthy
        try { const jti = (JSON.parse(Buffer.from(i.token.split('.')[1]!, 'base64url').toString('utf8')) as { jti?: string }).jti; if (jti) row = await this.prisma.passportTokenIssue.findUnique({ where: { jti } }); } catch { row = null; }
      }
      throw await this.refuse(a, v.code, row, v.code === 'WRONG_SCOPE', providerName);
    }
    const p = v.payload;
    const row = await this.prisma.passportTokenIssue.findUnique({ where: { jti: p.jti } });
    if (!row || row.id !== p.sub) throw await this.refuse(a, 'MALFORMED', null, false);
    if (row.status === 'REVOKED' || row.revokedAt) throw await this.refuse(a, 'REVOKED', row, true, providerName);
    if (row.redeemedAt) throw await this.refuse(a, 'REPLAYED', row, true, providerName);
    if (row.sessionSid) { const s = await this.prisma.authSession.findUnique({ where: { sid: row.sessionSid }, select: { revokedAt: true } }); if (s?.revokedAt) throw await this.refuse(a, 'REVOKED', row, true, providerName); }
    if (row.dependantId) {
      const dep = await this.prisma.dependant.findUnique({ where: { id: row.dependantId } });
      if (!guardianMayShare(dep, row.subjectSub, now).allowed) throw await this.refuse(a, 'SUBJECT_UNAVAILABLE', row, false);
    }
    await this.auth.take(`redeem:${a.product}:${a.orgRef}`, num('HEALTH_PASSPORT_REDEEM_RATE_PER_MIN', 60));
    const fields = sanitiseFields(i.requestedFields);
    if (!fields.allowed.length) throw badRequest('PASSPORT_FIELDS_EMPTY', 'requestedFields names no field this deployment can release');
    const grant = await this.activeGrant(row, a, now);
    if (row.purpose === 'CHECK_IN' && !grant) throw forbidden('PASSPORT_GRANT_REQUIRED', 'No active share for this provider: ask the patient to share their identity first (IDENTITY_SHARE)'); // checked before the token is consumed

    // single use: ONE conditional UPDATE decides the winner of two concurrent scans
    const claim = await this.prisma.passportTokenIssue.updateMany({ where: { jti: p.jti, redeemedAt: null, revokedAt: null, expiresAt: { gt: now } }, data: { redeemedAt: now, redeemedByOrgId: a.orgRef, status: 'REDEEMED' } });
    if (!claim.count) {
      const again = await this.prisma.passportTokenIssue.findUnique({ where: { jti: p.jti } });
      throw await this.refuse(a, again?.redeemedAt ? 'REPLAYED' : again?.revokedAt ? 'REVOKED' : 'EXPIRED', again ?? row, true, providerName);
    }

    if (grant) return { http: 200, body: await this.release(a, row, grant, i.requestedFields?.length ? i.requestedFields : undefined, providerName) };

    // no grant: the patient decides (IDENTITY_SHARE only). One open request per person and provider; a second scan widens it instead of piling up.
    const open = await this.prisma.passportApproval.findFirst({ where: { subjectSub: row.subjectSub, dependantId: row.dependantId, providerOrgId: a.orgRef, providerProduct: a.product, status: 'PENDING', expiresAt: { gt: now } } });
    const expiresAt = new Date(now.getTime() + num('HEALTH_PASSPORT_APPROVAL_TTL_SECONDS', 600) * 1000);
    const ap = open
      ? await this.prisma.passportApproval.update({ where: { id: open.id }, data: { requestedFields: [...new Set([...open.requestedFields, ...fields.allowed])], expiresAt, jti: row.jti, providerName: providerName ?? open.providerName } })
      : await this.prisma.passportApproval.create({ data: { subjectSub: row.subjectSub, dependantId: row.dependantId, providerOrgId: a.orgRef, providerProduct: a.product, providerName, purpose: row.purpose, requestedFields: fields.allowed, jti: row.jti, expiresAt } });
    await this.passport.event({ subjectSub: row.subjectSub, dependantId: row.dependantId, kind: 'APPROVAL_REQUESTED', approvalId: ap.id, jti: row.jti, providerOrgId: a.orgRef, providerProduct: a.product, providerName, purpose: row.purpose, fields: ap.requestedFields });
    return { http: 202, body: { status: 'PENDING_PATIENT_APPROVAL', approvalId: ap.id, expiresAt: ap.expiresAt, pollAfterSeconds: 3, withheldFields: fields.withheld } };
  }

  /** The provider polls its own request. The data is handed over once, after the patient approved and only while the grant is still live. */
  async poll(a: PassportPartnerAuth, id: string): Promise<RedeemResult> {
    const ap = await this.prisma.passportApproval.findFirst({ where: { id, providerOrgId: a.orgRef, providerProduct: a.product } }); // another provider's id is just "not found"
    if (!ap) throw new ApiError(404, 'PASSPORT_APPROVAL_NOT_FOUND', 'Approval request not found');
    const now = new Date();
    if (ap.status === 'DENIED') return { http: 200, body: { status: 'DENIED' } };
    if (ap.status === 'PENDING') return ap.expiresAt <= now ? { http: 200, body: { status: 'EXPIRED' } } : { http: 202, body: { status: 'PENDING_PATIENT_APPROVAL', approvalId: ap.id, expiresAt: ap.expiresAt, pollAfterSeconds: 3 } };
    const grant = ap.grantId ? await this.prisma.passportShareGrant.findUnique({ where: { id: ap.grantId } }) : null;
    if (!grant || grant.revokedAt || (grant.expiresAt && grant.expiresAt <= now)) return { http: 200, body: { status: 'REVOKED' } };
    if (ap.deliveredAt) return { http: 200, body: { status: 'ALREADY_DELIVERED', hint: 'Scan the QR again: the share is active, so the next scan returns the data directly' } };
    const claim = await this.prisma.passportApproval.updateMany({ where: { id, deliveredAt: null, status: 'APPROVED' }, data: { deliveredAt: now } });
    if (!claim.count) return { http: 200, body: { status: 'ALREADY_DELIVERED' } };
    const row = { jti: ap.jti, subjectSub: ap.subjectSub, dependantId: ap.dependantId, purpose: ap.purpose };
    return { http: 200, body: await this.release(a, row, grant, ap.requestedFields, ap.providerName ?? undefined) };
  }
}
