import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { PayWebhookInboxService } from './pay-webhook-inbox.service';

/**
 * Kiorly Pay metrics (mandate sections 29 and 38), WS2. Aggregates only: no payer, card, booking or clinical data, no amounts per person. Labels are provider ACCOUNT ids, states,
 * failure classes and currencies. The alert rules that read these are in kiorex-v2 `_docs/payments/PAY_METRICS_AND_ALERTS.md` (WS4 wires them into the monitoring stack).
 */
@Injectable()
export class PayMetricsService {
  constructor(private readonly prisma: PrismaService, private readonly inbox: PayWebhookInboxService) {}

  async snapshot(now = new Date()) {
    const since = new Date(now.getTime() - 3600_000);
    const [attempts, unknown, inbox, oldestUnknown, killSwitches, ledger, inTransit, disputesDue, refundsStuck, decisions] = await Promise.all([
      this.prisma.paymentAttempt.groupBy({ by: ['providerAccountId', 'state', 'failureClass'], where: { startedAt: { gte: since } }, _count: { _all: true } }),
      this.prisma.paymentAttempt.count({ where: { state: 'UNKNOWN' } }),
      this.inbox.counts(),
      this.prisma.paymentAttempt.findFirst({ where: { state: 'UNKNOWN' }, orderBy: { startedAt: 'asc' }, select: { startedAt: true } }),
      this.prisma.payKillSwitch.count({ where: { liftedAt: null } }),
      this.prisma.ledgerEntry.groupBy({ by: ['currency'], _sum: { debitMinor: true, creditMinor: true } }),
      this.prisma.payout.findFirst({ where: { status: { in: ['SUBMITTED', 'PROCESSING'] } }, orderBy: { submittedAt: 'asc' }, select: { submittedAt: true } }),
      this.prisma.paymentDispute.count({ where: { state: 'OPEN', evidenceSubmittedAt: null, evidenceDueAt: { lte: new Date(now.getTime() + 3 * 86400_000) } } }),
      this.prisma.refund.count({ where: { status: 'REQUESTED', createdAt: { lt: new Date(now.getTime() - 24 * 3600_000) } } }),
      this.prisma.payRoutingDecision.groupBy({ by: ['strategy', 'mode'], where: { createdAt: { gte: since } }, _count: { _all: true } }),
    ]);
    return {
      at: now.toISOString(),
      attemptsLastHour: attempts.map((a) => ({ providerAccountId: a.providerAccountId, state: a.state, failureClass: a.failureClass ?? 'NONE', count: a._count._all })),
      noRouteLastHour: await this.prisma.payRoutingDecision.count({ where: { createdAt: { gte: since }, chosen: null } }),
      unknownAttempts: unknown,
      oldestUnknownAgeSec: oldestUnknown ? Math.round((now.getTime() - oldestUnknown.startedAt.getTime()) / 1000) : 0,
      webhookInbox: inbox,
      invalidWebhookSignatures: Object.fromEntries(this.inbox.invalidSignatures),
      killSwitchesActive: killSwitches,
      ledgerImbalanceMinor: Object.fromEntries(ledger.map((l) => [l.currency, (l._sum.debitMinor ?? 0) - (l._sum.creditMinor ?? 0)])),
      oldestPayoutInTransitAgeSec: inTransit?.submittedAt ? Math.round((now.getTime() - inTransit.submittedAt.getTime()) / 1000) : 0,
      disputesEvidenceDueSoon: disputesDue,
      refundsRequestedOver24h: refundsStuck,
      routingDecisionsLastHour: decisions.map((d) => ({ strategy: d.strategy, mode: d.mode, count: d._count._all })),
    };
  }

  /** Prometheus text exposition of the snapshot. */
  async prometheus(now = new Date()): Promise<string> {
    const s = await this.snapshot(now);
    const L: string[] = [];
    const g = (name: string, help: string, rows: Array<[Record<string, string>, number]>) => { L.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`); for (const [l, v] of rows) L.push(`${name}${Object.keys(l).length ? `{${Object.entries(l).map(([k, x]) => `${k}="${x.replace(/["\\\n]/g, '_')}"`).join(',')}}` : ''} ${v}`); };
    g('kiorly_pay_attempts_last_hour', 'Provider attempts started in the last hour', s.attemptsLastHour.map((a) => [{ account: a.providerAccountId, state: a.state, failure_class: a.failureClass }, a.count]));
    g('kiorly_pay_no_route_last_hour', 'Payments refused because no provider account was eligible', [[{}, s.noRouteLastHour]]);
    g('kiorly_pay_unknown_attempts', 'Attempts whose outcome is unknown (never failed over)', [[{}, s.unknownAttempts]]);
    g('kiorly_pay_unknown_oldest_age_seconds', 'Age of the oldest unknown attempt', [[{}, s.oldestUnknownAgeSec]]);
    g('kiorly_pay_webhook_inbox', 'PSP webhook inbox rows by state', Object.entries(s.webhookInbox).map(([k, v]) => [{ state: k }, v]));
    g('kiorly_pay_webhook_invalid_signatures_total', 'Rejected webhook signatures since process start', Object.entries(s.invalidWebhookSignatures).map(([k, v]) => [{ psp: k }, v as number]));
    g('kiorly_pay_kill_switches_active', 'Emergency stops in force', [[{}, s.killSwitchesActive]]);
    g('kiorly_pay_ledger_imbalance_minor', 'Debits minus credits per currency (must be 0)', Object.entries(s.ledgerImbalanceMinor).map(([k, v]) => [{ currency: k }, v]));
    g('kiorly_pay_payout_in_transit_oldest_age_seconds', 'Age of the oldest submitted, unconfirmed payout', [[{}, s.oldestPayoutInTransitAgeSec]]);
    g('kiorly_pay_disputes_evidence_due_soon', 'Open disputes without evidence due within 3 days', [[{}, s.disputesEvidenceDueSoon]]);
    g('kiorly_pay_refunds_requested_over_24h', 'Refunds still REQUESTED after 24 hours', [[{}, s.refundsRequestedOver24h]]);
    return L.join('\n') + '\n';
  }
}
