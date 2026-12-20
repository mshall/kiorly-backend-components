import { Inject, Injectable } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import type { HmacKey } from '@kiorly/patient-identity';
import { AuthUser } from '../common/auth';
import { ApiError, badRequest, forbidden, notFound } from '../common/errors';
import { PgRateLimiter, SlidingWindowLimiter, type RateLimiter } from '../common/rate-limit';
import { PrismaService } from '../prisma/prisma.service';
import { PASSPORT_KEYS } from './passport-keys';
import { guardianMayShare, sanitiseFields, signPassport, validScope, PASSPORT_PURPOSES, PASSPORT_TTL_SECONDS } from './passport-core';

const num = (k: string, d: number) => { const n = Number(process.env[k]); return Number.isFinite(n) && process.env[k] !== undefined && process.env[k] !== '' ? n : d; };

export interface ShareEventInput { subjectSub: string; dependantId?: string | null; kind: string; grantId?: string | null; approvalId?: string | null; jti?: string | null; providerOrgId?: string | null; providerProduct?: string | null; providerName?: string | null; purpose?: string | null; fields?: string[]; reasonCode?: string | null }

/** Patient side of the Kiorly Digital Health Passport: issue and revoke tokens, sharing history, grants, pending approvals. Values of demographics are never stored or logged here. */
@Injectable()
export class PassportService {
  private readonly limiter: RateLimiter;
  constructor(private readonly prisma: PrismaService, @Inject(PASSPORT_KEYS) private readonly keys: HmacKey[]) {
    this.limiter = process.env.RATE_LIMIT_STORE === 'memory' ? new SlidingWindowLimiter() : new PgRateLimiter(prisma as never);
  }

  async event(e: ShareEventInput, db: Pick<PrismaService, 'passportShareEvent'> = this.prisma) {
    await db.passportShareEvent.create({ data: { subjectSub: e.subjectSub, dependantId: e.dependantId ?? null, kind: e.kind, grantId: e.grantId ?? null, approvalId: e.approvalId ?? null, jti: e.jti ?? null, providerOrgId: e.providerOrgId ?? null, providerProduct: e.providerProduct ?? null, providerName: e.providerName ?? null, purpose: e.purpose ?? null, fields: e.fields ?? [], reasonCode: e.reasonCode ?? null } });
  }

  private async take(key: string, limit: number) {
    const r = await this.limiter.hit(`passport:${key}`, limit, 60_000);
    if (!r.ok) throw new ApiError(429, 'PASSPORT_RATE_LIMITED', 'Too many requests, try again later', { retryAfterSec: r.retryAfterSec });
  }

  /** The caller must be the guardian of an unexpired Dependant (canActFor), else 403. */
  async assertMayShare(sub: string, dependantId: string | undefined | null) {
    if (!dependantId) return;
    const dep = await this.prisma.dependant.findUnique({ where: { id: dependantId } });
    const g = guardianMayShare(dep, sub, new Date());
    if (!g.allowed) throw forbidden(g.code, g.code === 'NOT_GUARDIAN' ? 'Not a guardian of this dependant' : 'Dependant reached age of majority');
  }

