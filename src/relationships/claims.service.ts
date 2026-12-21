import { Inject, Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import type { AuthUser } from '../common/auth';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';
import { PROVIDER_REGISTRY, type ProviderRegistryPort } from '../common/ports/provider-registry.port';
import { IdentitySupport } from './identity-support.service';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const TTL_MS = 7 * 86400_000;
/** The claimant gets one answer for every refused token, so a guess teaches nothing. */
const refused = () => notFound('CLAIM_NOT_AVAILABLE', 'This claim link is not available');

/**
 * Linking an account to an existing professional record. Email or phone alone never links anything: the invitation is single use,
 * bound to one recipient, expires, and a second person reviews the identity evidence before the link is made.
 */
@Injectable()
export class ClaimsService {
  constructor(private readonly prisma: PrismaService, private readonly support: IdentitySupport, @Inject(PROVIDER_REGISTRY) private readonly providers: ProviderRegistryPort, private readonly zoneReads: ZoneReads) {}

  private safe(c: { tokenHash: string; intendedPhoneHash: string | null } & Record<string, unknown>) {
    const { tokenHash: _t, intendedPhoneHash: _p, ...rest } = c;
    return rest;
  }

  /** The token is returned once to the issuer, who hands it over; nothing is sent from here. */
  async issue(u: AuthUser, input: { practitionerId: string; intendedSub?: string; intendedPhone?: string; facilityId?: string }) {
    if (!input.intendedSub && !input.intendedPhone) throw badRequest('CLAIM_RECIPIENT_REQUIRED', 'Say who the claim is for');
    if (input.intendedSub === u.sub) throw forbidden('CLAIM_SELF_ISSUE', 'You cannot issue a claim to yourself');
    const p = await this.zoneReads.of('RegistryPractitioner').findUnique({ where: { id: input.practitionerId } });
    if (!p) throw notFound('REGISTRY_RECORD_NOT_FOUND', 'Practitioner not found');
    if (p.accountSub) throw conflict('PRACTITIONER_ALREADY_CLAIMED', 'This record is already linked to an account; open a dispute instead');
    if (input.facilityId && !(await this.zoneReads.of('RegistryAffiliation').findFirst({ where: { practitionerId: p.id, facilityId: input.facilityId } }))) throw badRequest('CLAIM_FACILITY_NOT_AFFILIATED', 'This facility has no affiliation with the practitioner');
    const token = randomBytes(24).toString('base64url');
    // A lapsed invitation must not keep the record locked.
    await this.prisma.identityAccountClaim.updateMany({ where: { practitionerId: p.id, status: { in: ['ISSUED', 'PENDING_REVIEW'] }, expiresAt: { lte: new Date() } }, data: { status: 'EXPIRED' } });
    try {
      return await this.prisma.$transaction(async (tx) => {
        const row = await tx.identityAccountClaim.create({ data: { facilityId: input.facilityId ?? null, practitionerId: p.id, tokenHash: sha(token), intendedSub: input.intendedSub ?? null, intendedPhoneHash: input.intendedPhone ? sha(input.intendedPhone) : null, expiresAt: new Date(Date.now() + TTL_MS), issuedBy: u.sub } });
        await this.support.record(tx, u, { subjectType: 'CLAIM', subjectId: row.id, version: 1, from: null, to: 'ISSUED', refs: { practitionerId: p.id } });
        return { ...this.safe(row), token };
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') throw conflict('CLAIM_ALREADY_OPEN', 'An open claim exists for this record');
      throw e;
    }
  }

  async redeem(u: AuthUser, input: { token: string; evidenceRef: string }) {
    const row = await this.prisma.identityAccountClaim.findUnique({ where: { tokenHash: sha(input.token) } });
    if (!row || row.status !== 'ISSUED' || row.expiresAt <= new Date()) throw refused();
    if (row.intendedSub && row.intendedSub !== u.sub) throw refused();
    if (row.intendedPhoneHash && (!u.phone || sha(u.phone) !== row.intendedPhoneHash)) throw refused();
    if (row.issuedBy === u.sub) throw forbidden('CLAIM_SELF_ISSUE', 'The issuer cannot redeem their own claim');
    // One account stands for one professional identity: a second one is a duplicate to resolve, not to claim.
    if (await this.zoneReads.of('RegistryPractitioner').findUnique({ where: { accountSub: u.sub } })) throw conflict('ACCOUNT_ALREADY_LINKED', 'Your account is already linked to a professional record; ask for a duplicate review');
    return this.prisma.$transaction(async (tx) => {
      const changed = await tx.identityAccountClaim.updateMany({ where: { id: row.id, status: 'ISSUED', version: row.version }, data: { status: 'PENDING_REVIEW', claimedBy: u.sub, evidenceRef: input.evidenceRef, version: { increment: 1 } } });
      if (!changed.count) throw refused();
      await this.support.record(tx, u, { subjectType: 'CLAIM', subjectId: row.id, version: row.version + 1, from: 'ISSUED', to: 'PENDING_REVIEW' });
      return { id: row.id, status: 'PENDING_REVIEW' };
    });
  }

  /** A manager of the named facility says the claimant is the person they know. It links nothing by itself. */
  async confirm(u: AuthUser, id: string) {
    const row = await this.prisma.identityAccountClaim.findUnique({ where: { id } });
    if (!row?.facilityId || !(await this.support.controls(this.prisma, u.sub, { kind: 'FACILITY', id: row.facilityId }))) throw notFound('CLAIM_NOT_FOUND', 'Claim not found');
    if (row.status !== 'PENDING_REVIEW' || row.confirmedBy) throw conflict('CLAIM_NOT_PENDING', 'The claim is not waiting for this decision');
    if (row.claimedBy === u.sub) throw forbidden('MAKER_CHECKER_SAME_PRINCIPAL', 'Someone other than the claimant has to confirm');
    return this.prisma.$transaction(async (tx) => {
      const changed = await tx.identityAccountClaim.updateMany({ where: { id, version: row.version }, data: { confirmedBy: u.sub, confirmedAt: new Date(), version: { increment: 1 } } });
      if (!changed.count) throw conflict('CLAIM_CHANGED', 'The claim changed since you read it');
      await this.support.record(tx, u, { subjectType: 'CLAIM', subjectId: id, version: row.version + 1, from: row.status, to: 'CONFIRMED', refs: { facilityId: row.facilityId } });
      return this.safe(await tx.identityAccountClaim.findUniqueOrThrow({ where: { id } }));
    });
  }

  /** APPROVE or REJECT a redeemed claim, or REVOKE an open one. Operations only (enforced by the controller). */
  async decide(u: AuthUser, id: string, input: { decision: 'APPROVE' | 'REJECT' | 'REVOKE'; reason: string }) {
    const row = await this.prisma.identityAccountClaim.findUnique({ where: { id } });
    if (!row) throw notFound('CLAIM_NOT_FOUND', 'Claim not found');
    if (input.decision === 'REVOKE' ? !['ISSUED', 'PENDING_REVIEW'].includes(row.status) : row.status !== 'PENDING_REVIEW') throw conflict('CLAIM_NOT_PENDING', 'The claim is not waiting for this decision');
    if (input.decision === 'APPROVE') {
      if (row.claimedBy === u.sub || row.issuedBy === u.sub) throw forbidden('MAKER_CHECKER_SAME_PRINCIPAL', 'Someone other than the issuer and the claimant has to approve');
      if (row.facilityId && (!row.confirmedBy || row.confirmedBy === u.sub)) throw conflict('CLAIM_NOT_CONFIRMED', 'The facility has to confirm this person first, and someone else approves');
      if (row.expiresAt <= new Date()) throw conflict('CLAIM_EXPIRED', 'The claim has expired');
    }
    const to = input.decision === 'APPROVE' ? 'APPROVED' : input.decision === 'REJECT' ? 'REJECTED' : 'REVOKED';
    return this.prisma.$transaction(async (tx) => {
      const changed = await tx.identityAccountClaim.updateMany({ where: { id, version: row.version }, data: { status: to, decidedBy: u.sub, reason: input.reason, version: { increment: 1 } } });
      if (!changed.count) throw conflict('CLAIM_CHANGED', 'The claim changed since you read it');
      if (to === 'APPROVED') {
        if (!(await this.providers.linkAccount(tx, row.practitionerId, row.claimedBy!))) throw conflict('PRACTITIONER_ALREADY_CLAIMED', 'This record or account is already linked');
      }
      await this.support.record(tx, u, { subjectType: 'CLAIM', subjectId: id, version: row.version + 1, from: row.status, to, reason: input.reason, refs: { practitionerId: row.practitionerId } });
      if (row.claimedBy) await this.support.notify(tx, { kind: 'ACCOUNT', id: row.claimedBy }, `CLAIM_${to}`, { type: 'CLAIM', id }, `claim:${id}:${row.version + 1}`);
      return this.safe(await tx.identityAccountClaim.findUniqueOrThrow({ where: { id } }));
    });
  }
}
