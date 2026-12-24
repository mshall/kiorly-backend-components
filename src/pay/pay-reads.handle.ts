import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { badRequest, conflict, notFound } from '../common/errors';

export const PAY_READS_DEFAULT_LIMIT = 200;
export const PAY_READS_MAX_LIMIT = 500;
export const PAY_READS_MAX_IDS = 200;
export const PAY_READS_REF_MAX = 50;
export const PAY_READS_STATUSES = ['CREATED', 'CAPTURED', 'FAILED', 'REFUNDED', 'PARTIALLY_REFUNDED'] as const;

/** One payment as the marketplace readers need it: ids, amounts, status and dates. No card, PSP or checkout data. */
export interface PayFact {
  id: string; sub: string | null; bookingId: string | null; clinicId: string | null; status: string; purpose: string; currency: string;
  amountMinor: number; rewardMinor: number; refundedMinor: number; disputeState: string | null; createdAt: string; capturedAt: string | null;
  refunds: Array<{ id: string; paymentId: string; amountMinor: number; status: string; createdAt: string; settledAt: string | null }>;
  /** Chargebacks of the payment: state and amount only (no PSP reference, reason or evidence). */
  disputes: Array<{ id: string; paymentId: string; state: string; amountMinor: number; currency: string; openedAt: string }>;
}

type Row = {
  id: string; sub: string | null; bookingId: string | null; clinicId: string | null; status: string; purpose: string; currency: string; amountMinor: number; rewardMinor: number; refundedMinor: number;
  disputeState: string | null; createdAt: Date; capturedAt: Date | null;
  refunds?: Array<{ id: string; paymentId: string; amountMinor: number; status: string; createdAt: Date; settledAt: Date | null }>;
  disputes?: Array<{ id: string; paymentId: string; state: string; amountMinor: number; currency: string; openedAt: Date }>;
};

const iso = (d: Date | null) => (d ? d.toISOString() : null);

/**
 * AH-C1 P1, the Pay owner's side of SVC.payReads. Pay is provider-owned: marketplace readers (care-hub, continuity, referral, payment-signals, passport-finance) ask the owner for payment facts
 * instead of reading the PaymentIntent and Refund tables through their own database.
 * Reads are bounded (limit <= 500, ids <= 200), scoped by subject where a subject is asked for, and return facts only (ids, amounts, status, dates).
 * claimSub is the only command: it attaches a subject to a payment that has none (the payer's own list, receipts and refunds). It never creates a payment, a claim row or a charge,
 * never overwrites another subject, and a repeat or a concurrent duplicate converges on the same answer.
 */
@Injectable()
export class PayReadsHandle {
  constructor(private readonly prisma: PrismaService) {}

