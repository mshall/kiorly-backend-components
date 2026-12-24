import { type IntentFacts, type LinkFacts, deriveLinkClaimState, recoveryFor } from './pay-link-claim-state';

/**
 * AH-C1.e (design section 7.4), OWNER side: report-only reconciliation of product payment links. OFF unless KX_PAY_LINK_RECONCILE=true (nothing is read or written with the flag off).
 * Runs on the Pay owner role only: the CALLER decides where it runs (`ownerRoleOnly`), this file never starts a timer by itself.
 *
 * Findings (never auto-repaired; money is never touched):
 *  - LINK_NO_INTENT      a link older than the grace period whose payment was never written (crash window). Repair = the product replays the same key. Alert hook `pay_claim_orphan_total`.
 *  - INTENT_PAYER_MISSING a payment of a payer-bound subject type (default PASSPORT_INSTALLMENT) with no payer after the grace period (legacy rows, or a defect). Alert hook `pay_claim_payer_missing_total`.
 *  - LINK_NO_INTENT older than twice its TTL is also CANCELLED, but only with KX_PAY_LINK_RECONCILE_CANCEL=true, by a conditional update that matches nothing if the link was used, cancelled or got a payment meanwhile.
 * Errors are never swallowed: a failed read or write rejects the run (the scheduler must log it and count `pay_link_reconcile_failed_total`; see `runPayLinkReconcile` caller contract).
 */
export const linkReconcileOn = (env: NodeJS.ProcessEnv = process.env) => env.KX_PAY_LINK_RECONCILE === 'true';
export const linkReconcileCancelOn = (env: NodeJS.ProcessEnv = process.env) => env.KX_PAY_LINK_RECONCILE_CANCEL === 'true';
export const MIN_GRACE_MS = 2 * 60_000;
export const DEFAULT_GRACE_MS = 5 * 60_000;
export const DEFAULT_LIMIT = 200;
export const MAX_LIMIT = 500;
export const DEFAULT_LOOKBACK_MS = 45 * 86_400_000;
export const DEFAULT_PAYER_SUBJECT_TYPES = ['PASSPORT_INSTALLMENT'] as const;

