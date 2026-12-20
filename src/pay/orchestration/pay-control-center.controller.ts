import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Roles } from '../../common/auth';
import { badRequest, notFound } from '../../common/errors';
import { PrismaService } from '../../prisma/prisma.service';
import { ZoneReads } from '../../prisma/zone-reads';
import { PayControlPlaneService } from './pay-control-plane.service';
import { intentStateOf } from './product-events';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;
/** WS6 Payment Control Center role matrix (agreed 4 Dec 2026). Reads: super admin, ops admin, finance. Money detail (transactions, refunds, payouts, reconciliation): super admin, finance. */
export const PAY_CONTROL_ROLES = { read: ['super_admin', 'ops_admin', 'finance'], financialRead: ['super_admin', 'finance'], killSwitch: ['super_admin', 'ops_admin'], governance: ['super_admin'] } as const;
const STATUSES = ['CREATED', 'PROCESSING', 'AUTHORIZED', 'CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED', 'VOIDED', 'FAILED', 'UNKNOWN'];
const page = (limit?: string) => Math.min(Math.max(Number(limit) || 50, 1), 200);
const cursorOf = (rows: Array<{ id: string }>, n: number) => (rows.length > n ? rows[n - 1].id : null);

/**
 * WS6 Payment Control Center read API (WS2). Aggregates and masked rows only: ids, amounts in minor units, states, provider accounts, merchants, methods, countries. Never a payer
 * name, phone, Passport subject, card number, provider token or secret value. Cursor pagination on id (newest first).
 */
@ApiTags('ops')
@Controller('admin/payments')
export class PayControlCenterController {
  constructor(private readonly prisma: PrismaService, private readonly cp: PayControlPlaneService, private readonly zoneReads: ZoneReads) {}

  private async countryOfMerchant() { const { doc } = await this.cp.inForce(); return new Map(doc.merchants.map((m) => [m.id, m.country])); }

