import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { badRequest, conflict, notFound } from '../common/errors';
import { toPatientPaymentView, type PatientPayment, type PatientPaymentIntentSource } from './patient-payment-view';

export const PAY_READS_DEFAULT_LIMIT = 200;
export const PAY_READS_MAX_LIMIT = 500;
export const PAY_READS_MAX_IDS = 200;
export const PAY_READS_REF_MAX = 50;
export const PAY_READS_DEFAULT_BOOKING_LIMIT = 30;
export const PAY_READS_MAX_BOOKING_LIMIT = 100;
export const PAY_READS_MAX_PERIOD_DAYS = 366;
export const PAY_READS_STATUSES = ['CREATED', 'CAPTURED', 'FAILED', 'REFUNDED', 'PARTIALLY_REFUNDED'] as const;

/** One payment as the marketplace readers need it: ids, amounts, status and dates. No card, PSP or checkout data. */
export interface PayFact {
  id: string; sub: string | null; bookingId: string | null; clinicId: string | null; status: string; purpose: string; currency: string;
  amountMinor: number; rewardMinor: number; refundedMinor: number; disputeState: string | null; createdAt: string; capturedAt: string | null;
  refunds: Array<{ id: string; paymentId: string; amountMinor: number; status: string; createdAt: string; settledAt: string | null }>;
  /** Chargebacks of the payment: state and amount only (no PSP reference, reason or evidence). */
  disputes: Array<{ id: string; paymentId: string; state: string; amountMinor: number; currency: string; openedAt: string }>;
}

/**
 * N-1 (P12-16 PR-2): the posted-credit components of the payments behind a payout. Money facts only: no subject, clinic, PSP, card or checkout field.
 * `rewardPostedMinor`, `sponsoredPostedMinor` and `corporatePostedMinor` are the parts of the reward, sponsored and corporate credit that sit in the Pay ledger HELD account.
 */
export interface PayPostedFact {
  id: string; amountMinor: number; refundedMinor: number; rewardPostedMinor: number; sponsoredPostedMinor: number; corporatePostedMinor: number;
}

/** N-2 (P12-16 PR-2): one currency's refunded and lost-chargeback totals for captured DEPOSIT payments of the given clinics in the period. Aggregate only, never rows. */
export interface PayDepositOutcome { currency: string; refundsMinor: number; chargebacksMinor: number }

/**
 * N-4 (P12-16 PR-2): the fixed, card-free receipt column set of one paid payment. Deliberately omits the stored masked card brand/last4, fingerprint, PSP reference and
 * checkout URL: a receipt PDF needs the amounts, status, purpose and booking/order reference only.
 */
export interface PayReceiptFact {
  id: string; status: string; purpose: string; currency: string; amountMinor: number; rewardMinor: number; sponsoredMinor: number; corporateMinor: number; refundedMinor: number;
  capturedAt: string | null; bookingId: string | null; orderRef: string | null;
}

/** N-8 (Q-239, D-3): one reward-bearing payment for the Marketplace reward reconciliation RC-4. Facts only: no subject, booking, clinic, PSP, card or checkout field. */
export interface PayRewardBearingFact { id: string; status: string; rewardMinor: number }

type Row = {
  id: string; sub: string | null; bookingId: string | null; clinicId: string | null; status: string; purpose: string; currency: string; amountMinor: number; rewardMinor: number; refundedMinor: number;
  disputeState: string | null; createdAt: Date; capturedAt: Date | null;
  refunds?: Array<{ id: string; paymentId: string; amountMinor: number; status: string; createdAt: Date; settledAt: Date | null }>;
  disputes?: Array<{ id: string; paymentId: string; state: string; amountMinor: number; currency: string; openedAt: Date }>;
};