  async issue(u: AuthUser, i: { dependantId?: string; purpose: string; providerScope?: string }) {
    if (!(PASSPORT_PURPOSES as readonly string[]).includes(i.purpose)) throw badRequest('PASSPORT_PURPOSE_INVALID', 'purpose must be IDENTITY_SHARE or CHECK_IN');
    const scope = i.providerScope ?? 'ANY_ON_SCAN';
    if (!validScope(scope)) throw badRequest('PASSPORT_SCOPE_INVALID', 'providerScope must be ANY_ON_SCAN or a provider organisation id');
    await this.take(`issue:${u.sub}`, num('HEALTH_PASSPORT_ISSUE_RATE_PER_MIN', 20));
    await this.assertMayShare(u.sub, i.dependantId);
    const now = new Date(); const jti = randomUUID(); const id = `kxs_${randomBytes(12).toString('base64url')}`;
    const expiresAt = new Date(now.getTime() + PASSPORT_TTL_SECONDS * 1000);
    const token = signPassport({ subjectRef: id, jti, providerScope: scope, purpose: i.purpose as 'IDENTITY_SHARE' | 'CHECK_IN', now, ttlSeconds: PASSPORT_TTL_SECONDS }, this.keys);
    await this.prisma.$transaction(async (tx) => {
      await tx.passportTokenIssue.create({ data: { id, jti, subjectSub: u.sub, dependantId: i.dependantId ?? null, purpose: i.purpose, providerScope: scope, sessionSid: u.sid ?? null, issuedAt: now, expiresAt } });
      await this.event({ subjectSub: u.sub, dependantId: i.dependantId, kind: 'TOKEN_ISSUED', jti, purpose: i.purpose, reasonCode: scope === 'ANY_ON_SCAN' ? 'SCOPE_ANY' : 'SCOPE_ONE_PROVIDER' }, tx as never);
    });
    // The QR holds ONLY `token` (a signed opaque reference). No name, phone, date of birth or national id is in it or in this response.
    return { token, jti, purpose: i.purpose, providerScope: scope, dependantId: i.dependantId ?? null, issuedAt: now.toISOString(), expiresAt: expiresAt.toISOString(), ttlSeconds: PASSPORT_TTL_SECONDS };
  }

  async revokeToken(sub: string, jti: string) {
    const r = await this.prisma.passportTokenIssue.updateMany({ where: { jti, subjectSub: sub, status: 'ISSUED', revokedAt: null }, data: { status: 'REVOKED', revokedAt: new Date() } });
    if (!r.count) throw notFound('PASSPORT_TOKEN_NOT_FOUND', 'No active token with this id');
    await this.event({ subjectSub: sub, kind: 'TOKEN_REVOKED', jti });
    return { ok: true };
  }

  /** Lost device: every unredeemed token of this person is revoked and every pending approval is denied. (Signing out everywhere also kills them: a token is bound to the session that issued it.) */
  async revokeAll(sub: string) {
    const now = new Date();
    const tokens = await this.prisma.passportTokenIssue.updateMany({ where: { subjectSub: sub, status: 'ISSUED', revokedAt: null }, data: { status: 'REVOKED', revokedAt: now } });
    const approvals = await this.prisma.passportApproval.updateMany({ where: { subjectSub: sub, status: 'PENDING' }, data: { status: 'DENIED', decidedAt: now } });
    await this.event({ subjectSub: sub, kind: 'TOKENS_REVOKED_ALL', reasonCode: 'USER_REVOKE_ALL' });
    return { ok: true, revokedTokens: tokens.count, deniedApprovals: approvals.count };
  }

  async shares(sub: string) {
    const now = Date.now();
    const [grants, events] = await Promise.all([
      this.prisma.passportShareGrant.findMany({ where: { subjectSub: sub }, orderBy: { grantedAt: 'desc' }, take: 100 }),
      this.prisma.passportShareEvent.findMany({ where: { subjectSub: sub }, orderBy: { createdAt: 'desc' }, take: 100 }),
    ]);
    return {
      grants: grants.map((g) => ({ id: g.id, dependantId: g.dependantId, providerOrgId: g.providerOrgId, providerProduct: g.providerProduct, providerName: g.providerName, fields: g.fields, purpose: g.purpose, grantedAt: g.grantedAt, expiresAt: g.expiresAt, revokedAt: g.revokedAt, active: !g.revokedAt && (!g.expiresAt || g.expiresAt.getTime() > now) })),
      events: events.map((e) => ({ id: e.id, kind: e.kind, jti: e.jti, dependantId: e.dependantId, grantId: e.grantId, approvalId: e.approvalId, providerOrgId: e.providerOrgId, providerProduct: e.providerProduct, providerName: e.providerName, purpose: e.purpose, fields: e.fields, reasonCode: e.reasonCode, createdAt: e.createdAt })),
    };
  }