  @Roles(...PAY_CONTROL_ROLES.read) @ApiOkResponse(OBJ) @Get('control-center/summary') @ApiOperation({ summary: 'Executive summary over the last 7 or 30 days: volume per currency, counts per state, success and failure per provider account, method, country and merchant, refunds, disputes, commissions, payouts, open reconciliation exceptions' })
  async summary(@Query('days') d?: string) {
    const days = d === '30' ? 30 : 7; const since = new Date(Date.now() - days * 86400_000);
    const [byCurrency, byStatus, byAccount, byMethod, byMerchant, attempts, refunds, disputes, commissions, payouts, lastRun] = await Promise.all([
      this.prisma.paymentIntent.groupBy({ by: ['currency', 'status'], where: { createdAt: { gte: since } }, _sum: { amountMinor: true }, _count: { _all: true } }),
      this.prisma.paymentIntent.groupBy({ by: ['status'], where: { createdAt: { gte: since } }, _count: { _all: true } }),
      this.prisma.paymentIntent.groupBy({ by: ['providerAccountId', 'status'], where: { createdAt: { gte: since }, providerAccountId: { not: null } }, _count: { _all: true } }),
      this.prisma.paymentIntent.groupBy({ by: ['method', 'status'], where: { createdAt: { gte: since }, method: { not: null } }, _count: { _all: true } }),
      this.prisma.paymentIntent.groupBy({ by: ['merchantId', 'status'], where: { createdAt: { gte: since }, merchantId: { not: null } }, _count: { _all: true } }),
      this.prisma.paymentAttempt.groupBy({ by: ['providerAccountId', 'state'], where: { startedAt: { gte: since } }, _count: { _all: true } }),
      this.prisma.refund.groupBy({ by: ['status'], where: { createdAt: { gte: since } }, _sum: { amountMinor: true }, _count: { _all: true } }),
      this.prisma.paymentDispute.groupBy({ by: ['state'], where: { createdAt: { gte: since } }, _sum: { amountMinor: true }, _count: { _all: true } }),
      this.prisma.ledgerEntry.groupBy({ by: ['currency'], where: { account: 'COMMISSION_FEES', createdAt: { gte: since } }, _sum: { creditMinor: true, debitMinor: true } }),
      this.prisma.payout.groupBy({ by: ['status'], where: { createdAt: { gte: since } }, _sum: { amountMinor: true }, _count: { _all: true } }),
      this.zoneReads.of('ReconciliationRun').findFirst({ where: { kind: 'PSP_DAILY' }, orderBy: { createdAt: 'desc' } }),
    ]);
    const success = new Set(['CAPTURED', 'PARTIALLY_REFUNDED', 'REFUNDED', 'AUTHORIZED']);
    const rate = (rows: Array<{ status: string; _count: { _all: number } }>) => { const t = rows.reduce((a, r) => a + r._count._all, 0); const ok = rows.filter((r) => success.has(r.status)).reduce((a, r) => a + r._count._all, 0); const failed = rows.filter((r) => r.status === 'FAILED').reduce((a, r) => a + r._count._all, 0); return { total: t, succeeded: ok, failed, successRate: t ? Math.round((ok / t) * 1000) / 1000 : null }; };
    const group = <K extends string>(rows: Array<Record<K, string | null> & { status: string; _count: { _all: number } }>, key: K) => { const m = new Map<string, typeof rows>(); for (const r of rows) { const k = String(r[key]); m.set(k, [...(m.get(k) ?? []), r]); } return [...m.entries()].map(([k, v]) => ({ [key]: k, ...rate(v) })); };
    const countries = await this.countryOfMerchant(); const byCountry = new Map<string, typeof byMerchant>();
    for (const r of byMerchant) { const cc = countries.get(String(r.merchantId)) ?? 'UNKNOWN'; byCountry.set(cc, [...(byCountry.get(cc) ?? []), r]); }
    const vol = Object.values(byCurrency.reduce<Record<string, { currency: string; capturedMinor: number; intents: number }>>((a, r) => { const x = (a[r.currency] ??= { currency: r.currency, capturedMinor: 0, intents: 0 }); x.intents += r._count._all; if (success.has(r.status)) x.capturedMinor += r._sum.amountMinor ?? 0; return a; }, {}));
    const keyed = (rows: Array<Record<string, unknown>>, key: string) => rows.map((r) => ({ key: String(r[key]), count: Number(r.total), successRate: r.successRate as number | null }));
    const byProviderAccount = group(byAccount as never, 'providerAccountId' as never), byMethodRows = group(byMethod as never, 'method' as never), byMerchantRows = group(byMerchant as never, 'merchantId' as never);
    const byCountryRows = [...byCountry.entries()].map(([country, rows]) => ({ country, ...rate(rows) }));
    const lastExceptions = lastRun ? ((lastRun.discrepancies as unknown as unknown[]) ?? []).length : 0;
    return {
      // WS6 console shape (4 Dec 2026)
      byStatus: Object.fromEntries(byStatus.map((r) => [r.status, r._count._all])),
      byProvider: keyed(byProviderAccount as never, 'providerAccountId'),
      refundsTotal: { count: refunds.reduce((a, r) => a + r._count._all, 0), amountMinor: refunds.reduce((a, r) => a + (r._sum.amountMinor ?? 0), 0) },
      disputesTotal: { open: disputes.filter((r) => r.state === 'OPEN').reduce((a, r) => a + r._count._all, 0), count: disputes.reduce((a, r) => a + r._count._all, 0) },
      settlement: Object.fromEntries(payouts.map((r) => [r.status, { count: r._count._all, amountMinor: r._sum.amountMinor ?? 0 }])),
      reconciliationExceptions: lastExceptions,
      days, since: since.toISOString(),
      volume: vol.map((v) => ({ ...v, amountMinor: v.capturedMinor, count: v.intents })),
      intentsByStatus: Object.fromEntries(byStatus.map((r) => [r.status, r._count._all])),
      byProviderAccount,
      byMethod: byMethodRows.map((r) => ({ ...r, key: String((r as Record<string, unknown>).method), count: r.total })),
      byMerchant: byMerchantRows.map((r) => ({ ...r, key: String((r as Record<string, unknown>).merchantId), count: r.total })),
      byCountry: byCountryRows.map((r) => ({ ...r, key: r.country, count: r.total })),
      attemptsByAccount: attempts.map((a) => ({ providerAccountId: a.providerAccountId, state: a.state, count: a._count._all })),
      refunds: refunds.map((r) => ({ status: r.status, count: r._count._all, amountMinor: r._sum.amountMinor ?? 0 })),
      disputes: disputes.map((r) => ({ state: r.state, count: r._count._all, amountMinor: r._sum.amountMinor ?? 0 })),
      commissions: commissions.map((r) => ({ currency: r.currency, netMinor: (r._sum.creditMinor ?? 0) - (r._sum.debitMinor ?? 0), amountMinor: (r._sum.creditMinor ?? 0) - (r._sum.debitMinor ?? 0) })),
      payouts: payouts.map((r) => ({ status: r.status, count: r._count._all, amountMinor: r._sum.amountMinor ?? 0 })),
      reconciliation: lastRun ? { lastRunAt: lastRun.createdAt.toISOString(), status: lastRun.status, openExceptions: ((lastRun.discrepancies as unknown as unknown[]) ?? []).length } : null,
    };
  }