type LinkRow = LinkFacts & { product: string | null; organisationId: string; merchantId?: string | null; idempotencyKey: string | null; subjectType: string | null; subjectId: string };
type IntentRow = IntentFacts & { idempotencyKey: string | null; product: string | null; clinicId: string | null; orderRef: string | null; createdAt: Date };
export interface LinkReconcileDb {
  payLinkIssue: {
    findMany(a: { where: Record<string, unknown>; orderBy?: Record<string, string>; take?: number }): Promise<LinkRow[]>;
    updateMany(a: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
  };
  paymentIntent: { findMany(a: { where: Record<string, unknown>; orderBy?: Record<string, string>; take?: number }): Promise<IntentRow[]> };
  auditLog: { create(a: { data: Record<string, unknown> }): Promise<unknown> };
}

export type FindingKind = 'LINK_NO_INTENT' | 'INTENT_PAYER_MISSING';
export interface LinkFinding { kind: FindingKind; product: string; linkId?: string; intentId?: string; subjectType?: string; ageMs: number; recovery: string; cancelled?: boolean }
export interface LinkReconcileResult { ran: boolean; linksChecked: number; intentsChecked: number; findings: LinkFinding[]; cancelled: number; counts: Record<string, number>; metrics: Record<string, number> }
export interface LinkReconcileOptions {
  now?: () => Date; env?: NodeJS.ProcessEnv; graceMs?: number; limit?: number; lookbackMs?: number; payerSubjectTypes?: readonly string[];
  /** Alert hook: called once per finding, every run, so an alert fires until the cause is fixed. A throwing hook rejects the run (an alert path that fails must be seen). */
  onFinding?: (f: LinkFinding) => void | Promise<void>;
}

const ZERO = (ran: boolean): LinkReconcileResult => ({ ran, linksChecked: 0, intentsChecked: 0, findings: [], cancelled: 0, counts: {}, metrics: { pay_claim_orphan_total: 0, pay_claim_payer_missing_total: 0, pay_link_orphan_cancelled_total: 0 } });

export async function runPayLinkReconcile(db: LinkReconcileDb, o: LinkReconcileOptions = {}): Promise<LinkReconcileResult> {
  if (!linkReconcileOn(o.env)) return ZERO(false); // flag off: nothing is read or written
  const out = ZERO(true);
  const now = (o.now ?? (() => new Date()))();
  const grace = Math.max(MIN_GRACE_MS, o.graceMs ?? DEFAULT_GRACE_MS);
  const limit = Math.min(Math.max(1, Math.floor(o.limit ?? DEFAULT_LIMIT)), MAX_LIMIT);
  const cutoff = new Date(now.getTime() - grace);
  const since = new Date(now.getTime() - Math.max(grace * 2, o.lookbackMs ?? DEFAULT_LOOKBACK_MS));
  const cancelOn = linkReconcileCancelOn(o.env);
  const emit = async (f: LinkFinding) => { out.findings.push(f); out.counts[f.product] = (out.counts[f.product] ?? 0) + 1; await o.onFinding?.(f); };

  // 1. links whose payment is missing. Two reads: the links of the window, then every payment of those links in ONE query.
  const links = await db.payLinkIssue.findMany({ where: { createdAt: { lt: cutoff, gte: since }, cancelledAt: null, idempotencyKey: { not: null } }, orderBy: { createdAt: 'desc' }, take: limit });
  out.linksChecked = links.length;
  const keys = links.map((l) => `${l.product}:${l.organisationId}:link:${l.id}`);
  const have = new Set((keys.length ? await db.paymentIntent.findMany({ where: { idempotencyKey: { in: keys } }, take: keys.length }) : []).map((p) => p.idempotencyKey));
  for (const l of links) {
    if (have.has(`${l.product}:${l.organisationId}:link:${l.id}`)) continue;
    if (deriveLinkClaimState(l, null, now) !== 'LINK_NO_INTENT') continue;
    const f: LinkFinding = { kind: 'LINK_NO_INTENT', product: l.product ?? 'unknown', linkId: l.id, subjectType: l.subjectType ?? undefined, ageMs: now.getTime() - l.createdAt.getTime(), recovery: recoveryFor('LINK_NO_INTENT') };
    out.metrics.pay_claim_orphan_total!++;
    const ttl = l.expiresAt.getTime() - l.createdAt.getTime();
    if (cancelOn && !l.usedAt && !l.paymentIntentId && f.ageMs > 2 * ttl) {
      // re-check the payment right before the write; the update itself only matches a still-orphaned, still-open link (a replay that landed meanwhile makes it match nothing)
      const late = await db.paymentIntent.findMany({ where: { idempotencyKey: `${l.product}:${l.organisationId}:link:${l.id}` }, take: 1 });
      if (!late.length) {
        const r = await db.payLinkIssue.updateMany({ where: { id: l.id, cancelledAt: null, usedAt: null, paymentIntentId: null }, data: { cancelledAt: now } });
        if (r.count === 1) { f.cancelled = true; out.cancelled++; out.metrics.pay_link_orphan_cancelled_total!++; await db.auditLog.create({ data: { actor: 'system', action: 'pay.link_orphan_cancelled', resource: 'PayLinkIssue', resourceId: l.id, metadata: { product: f.product, ageMs: f.ageMs, ttlMs: ttl } } }); }
      }
    }
    await emit(f);
  }

  // 2. payer-bound subject types whose payment has no payer
  const types = o.payerSubjectTypes ?? DEFAULT_PAYER_SUBJECT_TYPES;
  const nobody: IntentRow[] = [];
  for (const t of types) nobody.push(...(await db.paymentIntent.findMany({ where: { sub: null, createdAt: { lt: cutoff, gte: since }, orderRef: { startsWith: `${t}:` } }, orderBy: { createdAt: 'desc' }, take: limit })));
  out.intentsChecked = nobody.length;
  for (const p of nobody) {
    out.metrics.pay_claim_payer_missing_total!++;
    await emit({ kind: 'INTENT_PAYER_MISSING', product: p.product ?? 'unknown', intentId: p.id, subjectType: (p.orderRef ?? '').split(':')[0], ageMs: now.getTime() - p.createdAt.getTime(), recovery: 'BLOCK_AND_ALERT' });
  }
  if (out.findings.length) await db.auditLog.create({ data: { actor: 'system', action: 'pay.link_reconcile_report', resource: 'PayLinkIssue', resourceId: 'batch', metadata: { counts: out.counts, metrics: out.metrics, sample: out.findings.slice(0, 20).map((f) => ({ kind: f.kind, id: f.linkId ?? f.intentId, cancelled: !!f.cancelled })) } } });
  return out;
}

/** Prometheus text for the three counters (monotonic per process). The scheduler adds `pay_link_reconcile_failed_total` when `runPayLinkReconcile` rejects. */
export function renderLinkReconcileMetrics(m: Record<string, number>, failed = 0): string {
  const L: string[] = [];
  for (const [k, help] of [['pay_claim_orphan_total', 'Payment links with no payment found by the reconciliation job'], ['pay_claim_payer_missing_total', 'Payer-bound payments with no payer found by the reconciliation job'], ['pay_link_orphan_cancelled_total', 'Orphan links cancelled by the reconciliation job']] as const) L.push(`# HELP kiorly_${k} ${help}`, `# TYPE kiorly_${k} counter`, `kiorly_${k} ${m[k] ?? 0}`);
  L.push('# HELP kiorly_pay_link_reconcile_failed_total Reconciliation runs that failed', '# TYPE kiorly_pay_link_reconcile_failed_total counter', `kiorly_pay_link_reconcile_failed_total ${failed}`);
  return L.join('\n') + '\n';
}

/**
 * Scheduler contract (not started here, W26 owns the orchestrator wiring): call only when the process is the Pay owner role and `payOrchestrationOn()`; every 10 minutes; await the promise and on rejection
 * log it and count `pay_link_reconcile_failed_total`; never `.catch(() => undefined)`.
 */
export const ownerRoleOnly = (env: NodeJS.ProcessEnv = process.env): boolean => { const r = (env.KIORLY_SERVICE_ROLE ?? 'all').trim().toLowerCase(); return r === 'provider' || r === 'all'; };