const iso = (d: Date | null) => (d ? d.toISOString() : null);
const uniqueStrings = (value: unknown): string[] => [...new Set((Array.isArray(value) ? value : []).filter((x): x is string => typeof x === 'string' && x.length > 0))];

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
   * N-1 `getPostedByIds` (P12-16 PR-2): posted-credit components for the payment ids a payout names (at most 200). Unknown ids are simply absent.
   * Returns only the six amount/id fields the commissions reconciliation sums; no card, PSP, checkout, customer or free-text field leaves the owner.
   */
  async getPostedByIds(i: { ids: string[] }): Promise<{ items: PayPostedFact[] }> {
    const ids = uniqueStrings(i?.ids);
    if (ids.length > PAY_READS_MAX_IDS) throw badRequest('PAY_READS_TOO_MANY_IDS', `At most ${PAY_READS_MAX_IDS} ids`);
    if (!ids.length) return { items: [] };
    const rows = (await this.prisma.paymentIntent.findMany({
      where: { id: { in: ids } },
      select: { id: true, amountMinor: true, refundedMinor: true, rewardPostedMinor: true, sponsoredPostedMinor: true, corporatePostedMinor: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })) as unknown as Array<{ id: string; amountMinor: number; refundedMinor: number; rewardPostedMinor: number | null; sponsoredPostedMinor: number | null; corporatePostedMinor: number | null }>;
    return {
      items: rows.map((r) => ({
        id: r.id, amountMinor: r.amountMinor, refundedMinor: r.refundedMinor,
        rewardPostedMinor: r.rewardPostedMinor ?? 0, sponsoredPostedMinor: r.sponsoredPostedMinor ?? 0, corporatePostedMinor: r.corporatePostedMinor ?? 0,
      })),
    };
  }

  /**
   * N-2 `sumDepositOutcomes` (P12-16 PR-2): per-currency refunded and lost-chargeback totals over DEPOSIT payments of the given clinics captured in [from, to).
   * Aggregate only (no payment row leaves the owner). Bounded: at most 200 clinic ids and a period of at most 366 days.
   * `chargebacksMinor` sums the full captured amount of payments whose dispute was LOST, exactly as the commissions settlement statement always did.
   */
  async sumDepositOutcomes(i: { clinicIds: string[]; from: string; to: string }): Promise<{ items: PayDepositOutcome[] }> {
    const clinicIds = uniqueStrings(i?.clinicIds);
    if (!clinicIds.length) throw badRequest('PAY_READS_CLINIC_REQUIRED', 'At least one clinic id is required');
    if (clinicIds.length > PAY_READS_MAX_IDS) throw badRequest('PAY_READS_TOO_MANY_IDS', `At most ${PAY_READS_MAX_IDS} ids`);
    const { from, to } = payReadsPeriod(i?.from, i?.to);
    const base = { clinicId: { in: clinicIds }, purpose: 'DEPOSIT', capturedAt: { gte: from, lt: to } };
    const [refunded, lost] = await Promise.all([
      this.prisma.paymentIntent.groupBy({ by: ['currency'], where: base as never, _sum: { refundedMinor: true } }) as unknown as Promise<Array<{ currency: string; _sum?: { refundedMinor?: number | null } }>>,
      this.prisma.paymentIntent.groupBy({ by: ['currency'], where: { ...base, disputeState: 'LOST' } as never, _sum: { amountMinor: true } }) as unknown as Promise<Array<{ currency: string; _sum?: { amountMinor?: number | null } }>>,
    ]);
    const out = new Map<string, PayDepositOutcome>();
    const at = (currency: string) => { let row = out.get(currency); if (!row) { row = { currency, refundsMinor: 0, chargebacksMinor: 0 }; out.set(currency, row); } return row; };
    for (const g of refunded) at(g.currency).refundsMinor = g._sum?.refundedMinor ?? 0;
    for (const g of lost) at(g.currency).chargebacksMinor = g._sum?.amountMinor ?? 0;
    return { items: [...out.values()].sort((a, b) => a.currency.localeCompare(b.currency)) };
  }

  /**
   * N-3 `listByBookingIds` (P12-16 PR-2): payments of the given bookings (at most 200, newest first, at most `limit` and never more than 100) that belong to `sub`.
   * The caller's claimed subject is enforced by the owner: a payment of another subject is never returned, even when its booking id was named.
   * Optional `statuses` are validated against the known payment statuses. Facts only (same safe shape as listBySubject).
   */
  async listByBookingIds(i: { bookingIds: string[]; sub: string; statuses?: string[]; limit?: number }): Promise<{ items: PayFact[] }> {
    if (!i?.sub || typeof i.sub !== 'string') throw badRequest('PAY_READS_SUB_REQUIRED', 'A subject is required');
    const ids = uniqueStrings(i?.bookingIds);
    if (ids.length > PAY_READS_MAX_IDS) throw badRequest('PAY_READS_TOO_MANY_IDS', `At most ${PAY_READS_MAX_IDS} ids`);
    const statuses = i.statuses?.length ? i.statuses : undefined;
    if (statuses && statuses.some((s) => !(PAY_READS_STATUSES as readonly string[]).includes(s))) throw badRequest('PAY_READS_BAD_STATUS', 'Unknown payment status');
    const limit = Math.min(Math.max(Math.trunc(i.limit ?? PAY_READS_DEFAULT_BOOKING_LIMIT) || PAY_READS_DEFAULT_BOOKING_LIMIT, 1), PAY_READS_MAX_BOOKING_LIMIT);
    if (!ids.length) return { items: [] };
    const rows = (await this.prisma.paymentIntent.findMany({
      where: { sub: i.sub, bookingId: { in: ids }, ...(statuses ? { status: { in: statuses } } : {}) } as never,
      include: { refunds: true, disputes: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: limit,
    })) as unknown as Row[];
    return { items: rows.map(fact) };
  }

  /**
   * N-4 `getReceiptFacts` (P12-16 PR-2): the card-free receipt facts of one payment, only when it belongs to `sub`.
   * Another subject's payment and an unknown id answer the same null (no existence hint); the caller keeps its own receipt-status and not-found errors.
   */
  async getReceiptFacts(i: { id: string; sub: string }): Promise<{ receipt: PayReceiptFact | null }> {
    const id = payReadsId(i?.id);
    if (!i?.sub || typeof i.sub !== 'string') throw badRequest('PAY_READS_SUB_REQUIRED', 'A subject is required');
    const row = (await this.prisma.paymentIntent.findUnique({
      where: { id },
      select: { id: true, sub: true, status: true, purpose: true, currency: true, amountMinor: true, rewardMinor: true, sponsoredMinor: true, corporateMinor: true, refundedMinor: true, capturedAt: true, bookingId: true, orderRef: true },
    })) as unknown as (Omit<PayReceiptFact, 'capturedAt'> & { sub: string | null; capturedAt: Date | null }) | null;
    if (!row || !row.sub || row.sub !== i.sub) return { receipt: null };
    return {
      receipt: {
        id: row.id, status: row.status, purpose: row.purpose, currency: row.currency, amountMinor: row.amountMinor, rewardMinor: row.rewardMinor,
        sponsoredMinor: row.sponsoredMinor, corporateMinor: row.corporateMinor, refundedMinor: row.refundedMinor, capturedAt: iso(row.capturedAt), bookingId: row.bookingId, orderRef: row.orderRef,
      },
    };
  }

  /**
   * N-5 `getPatientPaymentView` (P12-16 PR-2): the patient-facing view of one payment, only when it belongs to `sub`.
   * State and the contract nextAction are computed at the owner with the same pure presenter PatientPayService.present uses; refunds are the patient's own, in creation order.
   * Another subject's payment and an unknown id answer the same null. No pspRef, card, fingerprint or stored checkout secret is included (a redirect URL is the contract action only).
   */
  async getPatientPaymentView(i: { id: string; sub: string }): Promise<{ payment: PatientPayment | null }> {
    const id = payReadsId(i?.id);
    if (!i?.sub || typeof i.sub !== 'string') throw badRequest('PAY_READS_SUB_REQUIRED', 'A subject is required');
    const row = (await this.prisma.paymentIntent.findUnique({ where: { id }, include: { refunds: { orderBy: { createdAt: 'asc' } } } })) as unknown as
      | (PatientViewRow & { refunds: Array<{ id: string; paymentId: string; amountMinor: number; status: string; createdAt: Date; settledAt: Date | null; failedAt: Date | null }> })
      | null;
    if (!row || !row.sub || row.sub !== i.sub) return { payment: null };
    return { payment: toPatientPaymentView(row) };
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

  /**
   * N-8 `listRewardBearing` (Q-239, ruling Q-118 D-3 option (b)): payments with `rewardMinor > 0` created in [from, to), oldest first, for the Marketplace reward reconciliation RC-4
   * (`rewardMinor` and the REFUNDED status live only on PaymentIntent). Bounded: a period of at most 366 days and a page of 1..500 (default 200) behind a `createdAt|id` keyset cursor
   * returned as nextAfter. A malformed period, limit or cursor is a 400 before any read. Read only (no idempotency key, ledger entry or event); facts only: id, status, integer rewardMinor.
   */
  async listRewardBearing(i: { from: string; to: string; limit?: number; after?: string }): Promise<{ items: PayRewardBearingFact[]; nextAfter: string | null }> {
    const { from, to } = payReadsPeriod(i?.from, i?.to);
    const limit = i?.limit === undefined ? PAY_READS_DEFAULT_LIMIT : i.limit;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > PAY_READS_MAX_LIMIT) throw badRequest('PAY_READS_BAD_LIMIT', `limit must be a whole number from 1 to ${PAY_READS_MAX_LIMIT}`);
    const where: Record<string, unknown> = { rewardMinor: { gt: 0 }, createdAt: { gte: from, lt: to } };
    if (i.after !== undefined) {
      const [at, id] = typeof i.after === 'string' ? i.after.split('|') : [];
      const d = new Date(at ?? '');
      if (!at || !id || Number.isNaN(d.getTime())) throw badRequest('PAY_READS_BAD_CURSOR', 'Invalid cursor');
      where.OR = [{ createdAt: { gt: d } }, { createdAt: d, id: { gt: id } }];
    }
    const rows = (await this.prisma.paymentIntent.findMany({
      where: where as never, select: { id: true, status: true, rewardMinor: true, createdAt: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: limit + 1,
    })) as unknown as Array<PayRewardBearingFact & { createdAt: Date }>;
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return { items: page.map((r) => ({ id: r.id, status: r.status, rewardMinor: r.rewardMinor })), nextAfter: rows.length > limit && last ? `${last.createdAt.toISOString()}|${last.id}` : null };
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

type PatientViewRow = PatientPaymentIntentSource;

function payReadsId(value: unknown): string {
  if (typeof value !== 'string' || !value) throw badRequest('PAY_READS_ID_REQUIRED', 'A payment id is required');
  return value;
}

/** Parses and bounds an aggregate period: two valid ISO dates with `to` after `from`, spanning at most PAY_READS_MAX_PERIOD_DAYS days. */
function payReadsPeriod(fromRaw: unknown, toRaw: unknown): { from: Date; to: Date } {
  if (typeof fromRaw !== 'string' || !fromRaw || typeof toRaw !== 'string' || !toRaw) throw badRequest('PAY_READS_PERIOD_REQUIRED', 'from and to are required');
  const from = new Date(fromRaw);
  const to = new Date(toRaw);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from) throw badRequest('PAY_READS_PERIOD_INVALID', 'from and to must be dates with to after from');
  if (to.getTime() - from.getTime() > PAY_READS_MAX_PERIOD_DAYS * 86_400_000) throw badRequest('PAY_READS_PERIOD_TOO_LONG', `At most ${PAY_READS_MAX_PERIOD_DAYS} days`);
  return { from, to };
}