  @Roles(...PAY_CONTROL_ROLES.financialRead) @ApiOkResponse(OBJ) @Get('transactions') @ApiOperation({ summary: 'Payments, newest first, cursor-paginated; q matches a payment id, provider reference or subject reference exactly (never a person)' })
  async transactions(@Query('q') q?: string, @Query('status') status?: string, @Query('providerAccountId') acct?: string, @Query('merchantId') merchant?: string, @Query('country') country?: string, @Query('method') method?: string, @Query('from') from?: string, @Query('to') to?: string, @Query('cursor') cursor?: string, @Query('limit') limit?: string) {
    if (status && !STATUSES.includes(status)) throw badRequest('INVALID_STATUS', `status is one of ${STATUSES.join(', ')}`);
    const n = page(limit);
    let merchantIds: string[] | undefined;
    if (country) { const { doc } = await this.cp.inForce(); merchantIds = doc.merchants.filter((m) => m.country === country).map((m) => m.id); }
    const rows = await this.prisma.paymentIntent.findMany({
      where: { ...(q ? { OR: [{ id: q }, { pspRef: q }, { productRef: { endsWith: `:${q}` } }, { orderRef: q }, { bookingId: q }] } : {}), ...(status ? { status } : {}), ...(acct ? { providerAccountId: acct } : {}), ...(merchant ? { merchantId: merchant } : merchantIds ? { merchantId: { in: merchantIds } } : {}), ...(method ? { method } : {}), ...(from || to ? { createdAt: { ...(from ? { gte: new Date(from) } : {}), ...(to ? { lt: new Date(to) } : {}) } } : {}) },
      orderBy: { id: 'desc' }, take: n + 1, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: { id: true, amountMinor: true, refundedMinor: true, currency: true, status: true, checkoutUrl: true, providerAccountId: true, merchantId: true, method: true, purpose: true, product: true, productRef: true, createdAt: true },
    });
    const countries = await this.countryOfMerchant();
    return { items: rows.slice(0, n).map(({ checkoutUrl, ...r }) => ({ ...r, state: intentStateOf({ status: r.status, checkoutUrl }), country: r.merchantId ? countries.get(r.merchantId) ?? null : null })), nextCursor: cursorOf(rows, n) };
  }