  async revokeGrant(sub: string, id: string) {
    const g = await this.prisma.passportShareGrant.findFirst({ where: { id, subjectSub: sub } });
    if (!g) throw notFound('PASSPORT_GRANT_NOT_FOUND', 'Share not found');
    const r = await this.prisma.passportShareGrant.updateMany({ where: { id, subjectSub: sub, revokedAt: null }, data: { revokedAt: new Date() } });
    if (r.count) await this.event({ subjectSub: sub, dependantId: g.dependantId, kind: 'GRANT_REVOKED', grantId: id, providerOrgId: g.providerOrgId, providerProduct: g.providerProduct, providerName: g.providerName, fields: g.fields });
    return { ok: true }; // idempotent: revoking a revoked share is still ok
  }

  async pendingApprovals(sub: string) {
    const rows = await this.prisma.passportApproval.findMany({ where: { subjectSub: sub, status: 'PENDING', expiresAt: { gt: new Date() } }, orderBy: { createdAt: 'desc' }, take: 50 });
    return rows.map((a) => ({ id: a.id, dependantId: a.dependantId, providerOrgId: a.providerOrgId, providerProduct: a.providerProduct, providerName: a.providerName, purpose: a.purpose, requestedFields: a.requestedFields, createdAt: a.createdAt, expiresAt: a.expiresAt }));
  }

  async decide(sub: string, id: string, i: { decision: 'approve' | 'deny'; fields?: string[]; expiresInDays?: number }) {
    const a = await this.prisma.passportApproval.findFirst({ where: { id, subjectSub: sub } });
    if (!a) throw notFound('PASSPORT_APPROVAL_NOT_FOUND', 'Approval request not found');
    if (a.status !== 'PENDING') throw new ApiError(409, 'PASSPORT_APPROVAL_DECIDED', 'This request was already decided');
    if (a.expiresAt <= new Date()) throw new ApiError(410, 'PASSPORT_APPROVAL_EXPIRED', 'This request expired; the provider can scan again');
    const now = new Date();
    if (i.decision === 'deny') {
      const r = await this.prisma.passportApproval.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'DENIED', decidedAt: now } });
      if (!r.count) throw new ApiError(409, 'PASSPORT_APPROVAL_DECIDED', 'This request was already decided');
      await this.event({ subjectSub: sub, dependantId: a.dependantId, kind: 'DENIED', approvalId: id, jti: a.jti, providerOrgId: a.providerOrgId, providerProduct: a.providerProduct, providerName: a.providerName, purpose: a.purpose, fields: a.requestedFields });
      return { ok: true, status: 'DENIED' };
    }
    await this.assertMayShare(sub, a.dependantId);
    const chosen = i.fields?.length ? sanitiseFields(i.fields).allowed.filter((f) => a.requestedFields.includes(f)) : a.requestedFields;
    if (!chosen.length) throw badRequest('PASSPORT_FIELDS_EMPTY', 'Choose at least one field that the provider asked for');
    const days = i.expiresInDays ?? num('HEALTH_PASSPORT_GRANT_DAYS', 365);
    const expiresAt = days > 0 ? new Date(now.getTime() + days * 86_400_000) : null;
    const grant = await this.prisma.$transaction(async (tx) => {
      const claim = await tx.passportApproval.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'APPROVED', decidedAt: now } });
      if (!claim.count) throw new ApiError(409, 'PASSPORT_APPROVAL_DECIDED', 'This request was already decided');
      await tx.passportShareGrant.updateMany({ where: { subjectSub: sub, dependantId: a.dependantId, providerOrgId: a.providerOrgId, providerProduct: a.providerProduct, revokedAt: null }, data: { revokedAt: now } }); // one live grant per person and provider
      const g = await tx.passportShareGrant.create({ data: { subjectSub: sub, dependantId: a.dependantId, providerOrgId: a.providerOrgId, providerProduct: a.providerProduct, providerName: a.providerName, fields: chosen, purpose: a.purpose, expiresAt } });
      await tx.passportApproval.update({ where: { id }, data: { grantId: g.id } });
      await this.event({ subjectSub: sub, dependantId: a.dependantId, kind: 'APPROVED', approvalId: id, grantId: g.id, jti: a.jti, providerOrgId: a.providerOrgId, providerProduct: a.providerProduct, providerName: a.providerName, purpose: a.purpose, fields: chosen }, tx as never);
      return g;
    });
    return { ok: true, status: 'APPROVED', grantId: grant.id, fields: grant.fields, expiresAt: grant.expiresAt };
  }
}
