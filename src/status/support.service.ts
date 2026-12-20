import { Injectable } from '@nestjs/common';
import { ApiError, badRequest, conflict, forbidden, notFound } from '../common/errors';
import { PgRateLimiter, SlidingWindowLimiter, type RateLimiter } from '../common/rate-limit';
import { decryptField, encryptField } from '../common/crypto';
import { addressHash, ipHashOf } from '../common/privacy-hash';
import { PrismaService } from '../prisma/prisma.service';
import { normalizeContact } from '../common/contact-normalize';
import { COMPLAINT_STATUSES, ESCALATION_LADDER, GUEST_CATEGORIES, REFUND_STATUSES, TICKET_STATUSES, canMove, escalationDue, isTicketRef, newTicketRef, normalizeRef, publicSupportPolicy, publicTicketView, type SupportPolicyRow } from './guest-support-core';

const DEDUPE_MS = 24 * 3_600_000;

@Injectable()
export class SupportService {
  private readonly limiter: RateLimiter;
  constructor(private readonly prisma: PrismaService) {
    this.limiter = process.env.RATE_LIMIT_STORE === 'memory' ? new SlidingWindowLimiter() : new PgRateLimiter(prisma as never);
  }
  private policy(market = 'EG'): Promise<SupportPolicyRow | null> { return this.prisma.supportPolicy.findUnique({ where: { market } }); }

  async publicPolicy(market = 'EG') { return publicSupportPolicy(await this.policy(market.toUpperCase())); }

  /** Public: someone who cannot sign in opens a request. A repeat of the same category by the same contact within a day gets a NEW reference that points at the open one; the reply never says so. */
  async open(b: { category: string; contact: string; locale?: string; consent: boolean }, ip?: string) {
    const lim = await this.limiter.hit(`guest-support:${ipHashOf(ip)}`, 6, 3_600_000);
    if (!lim.ok) throw new ApiError(429, 'RATE_LIMITED', 'Too many requests, try again later', { retryAfterSec: lim.retryAfterSec });
    if (b.consent !== true) throw badRequest('CONSENT_REQUIRED', 'Consent to be contacted about this request is required');
    if (!(GUEST_CATEGORIES as readonly string[]).includes(b.category)) throw badRequest('INVALID_CATEGORY', `category must be one of ${GUEST_CATEGORIES.join(', ')}`);
    const c = typeof b.contact === 'string' ? normalizeContact(b.contact) : null;
    if (!c) throw badRequest('INVALID_CONTACT', 'A valid Egyptian mobile number or e-mail address is required');
    const contactHash = addressHash(c.value);
    const perContact = await this.limiter.hit(`guest-support-contact:${contactHash}`, 5, 24 * 3_600_000);
    if (!perContact.ok) throw new ApiError(429, 'RATE_LIMITED', 'Too many requests, try again later', { retryAfterSec: perContact.retryAfterSec });
    const open = await this.prisma.guestSupportTicket.findFirst({ where: { contactHash, category: b.category, status: { in: ['OPEN', 'IN_PROGRESS'] }, duplicateOfId: null, createdAt: { gte: new Date(Date.now() - DEDUPE_MS) } }, orderBy: { createdAt: 'asc' } });
    const ref = await this.freshRef();
    await this.prisma.guestSupportTicket.create({ data: { ref, category: b.category, contactKind: c.kind, contactEnc: encryptField(c.value), contactHash, locale: b.locale === 'en' ? 'en' : 'ar', complaintStatus: b.category === 'COMPLAINT' ? 'RECEIVED' : 'NONE', refundStatus: b.category === 'REFUND' ? 'REQUESTED' : 'NONE', duplicateOfId: open?.id ?? null } });
    return { ref, status: 'OPEN' as const, policy: publicSupportPolicy(await this.policy()) };
  }
  private async freshRef() {
    for (let i = 0; i < 5; i++) { const r = newTicketRef(); if (!(await this.prisma.guestSupportTicket.findUnique({ where: { ref: r }, select: { id: true } }))) return r; }
    throw conflict('REF_CONFLICT', 'Try again');
  }

  /** Public: where is my request. The reference alone is not enough: the contact it was opened with must match. Every miss answers the same. */
  async lookup(b: { ref: string; contact: string }, ip?: string) {
    const lim = await this.limiter.hit(`guest-support-lookup:${ipHashOf(ip)}`, 20, 3_600_000);
    if (!lim.ok) throw new ApiError(429, 'RATE_LIMITED', 'Too many requests, try again later', { retryAfterSec: lim.retryAfterSec });
    const c = typeof b.contact === 'string' ? normalizeContact(b.contact) : null;
    if (!isTicketRef(b.ref) || !c) throw notFound('TICKET_NOT_FOUND', 'No request matches these details');
    const t = await this.prisma.guestSupportTicket.findUnique({ where: { ref: normalizeRef(b.ref) } });
    if (!t || t.contactHash !== addressHash(c.value)) throw notFound('TICKET_NOT_FOUND', 'No request matches these details');
    const lead = t.duplicateOfId ? (await this.prisma.guestSupportTicket.findUnique({ where: { id: t.duplicateOfId } })) ?? t : t; // a repeat shows the status of the one being worked
    return publicTicketView({ ...lead, ref: t.ref, createdAt: t.createdAt }, await this.policy());
  }