  @Roles(...PAY_CONTROL_ROLES.financialRead) @ApiOkResponse(OBJ) @Get('transactions/:id') @ApiOperation({ summary: 'One payment: attempts, routing decisions, refunds, disputes and its ledger transactions (ids and postings only)' })
  async transaction(@Param('id') id: string) {
    const p = await this.prisma.paymentIntent.findUnique({ where: { id }, include: { attempts: { orderBy: { seq: 'asc' } }, refunds: { orderBy: { createdAt: 'asc' } }, disputes: true } });
    if (!p) throw notFound('PAYMENT_NOT_FOUND', 'Unknown payment');
    const [decisions, ledger] = await Promise.all([
      this.prisma.payRoutingDecision.findMany({ where: { paymentId: id }, orderBy: { createdAt: 'asc' } }),
      this.prisma.ledgerTx.findMany({ where: { paymentId: id }, orderBy: { createdAt: 'asc' }, include: { entries: { select: { account: true, debitMinor: true, creditMinor: true, currency: true } } } }),
    ]);
    return {
      payment: { id: p.id, state: intentStateOf(p), status: p.status, amountMinor: p.amountMinor, refundedMinor: p.refundedMinor, currency: p.currency, purpose: p.purpose, product: p.product, productRef: p.productRef, merchantId: p.merchantId, operatingModel: p.operatingModel, providerAccountId: p.providerAccountId, psp: p.psp, method: p.method, captureMode: p.captureMode, configVersion: p.configVersion, createdAt: p.createdAt, capturedAt: p.capturedAt, disputeState: p.disputeState, cardBrand: p.cardBrand, cardLast4: p.cardLast4 },
      attempts: p.attempts.map((a) => ({ seq: a.seq, operation: a.operation, providerId: a.providerId, providerAccountId: a.providerAccountId, adapterVersion: a.adapterVersion, configVersion: a.configVersion, routingDecisionId: a.routingDecisionId, environment: a.environment, state: a.state, failureClass: a.failureClass, failureCode: a.failureCode, startedAt: a.startedAt, finishedAt: a.finishedAt, resolvedBy: a.resolvedBy })),
      decisions, refunds: p.refunds.map((r) => ({ id: r.id, amountMinor: r.amountMinor, status: r.status, createdAt: r.createdAt, settledAt: r.settledAt, failureCode: r.failureCode })),
      disputes: p.disputes.map((d) => ({ id: d.id, state: d.state, amountMinor: d.amountMinor, reasonCode: d.reasonCode, evidenceDueAt: d.evidenceDueAt, evidenceSubmittedAt: d.evidenceSubmittedAt, liability: d.liability, source: d.source })),
      ledger: ledger.map((t) => ({ id: t.id, key: t.idempotencyKey, kind: t.kind, createdAt: t.createdAt, postings: t.entries })),
    };
  }

  @Roles(...PAY_CONTROL_ROLES.financialRead) @ApiOkResponse(OBJ) @Get('refunds') async refunds(@Query('status') status?: string, @Query('cursor') cursor?: string, @Query('limit') limit?: string) {
    const n = page(limit);
    const rows = await this.prisma.refund.findMany({ where: status ? { status } : {}, orderBy: { id: 'desc' }, take: n + 1, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}), select: { id: true, paymentId: true, amountMinor: true, status: true, createdAt: true, settledAt: true, failedAt: true, failureCode: true, payment: { select: { currency: true, providerAccountId: true, merchantId: true } } } });
    return { items: rows.slice(0, n).map(({ payment, ...r }) => ({ ...r, currency: payment.currency, providerAccountId: payment.providerAccountId, merchantId: payment.merchantId })), nextCursor: cursorOf(rows, n) };
  }

  @Roles(...PAY_CONTROL_ROLES.financialRead) @ApiOkResponse(OBJ) @Get('payouts') async payouts(@Query('status') status?: string, @Query('cursor') cursor?: string, @Query('limit') limit?: string) {
    const n = page(limit);
    const rows = await this.prisma.payout.findMany({ where: status ? { status } : {}, orderBy: { id: 'desc' }, take: n + 1, ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}), select: { id: true, payoutRef: true, clinicId: true, amountMinor: true, commissionDeductedMinor: true, currency: true, status: true, periodKey: true, rail: true, railBatchRef: true, approvedBy: true, approvedAt: true, submittedAt: true, confirmedAt: true, reconciledAt: true, failedAt: true, failureCode: true, beneficiaryRef: true, createdAt: true } });
    return { items: rows.slice(0, n), nextCursor: cursorOf(rows, n) };
  }

  @Roles(...PAY_CONTROL_ROLES.financialRead) @ApiOkResponse(OBJ) @Get('reconciliation/exceptions') @ApiOperation({ summary: 'Discrepancies of the latest reconciliation runs (type, reference, PSP), newest run first' })
  async exceptions(@Query('runs') runs?: string) {
    const list = await this.zoneReads.of('ReconciliationRun').findMany({ where: { status: 'DISCREPANCIES' }, orderBy: { createdAt: 'desc' }, take: Math.min(Math.max(Number(runs) || 5, 1), 30) });
    return { items: list.flatMap((r) => ((r.discrepancies as unknown as Array<{ type: string; ref: string; psp?: string }>) ?? []).map((d) => ({ runId: r.id, kind: r.kind, at: r.createdAt, type: d.type, ref: d.ref, psp: d.psp ?? null }))) };
  }
}