  /** Payments of one subject, newest first, in pages. `before` is the cursor returned as nextBefore. Tenant scoping: the subject is required, nothing is returned across subjects. */
  async listBySubject(i: { sub: string; statuses?: string[]; limit?: number; before?: string }) {
    if (!i?.sub || typeof i.sub !== 'string') throw badRequest('PAY_READS_SUB_REQUIRED', 'A subject is required');
    const limit = Math.min(Math.max(Math.trunc(i.limit ?? PAY_READS_DEFAULT_LIMIT) || PAY_READS_DEFAULT_LIMIT, 1), PAY_READS_MAX_LIMIT);
    const statuses = i.statuses?.length ? i.statuses : undefined;
    if (statuses && statuses.some((s) => !(PAY_READS_STATUSES as readonly string[]).includes(s))) throw badRequest('PAY_READS_BAD_STATUS', 'Unknown payment status');
    const where: Record<string, unknown> = { sub: i.sub, ...(statuses ? { status: { in: statuses } } : {}) };
    if (i.before) {
      const [at, id] = i.before.split('|');
      const d = new Date(at);
      if (!id || Number.isNaN(d.getTime())) throw badRequest('PAY_READS_BAD_CURSOR', 'Invalid cursor');
      where.OR = [{ createdAt: { lt: d } }, { createdAt: d, id: { lt: id } }];
    }
    const rows = (await this.prisma.paymentIntent.findMany({ where: where as never, include: { refunds: true, disputes: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit + 1 })) as unknown as Row[];
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return { items: page.map(fact), nextBefore: rows.length > limit && last ? `${last.createdAt.toISOString()}|${last.id}` : null };
  }

  /** Payments by id (at most 200). With `sub` only that subject's payments are returned. Unknown ids are simply absent. */
  async getByIds(i: { ids: string[]; sub?: string }) {
    const ids = [...new Set((i?.ids ?? []).filter((x) => typeof x === 'string' && x))];
    if (ids.length > PAY_READS_MAX_IDS) throw badRequest('PAY_READS_TOO_MANY_IDS', `At most ${PAY_READS_MAX_IDS} ids`);
    if (!ids.length) return { items: [] as PayFact[], known: [] as string[] };
    const rows = (await this.prisma.paymentIntent.findMany({ where: { id: { in: ids }, ...(i.sub ? { sub: i.sub } : {}) } as never, include: { refunds: true, disputes: true }, orderBy: { createdAt: 'asc' } })) as unknown as Row[];
    const items = rows.map(fact);
    return { items, known: items.map((x) => x.id) }; // `known` = the ids this owner holds, so a caller tells an unknown id from a payment that is simply not final
  }

  /**
   * Payments and links of ONE business reference (an instalment `planId:seq`): at most 50, newest first, facts only. The double-charge guard and the reconciliation job read it to see what the owner holds
   * for a reference without guessing from ids. Scoped to the product and tenant that issued them.
   */
  async listBySubjectRef(i: { type: string; id: string; product: string; tenantRef: string }) {
    if (!i?.type || !i.id || !i.product || !i.tenantRef) throw badRequest('PAY_READS_REF_REQUIRED', 'type, id, product and tenantRef are required');
    const links = await this.prisma.payLinkIssue.findMany({ where: { product: i.product, organisationId: i.tenantRef, subjectType: i.type, subjectId: i.id } as never, orderBy: { createdAt: 'desc' }, take: PAY_READS_REF_MAX });
    const rows = (await this.prisma.paymentIntent.findMany({ where: { product: i.product, clinicId: i.tenantRef, orderRef: `${i.type}:${i.id}`.slice(0, 200) } as never, include: { refunds: true, disputes: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: PAY_READS_REF_MAX })) as unknown as Row[];
    const now = Date.now();
    return {
      payments: rows.map(fact),
      links: links.map((l) => ({ id: l.id, status: l.cancelledAt ? 'CANCELLED' : l.paymentIntentId ? 'USED' : l.expiresAt.getTime() < now ? 'EXPIRED' : 'ACTIVE', paymentId: l.paymentIntentId ?? null, amountMinor: l.amountMinor, currency: l.currency, createdAt: l.createdAt.toISOString() })),
    };
  }

  /** How many payments of this booking were refunded (fully or partly) or are in an open or lost dispute (PAY-READY: a chargeback counts as refunded). */
  async countRefundedByBooking(i: { bookingId: string }) {
    if (!i?.bookingId || typeof i.bookingId !== 'string') throw badRequest('PAY_READS_BOOKING_REQUIRED', 'A booking is required');
    const count = await this.prisma.paymentIntent.count({ where: { bookingId: i.bookingId, OR: [{ status: { in: ['REFUNDED', 'PARTIALLY_REFUNDED'] } }, { disputeState: { in: ['OPEN', 'LOST'] } }] } as never });
    return { count };
  }

  /**
   * Attaches `sub` to a payment that has no subject. Atomic and idempotent: the single guarded update (sub is null) has one winner; a repeat, or the loser of a concurrent call, finds the same subject and answers
   * { claimed: false, already: true }. Another subject, or a payment of another booking, is a 409, never overwritten. An unknown payment is a 404: nothing is retried against another path.
   */
  async claimSub(i: { intentId: string; sub: string; bookingId?: string }) {
    if (!i?.intentId || !i.sub) throw badRequest('PAY_CLAIM_BAD_INPUT', 'intentId and sub are required');
    const guard = { id: i.intentId, sub: null, ...(i.bookingId ? { OR: [{ bookingId: null }, { bookingId: i.bookingId }] } : {}) };
    const done = await this.prisma.paymentIntent.updateMany({ where: guard as never, data: { sub: i.sub } });
    if (done.count === 1) return { claimed: true, already: false };
    const p = await this.prisma.paymentIntent.findUnique({ where: { id: i.intentId }, select: { sub: true, bookingId: true } });
    if (!p) throw notFound('PAY_CLAIM_NOT_FOUND', 'Payment not found');
    if (p.sub === i.sub && (!i.bookingId || !p.bookingId || p.bookingId === i.bookingId)) return { claimed: false, already: true };
    throw conflict('PAY_CLAIM_CONFLICT', 'The payment already belongs to another subject or booking');
  }
}

function fact(r: Row): PayFact {
  return {
    id: r.id, sub: r.sub, bookingId: r.bookingId, clinicId: r.clinicId, status: r.status, purpose: r.purpose, currency: r.currency, amountMinor: r.amountMinor, rewardMinor: r.rewardMinor, refundedMinor: r.refundedMinor,
    disputeState: r.disputeState, createdAt: r.createdAt.toISOString(), capturedAt: iso(r.capturedAt),
    refunds: (r.refunds ?? []).map((x) => ({ id: x.id, paymentId: x.paymentId, amountMinor: x.amountMinor, status: x.status, createdAt: x.createdAt.toISOString(), settledAt: iso(x.settledAt) })),
    disputes: (r.disputes ?? []).map((d) => ({ id: d.id, paymentId: d.paymentId, state: d.state, amountMinor: d.amountMinor, currency: d.currency, openedAt: d.openedAt.toISOString() })),
  };
}
