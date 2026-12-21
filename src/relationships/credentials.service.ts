import { Injectable, Inject, Optional } from '@nestjs/common';
import { Prisma } from '@kiorly/prisma-client';
import { OWNER_ACCESS_FLOW, runOwnerAccessTx, type OwnerAccessFlow } from '../service-ports/service-ports-public';
import type { AuthUser } from '../common/auth';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { blockingReasons, canChangeCredential, isValidCredential, type CredentialStatus } from './credential-rules';
import { IdentitySupport, isOps, type Db, type Ref } from './identity-support.service';
import { PROVIDER_OWNED_ACCESS, type ProviderOwnedAccess, MARKETPLACE_OWNED_ACCESS, type MarketplaceOwnedAccess } from '../common/ports/owner-reads.port';

export interface CredentialSubmission {
  subject: Ref;
  type: string;
  issuer: string;
  number: string;
  market?: string;
  scope?: string[];
  effectiveFrom: string;
  expiresAt?: string;
  evidenceRef: string;
}

@Injectable()
export class CredentialsService {
  constructor(private readonly prisma: PrismaService, @Inject(PROVIDER_OWNED_ACCESS) private readonly providerAccess: ProviderOwnedAccess, @Inject(MARKETPLACE_OWNED_ACCESS) private readonly marketplaceAccess: MarketplaceOwnedAccess, private readonly support: IdentitySupport, @Optional() @Inject(OWNER_ACCESS_FLOW) private readonly ownerFlow?: OwnerAccessFlow) {}

  /** What else a professional has booked, supplied from outside so this module does not depend on the calendar (which depends on it). */
  private bookings: (practitionerId: string, from: Date, to: Date) => Promise<Array<{ id: string; source: string }>> = async () => [];
  useBookings(source: CredentialsService['bookings']): void { this.bookings = source; }

  async submit(u: AuthUser, input: CredentialSubmission) {
    if (!isOps(u) && !(await this.support.controls(this.prisma, u.sub, input.subject))) throw forbidden('CREDENTIAL_NOT_YOURS', 'You can only submit credentials for yourself or an organisation you manage');
    const effectiveFrom = new Date(input.effectiveFrom);
    const expiresAt = input.expiresAt ? new Date(input.expiresAt) : null;
    if (expiresAt && expiresAt <= effectiveFrom) throw badRequest('CREDENTIAL_DATES_INVALID', 'The expiry must be after the effective date');
    const market = input.market ?? 'EG';
    const same = await this.prisma.identityCredential.findMany({ where: { type: input.type, issuer: input.issuer, number: input.number, market } });
    if (same.some((c) => c.status === 'REVOKED')) throw conflict('CREDENTIAL_NUMBER_REVOKED', 'This credential number was revoked and cannot be submitted again');
    if (same.some((c) => c.subjectKind !== input.subject.kind || c.subjectId !== input.subject.id)) throw conflict('CREDENTIAL_NUMBER_IN_USE', 'This credential number needs a manual review');
    if (same.some((c) => c.status === 'SUBMITTED')) throw conflict('CREDENTIAL_ALREADY_PENDING', 'This credential is already waiting for verification');
    return this.prisma.$transaction(async (tx) => {
      const row = await tx.identityCredential.create({
        data: { subjectKind: input.subject.kind, subjectId: input.subject.id, type: input.type, issuer: input.issuer, number: input.number, market, scope: input.scope ?? [], effectiveFrom, expiresAt, evidenceRef: input.evidenceRef, submittedBy: u.sub },
      });
      await this.support.record(tx, u, { subjectType: 'CREDENTIAL', subjectId: row.id, version: 1, from: null, to: 'SUBMITTED', refs: { type: row.type, subjectKind: row.subjectKind, subjectId: row.subjectId } });
      return row;
    });
  }

  /** Subject (or its manager) and operations only; documents and numbers are never public. */
  async list(u: AuthUser, subject: Ref) {
    if (!isOps(u) && !(await this.support.controls(this.prisma, u.sub, subject))) throw notFound('IDENTITY_ENTITY_NOT_FOUND', 'Nothing to show for this reference');
    const rows = await this.prisma.identityCredential.findMany({ where: { subjectKind: subject.kind, subjectId: subject.id }, orderBy: { createdAt: 'desc' } });
    const at = new Date();
    return rows.map((r) => ({ ...r, valid: isValidCredential(r, at), effectiveStatus: r.status === 'VERIFIED' && r.expiresAt && r.expiresAt <= at ? 'EXPIRED' : r.status }));
  }