  // ───────────── operations ─────────────
  async queue(status?: string) {
    const [rows, pol] = await Promise.all([this.prisma.guestSupportTicket.findMany({ where: { duplicateOfId: null, ...(status && (TICKET_STATUSES as readonly string[]).includes(status) ? { status } : { status: { in: ['OPEN', 'IN_PROGRESS'] } }) }, orderBy: { createdAt: 'asc' }, take: 200 }), this.policy()]);
    const now = new Date();
    return rows.map((t) => ({ id: t.id, ref: t.ref, category: t.category, status: t.status, ownerRole: t.ownerRole, ownerSub: t.ownerSub, escalationLevel: t.escalationLevel, complaintStatus: t.complaintStatus, refundStatus: t.refundStatus, createdAt: t.createdAt, escalationDue: escalationDue(t, pol, now) }));
  }
  /** One ticket with the contact decrypted, for the person who must reply. Audited. */
  async detail(actor: string, id: string) {
    const t = await this.prisma.guestSupportTicket.findUnique({ where: { id } });
    if (!t) throw notFound('TICKET_NOT_FOUND', 'No such request');
    await this.prisma.auditLog.create({ data: { actor, action: 'support.guest_contact_read', resource: 'GuestSupportTicket', resourceId: id, metadata: { ref: t.ref } } });
    return { ...t, contactEnc: undefined, contactHash: undefined, contact: decryptField(t.contactEnc) };
  }
  async update(actor: string, id: string, b: { status?: string; ownerSub?: string; escalate?: boolean; complaintStatus?: string; refundStatus?: string; contacted?: boolean }) {
    const t = await this.prisma.guestSupportTicket.findUnique({ where: { id } });
    if (!t) throw notFound('TICKET_NOT_FOUND', 'No such request');
    if (b.status && (!(TICKET_STATUSES as readonly string[]).includes(b.status) || !canMove(t.status, b.status))) throw badRequest('INVALID_STATUS', `cannot move from ${t.status} to ${b.status}`);
    if (b.complaintStatus && !(COMPLAINT_STATUSES as readonly string[]).includes(b.complaintStatus)) throw badRequest('INVALID_COMPLAINT_STATUS', 'unknown complaint status');
    if (b.refundStatus && !(REFUND_STATUSES as readonly string[]).includes(b.refundStatus)) throw badRequest('INVALID_REFUND_STATUS', 'unknown refund status');
    if (b.escalate && t.escalationLevel >= ESCALATION_LADDER.length - 1) throw conflict('TOP_OF_LADDER', 'Already with the last level');
    const level = b.escalate ? t.escalationLevel + 1 : t.escalationLevel;
    const now = new Date();
    const row = await this.prisma.guestSupportTicket.update({ where: { id }, data: {
      ...(b.status ? { status: b.status, ...(b.status === 'RESOLVED' || b.status === 'CLOSED' ? { resolvedAt: now } : { resolvedAt: null }) } : {}),
      ...(b.ownerSub !== undefined ? { ownerSub: b.ownerSub } : {}),
      ...(b.escalate ? { escalationLevel: level, ownerRole: ESCALATION_LADDER[level], ownerSub: null } : {}),
      ...(b.complaintStatus ? { complaintStatus: b.complaintStatus } : {}), ...(b.refundStatus ? { refundStatus: b.refundStatus } : {}),
      ...((b.contacted || b.status === 'IN_PROGRESS') && !t.firstResponseAt ? { firstResponseAt: now } : {}),
    } });
    await this.prisma.auditLog.create({ data: { actor, action: 'support.guest_update', resource: 'GuestSupportTicket', resourceId: id, metadata: { ref: t.ref, status: row.status, escalationLevel: row.escalationLevel, complaintStatus: row.complaintStatus, refundStatus: row.refundStatus } } });
    return { id: row.id, ref: row.ref, status: row.status, ownerRole: row.ownerRole, escalationLevel: row.escalationLevel, complaintStatus: row.complaintStatus, refundStatus: row.refundStatus };
  }

  async setPolicy(actor: string, market: string, b: { hoursAr?: string; hoursEn?: string; firstResponseHours?: number; complaintDays?: number; refundDays?: number }) {
    const m = market.toUpperCase();
    const data = { hoursAr: b.hoursAr ?? null, hoursEn: b.hoursEn ?? null, firstResponseHours: b.firstResponseHours ?? null, complaintDays: b.complaintDays ?? null, refundDays: b.refundDays ?? null, draftBy: actor, approvedBy: null, approvedAt: null };
    const row = await this.prisma.supportPolicy.upsert({ where: { market: m }, create: { market: m, ...data }, update: data });
    await this.prisma.auditLog.create({ data: { actor, action: 'support.policy_draft', resource: 'SupportPolicy', resourceId: m, metadata: { firstResponseHours: row.firstResponseHours, complaintDays: row.complaintDays, refundDays: row.refundDays } } });
    return row;
  }
  async approvePolicy(actor: string, market: string) {
    const m = market.toUpperCase();
    const cur = await this.policy(m);
    if (!cur) throw notFound('POLICY_NOT_FOUND', 'No draft to approve');
    if (cur.approvedBy) throw conflict('ALREADY_APPROVED', 'Already approved');
    const row0 = await this.prisma.supportPolicy.findUnique({ where: { market: m } });
    if (row0?.draftBy === actor) throw forbidden('SECOND_APPROVER_REQUIRED', 'A different super administrator must approve this');
    const row = await this.prisma.supportPolicy.update({ where: { market: m }, data: { approvedBy: actor, approvedAt: new Date() } });
    await this.prisma.auditLog.create({ data: { actor, action: 'support.policy_approve', resource: 'SupportPolicy', resourceId: m, metadata: {} } });
    return row;
  }
  adminPolicy(market = 'EG') { return this.policy(market.toUpperCase()); }
}