  /** Verify, reject, suspend, reinstate or revoke. Operations only (enforced by the controller) and never on their own submission. */
  async setStatus(u: AuthUser, id: string, input: { status: CredentialStatus; version: number; reason: string; verificationMethod?: string; verificationSource?: string }) {
    const row = await this.prisma.identityCredential.findUnique({ where: { id } });
    if (!row) throw notFound('CREDENTIAL_NOT_FOUND', 'Credential not found');
    if (!canChangeCredential(row.status, input.status)) throw conflict('CREDENTIAL_TRANSITION_INVALID', `A ${row.status.toLowerCase()} credential cannot become ${input.status.toLowerCase()}`);
    const verifying = input.status === 'VERIFIED';
    if (verifying) {
      if (row.submittedBy === u.sub || (await this.support.controls(this.prisma, u.sub, { kind: row.subjectKind, id: row.subjectId }))) throw forbidden('MAKER_CHECKER_SAME_PRINCIPAL', 'A different person has to verify this credential');
      if (row.status === 'SUBMITTED' && (!input.verificationMethod || !input.verificationSource)) throw badRequest('CREDENTIAL_VERIFICATION_SOURCE_REQUIRED', 'Say how and against which source it was verified');
      if (row.expiresAt && row.expiresAt <= new Date()) throw conflict('CREDENTIAL_EXPIRED', 'An expired credential cannot be verified');
    }
    return runOwnerAccessTx(this.ownerFlow, this.prisma, async (tx) => {
      const now = new Date();
      const changed = await tx.identityCredential.updateMany({
        where: { id, version: input.version, status: row.status },
        data: {
          status: input.status, version: { increment: 1 }, reason: input.reason, statusChangedAt: now,
          ...(verifying && row.status === 'SUBMITTED' ? { verifiedBy: u.sub, verifiedAt: now, verificationMethod: input.verificationMethod, verificationSource: input.verificationSource } : {}),
        },
      });
      if (!changed.count) throw conflict('CREDENTIAL_CHANGED', 'The credential changed since you read it');
      const losing = input.status === 'REVOKED' || input.status === 'SUSPENDED';
      const casesToReview = losing ? await this.affectedCases(tx, { kind: row.subjectKind, id: row.subjectId }) : [];
      // Reservations already in a professional's calendar are listed too; nothing is cancelled for them.
      const booked = losing && row.subjectKind === 'PRACTITIONER' ? (await this.bookings(row.subjectId, now, new Date(now.getTime() + 365 * 86400_000))).filter((e) => e.source !== 'PERSONAL') : [];
      await tx.identityReviewItem.createMany({ data: booked.map((e) => ({ kind: 'CREDENTIAL_LOST', refType: 'CALENDAR_ENTRY', refId: e.id, subjectKind: row.subjectKind, subjectId: row.subjectId, dedupeKey: `cred:${id}:${input.version + 1}:${e.id}` })), skipDuplicates: true });
      const subject = { kind: row.subjectKind, id: row.subjectId };
      await this.support.notify(tx, subject, `CREDENTIAL_${input.status}`, { type: 'CREDENTIAL', id }, `cred:${id}:${input.version + 1}`);
      await tx.identityReviewItem.createMany({ data: casesToReview.map((caseId) => ({ kind: 'CREDENTIAL_LOST', refType: 'SURGICAL_CASE', refId: caseId, subjectKind: row.subjectKind, subjectId: row.subjectId, dedupeKey: `cred:${id}:${input.version + 1}:${caseId}` })), skipDuplicates: true });
      await this.support.record(tx, u, { subjectType: 'CREDENTIAL', subjectId: id, version: input.version + 1, from: row.status, to: input.status, reason: input.reason, refs: { type: row.type, subjectKind: row.subjectKind, subjectId: row.subjectId, ...(losing ? { casesToReview } : {}) } });
      return { credential: await tx.identityCredential.findUniqueOrThrow({ where: { id } }), casesToReview };
    });
  }

  /** Existing commitments are listed for a person to review (continuity of care); nothing is cancelled. */
  private async affectedCases(db: Db, subject: Ref): Promise<string[]> {
    let where: Prisma.SurgicalCaseWhereInput;
    if (subject.kind === 'FACILITY') where = { facilityRef: subject.id };
    else if (subject.kind === 'PRACTITIONER') {
      const p = await this.providerAccess.registryPractitioner(this.prisma).findUnique({ where: { id: subject.id }, select: { accountSub: true } });
      if (!p?.accountSub) return [];
      where = { clinicianRef: p.accountSub };
    } else if (subject.kind === 'ACCOUNT') where = { clinicianRef: subject.id };
    else where = { orgRef: subject.id };
    return (await this.marketplaceAccess.surgicalCase(db).findMany({ where, select: { id: true } })).map((c) => c.id);
  }

  /** Reasons the subject's credentials block consequential work on that date. Call it inside the writing transaction. */
  async blockingReasonsFor(db: Db, subjects: Ref[], at: Date): Promise<string[]> {
    const out: string[] = [];
    for (const s of subjects) out.push(...blockingReasons(await db.identityCredential.findMany({ where: { subjectKind: s.kind, subjectId: s.id } }), at));
    return out;
  }

  /** The practitioner behind an account (when linked) plus the facility. */
  // Registry rows belong to the provider: they are read with the base client (never the caller's transaction, which cannot reach another service's database; remotely it is a signed read).
  async assertCredentialsAllow(db: Db, q: { accountSub?: string; practitionerId?: string; facilityId?: string }, at: Date) {
    const subjects: Ref[] = [];
    const practitionerId = q.practitionerId ?? (q.accountSub ? (await this.providerAccess.registryPractitioner(this.prisma).findUnique({ where: { accountSub: q.accountSub }, select: { id: true } }))?.id : undefined);
    if (practitionerId) subjects.push({ kind: 'PRACTITIONER', id: practitionerId });
    if (q.accountSub) subjects.push({ kind: 'ACCOUNT', id: q.accountSub });
    if (q.facilityId) subjects.push({ kind: 'FACILITY', id: q.facilityId });
    const reasons = await this.blockingReasonsFor(db, subjects, at);
    if (reasons.length) throw conflict('IDENTITY_CREDENTIAL_NOT_VALID', 'A credential needed for this is no longer valid', { reasons });
  }
}
