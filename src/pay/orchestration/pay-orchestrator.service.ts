import { createHash } from 'node:crypto';
import { payRedirectAllowed } from '../pay-redirect-allowlist';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type { PaymentIntent } from '@kiorly/prisma-client';
import { cfg } from '../../common/config';
import { decryptField, encryptField } from '../../common/crypto';
import { ApiError, badRequest, conflict, notFound } from '../../common/errors';
import { newId } from '../../common/ids';
import { PrismaService } from '../../prisma/prisma.service';
import { OutboxService } from '../../outbox/outbox-public';
import { classifyFailure } from '../failure-class';
import { validateCheckoutAction, type CheckoutAction } from '@kiorly/pay-contract';
import { ProviderError } from '../../common/providers/http';
import type { PspAdapter } from '../psp';
import { PayService } from '../pay.service';
import { PayUnifiedService } from '../pay-unified.service';
import { adapterFor } from './adapter-registry';
import './adapters/kashier'; // registers the Kashier adapter (WS2 step 9)
import { merchantChoice, resolveSettings, selectMerchant } from './control-plane';
import { CONTRACT_PRODUCT, intentStateOf } from './product-events';
import { kiorlyPatientRef } from '../../passport/passport-ref-public';
import { signWebhook } from '@kiorly/contracts';
import { outboundFetch } from '../../common/outbound-http';
import { paySecretResolver } from '../pay-secrets';
import { PayControlPlaneService, type InForce } from './pay-control-plane.service';
import { route, type RouteDecision } from './routing';
import { startedSweeperOn, sweepStartedAttempts } from './pay-started-sweeper';
import { failoverTargets, failoverVerdict } from './pay-failover-gate';
import { lifecycleAllows, CURRENCY_DIGITS, type WalletBrand, type Merchant, type MethodFamily, type PayEnvironment, type PaymentContext, type ProviderOperation } from './types';

/** Who pays for a saved-method operation: a patient by Passport pseudonym, or an organisation (SaaS billing). Neither = the merchant's own organisation. */
export interface PayerRef { kiorlyPatientRef?: string; orgRef?: string }
export interface SubjectEvent { paymentId: string; subjectType: string; subjectId: string; state: string; previousState?: string; amountMinor: number; refundedMinor: number; currency: string; purpose: string; bookingId: string | null; orderRef: string | null; occurredAt: string; disputeState?: string }
export const payOrchestrationOn = (env: NodeJS.ProcessEnv = process.env) => env.KX_PAY_ORCHESTRATION === 'true';
export const payEnvironment = (env: NodeJS.ProcessEnv = process.env): PayEnvironment => (env.KX_PAY_ENVIRONMENT === 'LIVE' || env.KX_PAY_ENVIRONMENT === 'SANDBOX' ? env.KX_PAY_ENVIRONMENT : 'SIMULATED');
/**
 * Mandate section 35: local and test never LIVE; production never SIMULATED or SANDBOX; pilot LIVE only with the explicit pilot switch. The deployment environment is SECRET_ENVIRONMENT
 * (test | pilot | prod, the same value the secret store pins) or, without it, NODE_ENV. Real provider calls additionally need the two-person INTEGRATION_MODES approval.
 */
export function payEnvironmentProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  const mode = payEnvironment(env);
  const where = (env.SECRET_ENVIRONMENT ?? '').trim() || (env.NODE_ENV === 'production' ? 'prod' : 'local');
  if (where === 'prod' && mode !== 'LIVE') return `the production environment runs Kiorly Pay only in LIVE mode (KX_PAY_ENVIRONMENT=${mode})`;
  if (where === 'pilot' && mode === 'LIVE' && env.KX_PAY_PILOT_LIVE !== 'approved') return 'LIVE payments in the pilot need KX_PAY_PILOT_LIVE=approved (founder decision, recorded)';
  if (where !== 'prod' && where !== 'pilot' && mode === 'LIVE') return `LIVE payments are refused in the ${where} environment`;
  return null;
}
/** At most this many provider accounts are tried for one confirmation, and only after failures that prove nothing happened (failover-safe classes). */
export const MAX_ATTEMPTS_PER_CONFIRM = 3;

/** Payment states that still hold a subject-period: a failed, voided or fully refunded payment lets the renewal be tried again. */
const LIVE_PERIOD_STATUSES = ['CREATED', 'PROCESSING', 'UNKNOWN', 'AUTHORIZED', 'CAPTURED', 'PARTIALLY_REFUNDED'] as const;
export interface CreatePaymentInput {
  product: string; tenantRef: string; merchantId?: string; subject: { type: string; id: string; period?: string }; amountMinor: number; currency: string; country?: string;
  captureMode?: 'AUTO' | 'MANUAL'; method?: MethodFamily; brand?: WalletBrand; returnUrl?: string; channel?: PaymentContext['channel']; idempotencyKey: string; requestHash: string;
  /** The payer (Passport subject) the payment belongs to from the start; written in the same insert, never overwritten. */
  sub?: string;
}
export type IntentState = 'REQUIRES_METHOD' | 'REQUIRES_ACTION' | 'PROCESSING' | 'AUTHORIZED' | 'SUCCEEDED' | 'PARTIALLY_REFUNDED' | 'REFUNDED' | 'CANCELED' | 'FAILED' | 'UNKNOWN';


/**
 * Kiorly Pay orchestration core (WS2; mandate sections 9, 14, 15, 32). Flag KX_PAY_ORCHESTRATION (default off): with it off nothing here runs and the legacy PSP path is unchanged.
 *
 * One confirmation = route (hard constraints, then strategy; decision stored) -> attempt row written and COMMITTED -> provider call OUTSIDE any database transaction -> outcome recorded.
 * Failover to the next account happens only when the failure class proves the provider did nothing (breaker open, rate limited, refused before acting). A timeout, a reset connection,
 * a 5xx or an unreadable answer is UNKNOWN: the payment becomes UNKNOWN, no other provider is tried, and only the ORIGINAL provider (status inquiry), its verified webhook or
 * reconciliation resolves it. Captures, voids, refunds and inquiries always use the payment's own provider account, whatever routing says today.
 */
@Injectable()
export class PayOrchestratorService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('pay-orchestrator');
  private timer?: NodeJS.Timeout;
  constructor(private readonly prisma: PrismaService, private readonly pay: PayService, private readonly cp: PayControlPlaneService, private readonly outbox: OutboxService, private readonly unified: PayUnifiedService) {}

  onModuleInit() {
    this.pay.accountAdapters = { forPayment: (p, op) => this.adapterForPayment(p, op), forWebhook: (psp) => this.adapterForWebhook(psp) };
    this.unified.orchestratedLink = (l, sub) => this.payLink(l, sub);
    this.pay.boundIntent = (b) => this.createBoundIntent(b);
    this.outbox.register('kiorly_pay.subject_event', (e) => this.dispatchSubjectEvent(e.payload as SubjectEvent));
    this.outbox.register('kiorly_pay.product_event', (e) => this.deliverProductEvent(e.id, e.payload as { product: string; eventType: string; data: Record<string, unknown> }, (e.payload as { eventType: string }).eventType === 'PaymentRefundStatusChanged' ? 'PaymentRefund' : 'PaymentIntent', e.aggregateId));
    this.pay.onOrderCaptured('ORCHESTRATED', async (e) => { await this.prisma.auditLog.create({ data: { actor: 'system', action: 'pay.orchestrated_captured', resource: 'PaymentIntent', resourceId: e.paymentId, metadata: { amountMinor: e.amountMinor } } }); });
    if (cfg().jobsEnabled) { this.timer = setInterval(() => { if (payOrchestrationOn()) { if (startedSweeperOn()) void sweepStartedAttempts(this.prisma as never).catch(() => undefined); void this.resolveUnknown().catch(() => undefined); } }, 60_000); this.timer.unref(); }
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  /**
   * Signed delivery of a product event (contract envelope; signature = @kiorly/contracts signWebhook with the product's callback secret, resolved through the secret store).
   * No callback configured for the product: nothing is sent (the product reads GET payment-intents/{id}). A non-2xx answer throws, so the outbox retries with back-off.
   */
  private async deliverProductEvent(eventId: string, p: { product: string; eventType: string; data: Record<string, unknown> }, aggregateType: string, aggregateId: string) {
    const { doc } = await this.cp.inForce();
    const cb = (doc.productCallbacks ?? []).find((x) => x.product === p.product);
    if (!cb) return;
    const secret = (await paySecretResolver().resolve(cb.secretRef)).reveal();
    const raw = JSON.stringify({ eventId, type: p.eventType, aggregateType, aggregateId, occurredAt: String(p.data.occurredAt ?? new Date().toISOString()), data: p.data });
    const s = signWebhook({ secret, body: raw, eventType: p.eventType });
    const res = await outboundFetch(cb.url, { method: 'POST', headers: { ...s.headers, 'X-Kiorly-Event-Id': eventId } /* signWebhook already sets Content-Type: a second one merged into 'application/json, application/json' (WS5 Lab finding) */, body: raw, signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw new Error(`product callback ${p.product} answered ${res.status}`);
  }

  // ───────────── adapters per account ─────────────

  private async adapterForPayment(p: { id: string; providerAccountId: string | null }, op: ProviderOperation, cp?: InForce): Promise<PspAdapter | null> {
    if (!p.providerAccountId) return null;
    const { doc } = cp ?? await this.cp.inForce();
    const acct = doc.providerAccounts.find((a) => a.id === p.providerAccountId);
    const prov = acct && doc.providers.find((x) => x.id === acct.providerId);
    if (!acct || !prov) throw conflict('PROVIDER_ACCOUNT_UNKNOWN', `The payment's provider account ${p.providerAccountId} is not in the configuration in force (history keeps it; restore it as RETIRED or DISABLED)`);
    if (!lifecycleAllows(acct.lifecycle, op)) throw conflict('PROVIDER_LIFECYCLE', `Provider account ${acct.id} is ${acct.lifecycle}: ${op} is not allowed`);
    const r = adapterFor(prov, acct);
    if ('problem' in r) throw conflict('ADAPTER_UNAVAILABLE', r.problem);
    return r.adapter;
  }
  private async adapterForWebhook(providerId: string): Promise<PspAdapter | null> {
    const { doc } = await this.cp.inForce();
    const prov = doc.providers.find((p) => p.id === providerId);
    const acct = prov && doc.providerAccounts.find((a) => a.providerId === prov.id && lifecycleAllows(a.lifecycle, 'WEBHOOK'));
    if (!prov || !acct) return null;
    const r = adapterFor(prov, acct);
    return 'adapter' in r ? r.adapter : null;
  }

  // ───────────── merchant resolution ─────────────

  /**
   * The merchant a payment belongs to. Without merchantRef.merchantId and with several ACTIVE merchants, the control plane's merchant-selection rule (or the merchant marked isDefault) decides;
   * when nothing decides, 422 MERCHANT_AMBIGUOUS carries `merchants` (the choices, never provider names) so the product can ask and send merchantRef.merchantId.
   */
  merchantOf(doc: InForce['doc'], i: { product: string; tenantRef: string; merchantId?: string; country?: string }): Merchant {
    const sel = selectMerchant(doc, i);
    if ('choiceRequired' in sel) throw new ApiError(422, 'MERCHANT_AMBIGUOUS', 'This organisation has several merchants for this product and no default applies: choose one from `merchants` and send merchantRef.merchantId', { merchants: sel.candidates.map(merchantChoice), choiceRequired: true });
    const m = 'merchant' in sel ? sel.merchant : undefined;
    if (!m) throw new ApiError(422, 'MERCHANT_NOT_CONFIGURED', 'No payment merchant is configured for this organisation and product');
    if (m.tenantRef !== i.tenantRef || m.product !== i.product) throw new ApiError(403, 'MERCHANT_SCOPE', 'The merchant does not belong to this organisation and product'); // tenant isolation
    if (m.status !== 'ACTIVE') throw new ApiError(422, 'MERCHANT_NOT_ACTIVE', `The merchant is ${m.status}`);
    return m;
  }

  // ───────────── intents ─────────────

  /** Idempotent on (Idempotency-Key): the same key and body returns the same payment; the same key with another body is refused. */
  async create(i: CreatePaymentInput): Promise<PaymentIntent> {
    if (!payOrchestrationOn()) throw new ApiError(404, 'FEATURE_DISABLED', 'Kiorly Pay orchestration is not enabled');
    if (!Number.isSafeInteger(i.amountMinor) || i.amountMinor <= 0) throw badRequest('INVALID_AMOUNT', 'amountMinor must be a positive whole number of minor units');
    if (!(i.currency in CURRENCY_DIGITS)) throw badRequest('UNSUPPORTED_CURRENCY', 'Unsupported ISO 4217 currency');
    const prior = await this.prisma.paymentIntent.findUnique({ where: { idempotencyKey: `${i.product}:${i.tenantRef}:${i.idempotencyKey}` } });
    if (prior) { if (prior.requestHash !== i.requestHash) throw conflict('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used for a different request'); return prior; }
    const cp = await this.cp.inForce();
    const m = this.merchantOf(cp.doc, i);
    const id = newId('pay');
    try {
      const data = { id, clinicId: i.tenantRef, merchantId: m.id, operatingModel: m.operatingModel, product: i.product, productRef: `${i.subject.type}:${i.subject.id}`.slice(0, 200), amountMinor: i.amountMinor, currency: i.currency, psp: 'unrouted', purpose: 'ORCHESTRATED', orderRef: `${i.subject.type}:${i.subject.id}`.slice(0, 200), captureMode: i.captureMode ?? 'AUTO', method: i.method ?? null, configVersion: cp.version, idempotencyKey: `${i.product}:${i.tenantRef}:${i.idempotencyKey}`, requestHash: i.requestHash, status: 'CREATED', ...(i.sub ? { sub: i.sub } : {}) };
      if (i.subject.period) {
        // W473 (R074): one payment per subject and period. The same subject, organisation, product and period answers the FIRST live payment whatever the Idempotency-Key; the whole check-and-insert runs under one advisory lock of that period, so concurrent renewals create one payment.
        // No schema change: the payment's own unique key carries the period (`<product>:<org>:period:<type>:<id>:<period>#<payment id>`), the lookup is a prefix match on it. The client key of a period request is not stored: replays resolve through the period.
        const productRef = data.productRef; const period = i.subject.period;
        const keyPrefix = `${i.product}:${i.tenantRef}:period:${i.subject.type}:${i.subject.id}:${period}#`;
        const r = await this.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`orch-subject-period:${i.product}:${i.tenantRef}:${productRef}:${period}`}))`;
          const first = await tx.paymentIntent.findFirst({ where: { product: i.product, clinicId: i.tenantRef, productRef, idempotencyKey: { startsWith: keyPrefix }, status: { in: [...LIVE_PERIOD_STATUSES] } }, orderBy: { createdAt: 'asc' } });
          if (first) {
            if (first.amountMinor !== i.amountMinor || first.currency !== i.currency) throw conflict('SUBJECT_PERIOD_CONFLICT', 'A payment for this subject and period already exists with another amount or currency');
            return { p: first, created: false };
          }
          return { p: await tx.paymentIntent.create({ data: { ...data, idempotencyKey: `${keyPrefix}${id}` } }), created: true };
        });
        return r.created && i.method ? this.confirm(r.p.id, { method: i.method, brand: i.brand, channel: i.channel, country: i.country, tenantRef: i.tenantRef, product: i.product }) : r.p;
      }
      const p = await this.prisma.paymentIntent.create({ data });
      return i.method ? this.confirm(p.id, { method: i.method, brand: i.brand, channel: i.channel, country: i.country, tenantRef: i.tenantRef, product: i.product }) : p;
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') return this.create(i); // a concurrent request with the same key won the race: answer with its payment
      throw e;
    }
  }

  async get(id: string, scope: { tenantRef: string; product: string }) {
    const p = await this.prisma.paymentIntent.findUnique({ where: { id }, include: { attempts: { orderBy: { seq: 'asc' } }, refunds: true } });
    if (!p || !p.product || !p.idempotencyKey || p.clinicId !== scope.tenantRef || p.product !== scope.product) throw notFound('PAYMENT_NOT_FOUND', 'Unknown payment'); // never reveal another tenant's payment
    return p;
  }

  /** Route and call the provider. Safe to repeat: an intent that already has a live session, an in-flight or an unknown attempt is answered as it is, never sent again. */
  async confirm(id: string, o: { method: MethodFamily; brand?: WalletBrand; channel?: PaymentContext['channel']; country?: string; tenantRef: string; product: string; forceAccountId?: string }): Promise<PaymentIntent> {
    if (o.brand && o.method !== 'wallet') throw badRequest('BRAND_NEEDS_WALLET', 'A wallet brand (Apple Pay, Google Pay, ...) is sent with method wallet');
    const lockKey = `orch-confirm:${id}`;
    const claimed = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
      const p = await tx.paymentIntent.findUnique({ where: { id } });
      if (!p || !p.product || !p.idempotencyKey || p.clinicId !== o.tenantRef || p.product !== o.product) throw notFound('PAYMENT_NOT_FOUND', 'Unknown payment');
      if (p.status !== 'CREATED' || p.pspRef) return { p, go: false };
      if (await tx.paymentAttempt.count({ where: { paymentId: id, state: { in: ['STARTED', 'PENDING', 'UNKNOWN'] } } })) return { p, go: false };
      const q = await tx.paymentIntent.update({ where: { id }, data: { status: 'PROCESSING', method: o.method } });
      return { p: q, go: true };
    });
    if (!claimed.go) return claimed.p;
    const p = claimed.p;
    const cp = await this.cp.inForce();
    const m = this.merchantOf(cp.doc, { product: p.product!, tenantRef: p.clinicId, merchantId: p.merchantId ?? undefined });
    const ctx: PaymentContext = { product: p.product!, tenantRef: p.clinicId, merchantId: m.id, country: o.country ?? m.country, currency: p.currency, amountMinor: p.amountMinor, method: o.method, environment: this.environment(), channel: o.channel, bucketKey: p.id, capability: 'HOSTED_CHECKOUT', ...(o.brand ? { brand: o.brand } : {}) };
    const merchantAccountIds = new Set(m.accounts.filter((a) => a.status === 'ACTIVE' && (!a.methods || a.methods.includes(o.method))).map((a) => a.providerAccountId));
    const exclude = new Set<string>(); const tried = new Set<string>();
    const suspended = await this.cp.suspendedTargets();
    const blocked = new Map<string, string>();
    for (const a of cp.doc.providerAccounts) { const prov = cp.doc.providers.find((x) => x.id === a.providerId); const r = prov ? adapterFor(prov, a) : { problem: 'PROVIDER_MISSING' }; if ('problem' in r) blocked.set(a.id, r.problem); }
    for (let n = 1; n <= MAX_ATTEMPTS_PER_CONFIRM; n++) {
      const d = route({ doc: cp.doc, configVersion: cp.version, ctx, suspended, merchantAccountIds, merchantPreference: m.accounts.map((a) => a.providerAccountId), exclude, blocked, stats: await this.stats(), forceAccountId: o.forceAccountId });
      const decisionId = await this.storeDecision(p.id, 'LIVE', d, ctx);
      if (!d.chosen) {
        await this.prisma.paymentIntent.update({ where: { id: p.id }, data: { status: n === 1 ? 'CREATED' : 'FAILED' } });
        if (n > 1) await this.pay.queueProductEvent(this.prisma, p.id, 'PROCESSING');
        if (n === 1) throw new ApiError(422, 'NO_ELIGIBLE_PROVIDER', 'No payment provider is available for this payment', { decisionId, reasons: d.candidates.map((c) => ({ reasons: c.reasons })) }); // safe rejection: nothing was sent (scenario G); reasons without account names
        return this.prisma.paymentIntent.findUniqueOrThrow({ where: { id: p.id } });
      }
      const acct = cp.doc.providerAccounts.find((a) => a.id === d.chosen)!; const prov = cp.doc.providers.find((x) => x.id === acct.providerId)!;
      if (n > 1) { // the payment-level guard reads the history from the database: an in-flight, UNKNOWN or may-have-charged attempt, or an unapproved pair, stops the move
        const gv = failoverVerdict(cp.doc.failoverPolicy, await this.prisma.paymentAttempt.findMany({ where: { paymentId: p.id }, orderBy: { seq: 'asc' } }) as never, acct.id, { country: ctx.country, method: o.method });
        if (gv.kind !== 'ALLOW_NEW_ATTEMPT') { this.log.warn(`failover refused payment=${p.id} to=${acct.id} reason=${gv.reason}`); await this.prisma.paymentIntent.update({ where: { id: p.id }, data: { status: gv.kind === 'RECONCILE' ? 'UNKNOWN' : 'FAILED' } }); return this.prisma.paymentIntent.findUniqueOrThrow({ where: { id: p.id } }); }
      }
      const seq = (await this.prisma.paymentAttempt.count({ where: { paymentId: p.id } })) + 1;
      const att = await this.prisma.paymentAttempt.create({ data: { id: newId('pat'), paymentId: p.id, seq, operation: 'CREATE_SESSION', providerId: prov.id, providerAccountId: acct.id, adapterVersion: prov.adapterVersion, merchantId: m.id, configVersion: cp.version, routingDecisionId: decisionId, environment: acct.environment, amountMinor: p.amountMinor, currency: p.currency, idempotencyKey: `${p.id}:session:${seq}` } });
      const adapter = (adapterFor(prov, acct) as { adapter: PspAdapter }).adapter;
      try {
        const settings = resolvedCaptureSettings(cp, ctx, acct.id, p.captureMode);
        const co = await adapter.createCheckout({ paymentId: p.id, amountMinor: p.amountMinor, currency: p.currency, captureMode: settings.captureMode, threeDsMode: settings.threeDsMode, decimals: CURRENCY_DIGITS[p.currency], rail: o.method === 'wallet' ? 'wallet' : 'card', ...(o.brand ? { method: o.brand } : {}), channel: o.channel, methodFamily: o.method });
        // mandate section 24: the adapter's standard action, else a QR of our hosted page for the qr family, else a redirect; validated against the contract before it is stored
        const action: CheckoutAction = co.action ?? (o.method === 'qr' ? { type: 'qr', kind: 'LINK', content: co.checkoutUrl } : { type: 'redirect', url: co.checkoutUrl });
        const actionProblems = validateCheckoutAction(action);
        if (actionProblems.length) throw new ProviderError('BAD_RESPONSE', false, undefined, 1, `INVALID_ACTION:${actionProblems[0]}`.slice(0, 80));
        // Kiorly Pay threat 5: the payer is only sent to a trusted host (PAY_REDIRECT_HOSTS or our own hosted page; strict in production); a provider answering with another host is a bad response, not a checkout
        const leaves = action.type === 'redirect' ? action.url : co.checkoutUrl;
        if (leaves && !payRedirectAllowed(leaves)) throw new ProviderError('BAD_RESPONSE', false, undefined, 1, 'REDIRECT_HOST_NOT_ALLOWED');
        await this.prisma.$transaction([
          this.prisma.paymentAttempt.update({ where: { id: att.id }, data: { state: 'SUCCEEDED', providerRef: co.pspRef, finishedAt: new Date() } }),
          this.prisma.paymentIntent.update({ where: { id: p.id }, data: { status: 'CREATED', psp: prov.adapter === 'synthetic' ? prov.id : prov.adapter, providerAccountId: acct.id, pspRef: co.pspRef, checkoutUrl: co.checkoutUrl, nextAction: action as never, configVersion: cp.version, pspMode: acct.environment.toLowerCase() } }),
        ]);
        await this.pay.queueProductEvent(this.prisma, p.id, 'PROCESSING');
        return this.prisma.paymentIntent.findUniqueOrThrow({ where: { id: p.id } });
      } catch (e) {
        const v = classifyFailure(e);
        if (v.providerMayHaveActed) {
          // UNKNOWN: the provider may hold a session (or more): no other provider, no blind retry. The payment's provider account is fixed so inquiry and webhooks resolve it.
          await this.prisma.$transaction([
            this.prisma.paymentAttempt.update({ where: { id: att.id }, data: { state: 'UNKNOWN', failureClass: v.failureClass, failureCode: v.code } }),
            this.prisma.paymentIntent.update({ where: { id: p.id }, data: { status: 'UNKNOWN', psp: prov.adapter === 'synthetic' ? prov.id : prov.adapter, providerAccountId: acct.id } }),
          ]);
          await this.pay.queueProductEvent(this.prisma, p.id, 'PROCESSING', undefined, v.failureClass);
          this.log.warn(`unknown outcome payment=${p.id} account=${acct.id} code=${v.code}`);
          return this.prisma.paymentIntent.findUniqueOrThrow({ where: { id: p.id } });
        }
        await this.prisma.paymentAttempt.update({ where: { id: att.id }, data: { state: 'FAILED', failureClass: v.failureClass, failureCode: v.code, finishedAt: new Date() } });
        // W65: the classifier says RETRYABLE never fails over BY DEFAULT (#99); an approved pair that lists RETRYABLE may still opt in, so that class alone goes on to the policy check below (it yields no target without such a pair).
        if (!v.failoverAllowed && v.failureClass !== 'RETRYABLE') { await this.prisma.paymentIntent.update({ where: { id: p.id }, data: { status: 'FAILED' } }); await this.pay.queueProductEvent(this.prisma, p.id, 'PROCESSING', undefined, v.failureClass); return this.prisma.paymentIntent.findUniqueOrThrow({ where: { id: p.id } }); }
        // W65: nothing happened at this provider, but another one is tried ONLY through an approved failover pair (default: none). Every other account is excluded from routing.
        tried.add(acct.id);
        const targets = failoverTargets(cp.doc.failoverPolicy, acct.id, { country: ctx.country, method: o.method }, v.failureClass, [...tried]);
        if (!targets.length) { await this.prisma.paymentIntent.update({ where: { id: p.id }, data: { status: 'FAILED' } }); await this.pay.queueProductEvent(this.prisma, p.id, 'PROCESSING', undefined, v.failureClass); return this.prisma.paymentIntent.findUniqueOrThrow({ where: { id: p.id } }); }
        for (const a of cp.doc.providerAccounts) if (!targets.includes(a.id)) exclude.add(a.id);
      }
    }
    await this.prisma.paymentIntent.update({ where: { id: p.id }, data: { status: 'FAILED' } });
    await this.pay.queueProductEvent(this.prisma, p.id, 'PROCESSING');
    return this.prisma.paymentIntent.findUniqueOrThrow({ where: { id: p.id } });
  }

  /**
   * Resolve UNKNOWN attempts by asking the ORIGINAL provider account (never another one). PENDING at the provider: the session exists, the payer can still pay (CREATED). CAPTURED or
   * AUTHORIZED: applied through the same idempotent event path as a webhook. FAILED: definitively nothing happened. Still unknown: left UNKNOWN; after 24 h it is escalated (audit) for
   * reconciliation, and never failed over.
   */
  async resolveUnknown(limit = 50): Promise<{ checked: number; resolved: number; escalated: number }> {
    const rows = await this.prisma.paymentAttempt.findMany({ where: { state: 'UNKNOWN' }, orderBy: { startedAt: 'asc' }, take: limit, include: { payment: true } });
    const cp = await this.cp.inForce();
    const out = { checked: 0, resolved: 0, escalated: 0 };
    for (const a of rows) {
      out.checked++;
      let st: Awaited<ReturnType<NonNullable<PspAdapter['status']>>> | null = null;
      try { const ad = await this.adapterForPayment({ id: a.paymentId, providerAccountId: a.providerAccountId }, 'INQUIRY', cp); st = ad?.status ? await ad.status({ pspRef: a.providerRef ?? a.payment.pspRef ?? '', paymentId: a.paymentId }) : null; } catch { st = null; }
      if (st && st.state !== 'UNKNOWN') {
        const ref = st.pspRef ?? a.providerRef ?? null;
        if (st.state === 'FAILED') {
          await this.prisma.$transaction([
            this.prisma.paymentAttempt.update({ where: { id: a.id }, data: { state: 'FAILED', resolvedBy: 'INQUIRY', finishedAt: new Date() } }),
            this.prisma.paymentIntent.updateMany({ where: { id: a.paymentId, status: 'UNKNOWN' }, data: { status: 'FAILED' } }),
          ]);
          await this.pay.queueProductEvent(this.prisma, a.paymentId, 'UNKNOWN');
        } else {
          await this.prisma.$transaction([
            this.prisma.paymentAttempt.update({ where: { id: a.id }, data: { state: 'SUCCEEDED', resolvedBy: 'INQUIRY', providerRef: ref, finishedAt: new Date() } }),
            this.prisma.paymentIntent.updateMany({ where: { id: a.paymentId, status: 'UNKNOWN' }, data: { status: 'CREATED', ...(ref && !a.payment.pspRef ? { pspRef: ref } : {}) } }),
          ]);
          await this.pay.queueProductEvent(this.prisma, a.paymentId, 'UNKNOWN');
          if (st.state === 'CAPTURED' || st.state === 'AUTHORIZED') await this.pay.pollOne(a.paymentId).catch(() => undefined); // same idempotent path as a webhook
        }
        out.resolved++;
      } else if (Date.now() - a.startedAt.getTime() > 24 * 3600_000) {
        const already = await this.prisma.auditLog.count({ where: { action: 'pay.unknown_outcome_escalated', resourceId: a.id } });
        if (!already) { await this.prisma.auditLog.create({ data: { actor: 'system', action: 'pay.unknown_outcome_escalated', resource: 'PaymentAttempt', resourceId: a.id, metadata: { paymentId: a.paymentId, providerAccountId: a.providerAccountId } } }); out.escalated++; }
      }
    }
    return out;
  }

  // ───────────── Kiorly marketplace payments that keep their legacy purpose (close-platform, WS5) ─────────────

  /**
   * A booking deposit, nurse home deposit, pharmacy or lab order created by the EXISTING PayService code (rewards, sponsored and corporate reservations, purpose, booking and order
   * refs: unchanged) whose provider step is orchestrated: merchant (product `kiorly`, tenantRef = the clinic or partner org, MARKETPLACE), routing, attempts, UNKNOWN handling and the
   * checkout action. Capture, refund, release, payout, rewards and refund-to-credit then follow today's purpose path, so the accounting is exactly the legacy accounting.
   * Returns null when no marketplace merchant is configured for the org (the caller keeps the legacy PSP path: a partial rollout is safe).
   */
  async createBoundIntent(b: { purpose: 'DEPOSIT' | 'PHARMACY' | 'LAB'; bookingId?: string; orderRef?: string; sub?: string | null; clinicId: string; amountMinor: number; currency: string; rewardMinor?: number; sponsoredMinor?: number; corporateMinor?: number; subjectType: string; subjectId: string; method?: MethodFamily; channel?: PaymentContext['channel'] }): Promise<PaymentIntent | null> {
    if (!payOrchestrationOn()) return null;
    const cp = await this.cp.inForce();
    const m = cp.doc.merchants.find((x) => x.tenantRef === b.clinicId && x.product === 'kiorly' && x.operatingModel === 'MARKETPLACE' && x.status === 'ACTIVE');
    if (!m) return null;
    const scope = b.bookingId ? `booking:${b.bookingId}` : `order:${b.purpose}:${b.orderRef}`;
    const n = await this.prisma.paymentIntent.count({ where: b.bookingId ? { bookingId: b.bookingId } : { orderRef: b.orderRef, purpose: b.purpose } });
    const key = `kiorly:${b.clinicId}:${scope}:${n + 1}`;
    try {
      await this.prisma.paymentIntent.create({ data: { id: newId('pay'), clinicId: b.clinicId, bookingId: b.bookingId ?? null, orderRef: b.orderRef ?? null, purpose: b.purpose, sub: b.sub ?? null, merchantId: m.id, operatingModel: 'MARKETPLACE', product: 'kiorly', productRef: `${b.subjectType}:${b.subjectId}`.slice(0, 200), amountMinor: b.amountMinor, currency: b.currency, psp: 'unrouted', captureMode: 'AUTO', method: b.method ?? 'card', configVersion: cp.version, idempotencyKey: key, requestHash: scope, rewardMinor: b.rewardMinor ?? 0, sponsoredMinor: b.sponsoredMinor ?? 0, corporateMinor: b.corporateMinor ?? 0, status: 'CREATED' } });
    } catch (e) { if ((e as { code?: string }).code !== 'P2002') throw e; } // a concurrent checkout of the same booking or order won: use its payment
    const p = await this.prisma.paymentIntent.findUniqueOrThrow({ where: { idempotencyKey: key } });
    return this.confirm(p.id, { method: (b.method ?? 'card') as MethodFamily, channel: b.channel, tenantRef: b.clinicId, product: 'kiorly' });
  }

  private readonly subjectHandlers = new Map<string, Array<(e: SubjectEvent) => Promise<void>>>();
  /**
   * Fulfilment hook (close-platform): called for every state change of an orchestrated payment whose subject type matches, from the same idempotent outbox path as product events
   * (once per payment and state, retried on failure). A late success after a failure arrives as state SUCCEEDED with previousState FAILED; the product decides what an expired
   * reservation means (refund, rebook). Legacy fulfilment (booking and order handlers) keeps running for purpose-bound payments; this is additional.
   */
  onSubjectEvent(subjectType: string, fn: (e: SubjectEvent) => Promise<void>) { this.subjectHandlers.set(subjectType, [...(this.subjectHandlers.get(subjectType) ?? []), fn]); }
  private async dispatchSubjectEvent(e: SubjectEvent) { for (const fn of this.subjectHandlers.get(e.subjectType) ?? []) await fn(e); }

  // ───────────── payment links through the product API ─────────────

  /**
   * Issue a signed, expiring, amount-locked, single-use link (the existing link engine) that is paid as an orchestrated payment. Idempotent on the caller's key.
   * AH-C1 PR-1 (additive): `payer` binds the payment to that Passport subject in the same insert (never overwritten; a replay with another payer is 409 IDEMPOTENCY_KEY_REUSED);
   * `exclusive` refuses (409 LINK_PAYER_CONFLICT when the open payment belongs to another payer, else LINK_SUBJECT_BUSY) while another open link or payment exists for the same subject.
   * The whole issue runs under one advisory lock (the subject for `exclusive`, the key otherwise), so two concurrent identical requests answer with one link and one payment.
   */
  async createPaymentLink(i: { product: string; tenantRef: string; merchantId?: string; subject: { type: string; id: string }; amountMinor: number; currency: string; method?: MethodFamily; ttlSec?: number; idempotencyKey: string; payer?: { sub: string }; exclusive?: boolean }) {
    if (!payOrchestrationOn()) throw new ApiError(404, 'FEATURE_DISABLED', 'Kiorly Pay orchestration is not enabled');
    if (!Number.isSafeInteger(i.amountMinor) || i.amountMinor <= 0) throw badRequest('INVALID_AMOUNT', 'amountMinor must be a positive whole number of minor units');
    if (!(i.currency in CURRENCY_DIGITS)) throw badRequest('UNSUPPORTED_CURRENCY', 'Unsupported ISO 4217 currency');
    if (i.payer !== undefined && !(typeof i.payer?.sub === 'string' && i.payer.sub.length > 0 && i.payer.sub.length <= 200)) throw badRequest('INVALID_PAYER', 'payer.sub is a non-empty subject id');
    const key = `${i.product}:${i.tenantRef}:link:${i.idempotencyKey}`;
    const lockKey = i.exclusive ? `pay-link-subject:${i.product}:${i.tenantRef}:${i.subject.type}:${i.subject.id}` : `pay-link-key:${key}`;
    // In this process the requests of one key go one at a time BEFORE any database connection is taken: the advisory lock below holds one pooled connection while the work runs on another, so N concurrent
    // identical requests that each held a connection waiting for the lock would exhaust the pool and starve the holder (found by the provider's 20-way real-Postgres test). The database lock still serialises other processes.
    return this.inProcessSerial(lockKey, () => this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;
      return this.issueLink(i, key);
    }, { maxWait: 15_000, timeout: 30_000 }));
  }
  private readonly serialTails = new Map<string, Promise<void>>();
  private async inProcessSerial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.serialTails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => { release = r; });
    const tail = prev.then(() => mine);
    this.serialTails.set(key, tail);
    await prev;
    try { return await fn(); } finally { release(); if (this.serialTails.get(key) === tail) this.serialTails.delete(key); }
  }
  private async issueLink(i: Parameters<PayOrchestratorService['createPaymentLink']>[0], key: string) {
    const prior = await this.prisma.payLinkIssue.findUnique({ where: { idempotencyKey: key } });
    if (prior) return this.replayedLink(prior, i);
    if (i.exclusive) await this.assertSubjectFree(i);
    const m = this.merchantOf((await this.cp.inForce()).doc, { product: i.product, tenantRef: i.tenantRef, merchantId: i.merchantId });
    const ttl = Math.min(Math.max(i.ttlSec ?? 7 * 86400, 300), 30 * 86400);
    const out = await this.unified.createLink({ context: 'OTHER', subjectId: i.subject.id, organisationId: i.tenantRef, amountMinor: i.amountMinor, currency: i.currency, rail: i.method === 'wallet' ? 'wallet' : 'card', ttlSec: ttl, actor: `product:${i.product}` });
    try {
      await this.prisma.payLinkIssue.update({ where: { id: out.id }, data: { product: i.product, merchantId: m.id, method: i.method ?? null, subjectType: i.subject.type, idempotencyKey: key, tokenEnc: encryptField(out.token), payerSub: i.payer?.sub ?? null } }); // the payer is written by the same update that claims the key: the link never exists keyed but unbound
    } catch (e) {
      if ((e as { code?: string }).code !== 'P2002') throw e;
      await this.unified.cancelLink(out.id, `product:${i.product}`).catch(() => undefined); // a concurrent request with this key won: ours is never handed out
      const winner = await this.prisma.payLinkIssue.findUnique({ where: { idempotencyKey: key } });
      if (!winner) throw e;
      return this.replayedLink(winner, i);
    }
    // the link's payment exists from the start (REQUIRES_METHOD), so a product can match every callback to an intent it knows (WS5 Radiology finding); the payer confirms THIS intent
    const intent = await this.linkIntent(out.id, i, m.id);
    if (i.payer) await this.audit(`product:${i.product}`, 'pay.link_payer_bound', out.id, { product: i.product, tenantRef: i.tenantRef, subjectType: i.subject.type, payer: PayOrchestratorService.payerRef(i.payer.sub) });
    return { id: out.id, url: out.url, qr: out.qr, expiresAt: out.expiresAt, status: 'ACTIVE', amount: { amountMinor: i.amountMinor, currency: i.currency }, subject: i.subject, intentId: intent.id, paymentId: null, payer: i.payer ? { sub: i.payer.sub, state: 'BOUND' as const } : null, replayed: false };
  }
  /** The key was used before: answer with that link. A link whose payment was never written (a crash between the two inserts) gets its payment now, under the same key, so a retry completes the work and never issues a second link. */
  private async replayedLink(prior: { id: string; merchantId: string | null; tokenEnc: string | null; payerSub?: string | null }, i: Parameters<PayOrchestratorService['createPaymentLink']>[0]) {
    // The link remembers who it was issued for: another subject (or none) asking with this key is refused BEFORE anything is created or read back. A link from before the column (null) is bound once, by a guarded update, after its payment accepted that payer.
    if (prior.payerSub && prior.payerSub !== i.payer?.sub) throw conflict('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used for another payer');
    const intent = await this.linkIntent(prior.id, i, prior.merchantId ?? undefined);
    if (!prior.payerSub && i.payer) { // only after the payment accepted this payer, so a refused request never leaves the link bound to it
      const bound = await this.prisma.payLinkIssue.updateMany({ where: { id: prior.id, payerSub: null }, data: { payerSub: i.payer.sub } });
      if (!bound.count) { // another request bound it first: re-read, never overwrite
        const now = await this.prisma.payLinkIssue.findUnique({ where: { id: prior.id } });
        if (now?.payerSub && now.payerSub !== i.payer.sub) throw conflict('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used for another payer');
      }
    }
    const view = await this.linkView(prior.id, { tenantRef: i.tenantRef, product: i.product });
    return { ...view, intentId: intent.id, url: prior.tokenEnc ? `${cfg().webBaseUrl}/pay/l/${decryptField(prior.tokenEnc)}` : null, payer: i.payer ? { sub: i.payer.sub, state: 'BOUND' as const } : null, replayed: true };
  }
  /** The payment of one link (idempotent on the link id). With a payer it carries that subject from the insert; an existing payment without one is bound by one guarded update; another subject is never overwritten. */
  private async linkIntent(linkId: string, i: Parameters<PayOrchestratorService['createPaymentLink']>[0], merchantId?: string) {
    let intent = await this.create({ product: i.product, tenantRef: i.tenantRef, merchantId, subject: i.subject, amountMinor: i.amountMinor, currency: i.currency, idempotencyKey: `link:${linkId}`, requestHash: `link:${linkId}`, ...(i.payer ? { sub: i.payer.sub } : {}) });
    if (i.payer && !intent.sub) {
      await this.prisma.paymentIntent.updateMany({ where: { id: intent.id, sub: null }, data: { sub: i.payer.sub } });
      intent = await this.prisma.paymentIntent.findUniqueOrThrow({ where: { id: intent.id } });
    }
    if (i.payer && intent.sub !== i.payer.sub) throw conflict('IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was used for another payer');
    return intent;
  }
  /** A short one-way reference of a payer for the audit trail: the subject itself is never written to a log. */
  private static payerRef(sub: string) { return createHash('sha256').update(sub).digest('hex').slice(0, 16); }
  private async audit(actor: string, action: string, resourceId: string, metadata: Record<string, unknown>) {
    await this.prisma.auditLog.create({ data: { actor, action, resource: 'PayLinkIssue', resourceId, metadata: metadata as never } });
  }
  /** `exclusive`: another link for the subject is open when it can still be paid (not cancelled, not expired, unused) or was used and its payment is not final. */
  private async assertSubjectFree(i: Parameters<PayOrchestratorService['createPaymentLink']>[0]) {
    const links = await this.prisma.payLinkIssue.findMany({ where: { product: i.product, organisationId: i.tenantRef, subjectType: i.subject.type, subjectId: i.subject.id, cancelledAt: null }, take: 50 });
    const now = new Date();
    for (const l of links) {
      const intent = await this.prisma.paymentIntent.findUnique({ where: { idempotencyKey: `${i.product}:${i.tenantRef}:link:${l.id}` } });
      const finished = !!intent && ['CAPTURED', 'REFUNDED', 'PARTIALLY_REFUNDED', 'FAILED', 'CANCELED', 'CANCELLED'].includes(intent.status); // a finished charge frees the subject even if its link was never marked used
      const open = !finished && (l.paymentIntentId ? !!intent : l.expiresAt > now);
      if (!open) continue;
      const holder = l.payerSub ?? intent?.sub ?? null; // the link's own payer first (it exists even when the payment row is not written yet), else the payment's
      if (holder && holder !== i.payer?.sub) {
        await this.audit(`product:${i.product}`, 'pay.link_payer_conflict', l.id, { product: i.product, tenantRef: i.tenantRef, subjectType: i.subject.type, requested: i.payer ? PayOrchestratorService.payerRef(i.payer.sub) : null });
        throw conflict('LINK_PAYER_CONFLICT', 'An open payment for this subject belongs to another payer');
      }
      throw conflict('LINK_SUBJECT_BUSY', 'Another payment for this subject is still open');
    }
  }
  async linkView(id: string, scope: { tenantRef: string; product: string }) {
    const row = await this.prisma.payLinkIssue.findUnique({ where: { id } });
    if (!row || row.product !== scope.product || row.organisationId !== scope.tenantRef) throw notFound('LINK_NOT_FOUND', 'Unknown payment link'); // never another tenant's link
    const status = row.cancelledAt ? 'CANCELLED' : row.paymentIntentId ? 'USED' : row.expiresAt < new Date() ? 'EXPIRED' : 'ACTIVE';
    const intent = await this.prisma.paymentIntent.findUnique({ where: { idempotencyKey: `${scope.product}:${scope.tenantRef}:link:${row.id}` }, select: { id: true } });
    return { id: row.id, status, expiresAt: row.expiresAt.toISOString(), amount: { amountMinor: row.amountMinor, currency: row.currency }, subject: { type: row.subjectType, id: row.subjectId }, intentId: intent?.id ?? null, paymentId: row.paymentIntentId };
  }
  async cancelPaymentLink(id: string, scope: { tenantRef: string; product: string }) {
    await this.linkView(id, scope);
    await this.unified.cancelLink(id, `product:${scope.product}`);
    return this.linkView(id, scope);
  }
  /** The payer opened the link (GET /pay/l/:token then checkout): one orchestrated payment per link (idempotent on the link id), routed and confirmed like any other. */
  private async payLink(l: { id: string; product: string; organisationId: string; merchantId: string | null; subjectType: string | null; subjectId: string; amountMinor: number; currency: string; method: string | null }, sub?: string) {
    let p = await this.create({ product: l.product, tenantRef: l.organisationId, merchantId: l.merchantId ?? undefined, subject: { type: l.subjectType ?? 'link', id: l.subjectId }, amountMinor: l.amountMinor, currency: l.currency, idempotencyKey: `link:${l.id}`, requestHash: `link:${l.id}` });
    if (p.status === 'CREATED' && !p.pspRef) p = await this.confirm(p.id, { method: (l.method ?? 'card') as MethodFamily, tenantRef: l.organisationId, product: l.product });
    if (sub && !p.sub) await this.prisma.paymentIntent.updateMany({ where: { id: p.id, sub: null }, data: { sub, payLinkToken: null } }); // guarded: a payer who bound the payment first is never overwritten
    return { paymentId: p.id, checkoutUrl: p.checkoutUrl, status: PayOrchestratorService.stateOf(p), nextAction: PayOrchestratorService.nextAction(p) };
  }

  // ───────────── saved methods (G4, orchestration side) ─────────────

  /** Record a provider token the provider returned after a tokenisation (never a PAN or CVV). MIT needs recorded consent (also a database CHECK). */
  async registerToken(i: { ownerKind: 'PATIENT' | 'ORGANISATION'; ownerRef: string; dependantId?: string | null; merchantId?: string | null; providerAccountId: string; providerTokenRef: string; brand?: string; last4?: string; expMonth?: number; expYear?: number; mitConsentRef?: string }) {
    const { doc } = await this.cp.inForce();
    if (!doc.providerAccounts.some((a) => a.id === i.providerAccountId)) throw badRequest('PROVIDER_ACCOUNT_UNKNOWN', 'Unknown provider account');
    if (i.last4 !== undefined && !/^\d{4}$/.test(i.last4)) throw badRequest('INVALID_LAST4', 'last4 is four digits');
    return this.prisma.paymentMethodToken.upsert({
      where: { providerAccountId_providerTokenRef: { providerAccountId: i.providerAccountId, providerTokenRef: i.providerTokenRef } },
      create: { id: newId('pmt'), ownerKind: i.ownerKind, ownerRef: i.ownerRef, dependantId: i.dependantId ?? null, merchantId: i.merchantId ?? null, providerAccountId: i.providerAccountId, providerTokenRef: i.providerTokenRef, brand: i.brand, last4: i.last4, expMonth: i.expMonth, expYear: i.expYear, mitAllowed: !!i.mitConsentRef, consentRef: i.mitConsentRef, consentAt: i.mitConsentRef ? new Date() : null },
      update: {},
    });
  }
  /**
   * Who pays (mandate section 21 + Passport): a PATIENT token belongs to the Passport subject (`sub`). A product never sends a person's identity; it sends the per-provider Passport
   * pseudonym it already holds (`kiorlyPatientRef`, issued when the patient shared their Passport with that provider). A token is visible to the product only when that pseudonym
   * matches AND the patient's Passport share grant with this provider is still active (revoking the grant hides the token at once). No customer = the organisation's own tokens.
   */
  async payerTokens(scope: { product: string; tenantRef: string }, customer?: PayerRef, onlyActive = true) {
    if (!customer || customer.orgRef) { // an organisation pays: itself (no customer), or another organisation billed by this merchant (SaaS, model C: Kiorly bills a lab or pharmacy)
      const { doc } = await this.cp.inForce();
      const ms = doc.merchants.filter((x) => x.tenantRef === scope.tenantRef && x.product === scope.product); // every merchant of this organisation and product (it may have several: STANDALONE and MARKETPLACE)
      if (!ms.length) return [];
      // the merchants' own tokens, or (SaaS) tokens another organisation enrolled WITH ONE OF THESE MERCHANTS: never another organisation's merchant's, even on a shared provider account
      return this.prisma.paymentMethodToken.findMany({ where: { ownerKind: 'ORGANISATION', ownerRef: customer?.orgRef ?? scope.tenantRef, providerAccountId: { in: ms.flatMap((m) => m.accounts.map((a) => a.providerAccountId)) }, ...(customer?.orgRef ? { merchantId: { in: ms.map((m) => m.id) } } : {}), ...(onlyActive ? { status: 'ACTIVE' } : { status: { not: 'REVOKED' } }) } });
    }
    if (!customer.kiorlyPatientRef) return [];
    const code = CONTRACT_PRODUCT[scope.product]; if (!code) return [];
    const { doc } = await this.cp.inForce();
    const ms = doc.merchants.filter((x) => x.tenantRef === scope.tenantRef && x.product === scope.product); if (!ms.length) return [];
    const accounts = ms.flatMap((m) => m.accounts.map((a) => a.providerAccountId));
    const cands = await this.prisma.paymentMethodToken.findMany({ where: { ownerKind: 'PATIENT', providerAccountId: { in: accounts }, ...(onlyActive ? { status: 'ACTIVE' } : { status: { not: 'REVOKED' } }) } });
    const mine = cands.filter((t) => kiorlyPatientRef(t.ownerRef, t.dependantId, scope.tenantRef, code) === customer.kiorlyPatientRef);
    if (!mine.length) return [];
    const now = new Date();
    const grant = await this.prisma.passportShareGrant.findFirst({ where: { subjectSub: mine[0].ownerRef, providerOrgId: scope.tenantRef, providerProduct: code, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] } });
    return grant ? mine : [];
  }
  private present(t: { id: string; methodFamily: string; brand: string | null; last4: string | null; expMonth: number | null; expYear: number | null; mitAllowed: boolean; status: string; createdAt: Date }) {
    return { id: t.id, methodFamily: t.methodFamily, brand: t.brand, last4: t.last4, expMonth: t.expMonth, expYear: t.expYear, mitAllowed: t.mitAllowed, status: t.status, createdAt: t.createdAt };
  }
  async listTokens(scope: { product: string; tenantRef: string }, customer?: PayerRef) { return (await this.payerTokens(scope, customer, false)).map((t) => this.present(t)); }
  async revokeToken(id: string, scope: { product: string; tenantRef: string }, customer: PayerRef | undefined, actor: string) {
    if (!(await this.payerTokens(scope, customer, false)).some((t) => t.id === id)) throw notFound('SAVED_METHOD_NOT_FOUND', 'Unknown saved method');
    await this.prisma.paymentMethodToken.updateMany({ where: { id, status: { not: 'REVOKED' } }, data: { status: 'REVOKED', revokedAt: new Date(), revokedBy: actor } });
    return { id, status: 'REVOKED' };
  }
  /** The patient's own saved methods (Kiorly app, Passport session): every provider, revocable by the patient. */
  async myTokens(sub: string) { return (await this.prisma.paymentMethodToken.findMany({ where: { ownerKind: 'PATIENT', ownerRef: sub, status: { not: 'REVOKED' } }, orderBy: { createdAt: 'desc' } })).map((t) => this.present(t)); }
  async revokeMyToken(sub: string, id: string) {
    const r = await this.prisma.paymentMethodToken.updateMany({ where: { id, ownerKind: 'PATIENT', ownerRef: sub, status: { not: 'REVOKED' } }, data: { status: 'REVOKED', revokedAt: new Date(), revokedBy: `patient:${sub}` } });
    if (!r.count) throw notFound('SAVED_METHOD_NOT_FOUND', 'Unknown saved method');
    return { id, status: 'REVOKED' };
  }

  /**
   * Charge a saved method. The token is bound to ONE provider account, so there is no routing and never a failover: an unknown outcome is UNKNOWN (resolved by the original provider),
   * a refusal is final. MIT (merchant-initiated: renewals, commission collection) only with recorded consent. Idempotent on the caller's key. The capture goes through the same
   * verified-event path as a webhook, so the ledger, the outbox and the product event are the ordinary ones.
   */
  async chargeSavedMethod(i: { product: string; tenantRef: string; tokenId: string; customer?: PayerRef; amountMinor: number; currency: string; initiator: 'CIT' | 'MIT'; idempotencyKey: string; subject: { type: string; id: string } }) {
    if (!payOrchestrationOn()) throw new ApiError(404, 'FEATURE_DISABLED', 'Kiorly Pay orchestration is not enabled');
    const key = `${i.product}:${i.tenantRef}:tok:${i.idempotencyKey}`;
    const prior = await this.prisma.paymentIntent.findUnique({ where: { idempotencyKey: key } });
    if (prior) return prior;
    const t = (await this.payerTokens({ product: i.product, tenantRef: i.tenantRef }, i.customer, false)).find((x) => x.id === i.tokenId);
    if (!t) throw notFound('SAVED_METHOD_NOT_FOUND', 'Unknown saved method'); // not this payer's, or the Passport grant with this provider is gone
    if (t.status !== 'ACTIVE') throw conflict('SAVED_METHOD_NOT_ACTIVE', `The saved method is ${t.status}`);
    if (i.initiator === 'MIT' && !(t.mitAllowed && t.consentAt)) throw conflict('MIT_CONSENT_MISSING', 'A merchant-initiated charge needs the payer\'s recorded consent');
    const cp = await this.cp.inForce();
    // the token's own merchant; else the one merchant of this organisation that holds the token's provider account; else the merchant-selection rule
    const holders = cp.doc.merchants.filter((x) => x.tenantRef === i.tenantRef && x.product === i.product && x.status === 'ACTIVE' && x.accounts.some((a) => a.providerAccountId === t.providerAccountId && a.status === 'ACTIVE'));
    const m = this.merchantOf(cp.doc, { product: i.product, tenantRef: i.tenantRef, merchantId: t.merchantId ?? (holders.length === 1 ? holders[0].id : undefined) });
    const acct = cp.doc.providerAccounts.find((a) => a.id === t.providerAccountId); const prov = acct && cp.doc.providers.find((x) => x.id === acct.providerId);
    if (!acct || !prov) throw conflict('PROVIDER_ACCOUNT_UNKNOWN', 'The saved method\'s provider account is not configured');
    if (!m.accounts.some((a) => a.providerAccountId === acct.id && a.status === 'ACTIVE')) throw new ApiError(403, 'MERCHANT_SCOPE', 'The saved method belongs to a provider account this merchant does not use');
    if (!lifecycleAllows(acct.lifecycle, 'NEW_PAYMENT') || (await this.cp.suspendedTargets()).has(acct.id)) throw conflict('PROVIDER_LIFECYCLE', `Provider account ${acct.id} takes no new payments (${acct.lifecycle}); the payer re-enrols with another provider`);
    const grant = acct.capabilities.find((g) => g.capability === 'TOKEN_CHARGE' && g.methods.includes(t.methodFamily as MethodFamily));
    if (!grant || !Object.entries(grant.layers).every(([k, v]) => v || (k === 'productionApproved' && acct.environment !== 'LIVE'))) throw conflict('CAPABILITY_NOT_AVAILABLE', 'Token charging is not available on this provider account');
    const r = adapterFor(prov, acct); if ('problem' in r) throw conflict('ADAPTER_UNAVAILABLE', r.problem);
    if (!r.adapter.chargeToken) throw conflict('CAPABILITY_NOT_AVAILABLE', 'The provider adapter has no token charge');
    const id = newId('pay');
    await this.prisma.paymentIntent.create({ data: { id, clinicId: i.tenantRef, merchantId: m.id, operatingModel: m.operatingModel, product: i.product, productRef: `${i.subject.type}:${i.subject.id}`.slice(0, 200), amountMinor: i.amountMinor, currency: i.currency, psp: prov.adapter === 'synthetic' ? prov.id : prov.adapter, providerAccountId: acct.id, purpose: 'ORCHESTRATED', orderRef: `${i.subject.type}:${i.subject.id}`.slice(0, 200), captureMode: 'AUTO', method: t.methodFamily, configVersion: cp.version, idempotencyKey: key, requestHash: i.initiator, status: 'PROCESSING', ...(t.ownerKind === 'PATIENT' ? { sub: t.ownerRef } : {}) } });
    const att = await this.prisma.paymentAttempt.create({ data: { id: newId('pat'), paymentId: id, seq: 1, operation: 'TOKEN_CHARGE', providerId: prov.id, providerAccountId: acct.id, adapterVersion: prov.adapterVersion, merchantId: m.id, configVersion: cp.version, environment: acct.environment, amountMinor: i.amountMinor, currency: i.currency, idempotencyKey: `${id}:token:1` } });
    try {
      const out = await r.adapter.chargeToken({ paymentId: id, tokenRef: t.providerTokenRef, amountMinor: i.amountMinor, currency: i.currency, initiator: i.initiator, idempotencyKey: att.idempotencyKey });
      await this.prisma.$transaction([
        this.prisma.paymentAttempt.update({ where: { id: att.id }, data: { state: out.state === 'PENDING' ? 'PENDING' : 'SUCCEEDED', providerRef: out.pspRef, finishedAt: out.state === 'PENDING' ? null : new Date() } }),
        this.prisma.paymentIntent.update({ where: { id }, data: { status: 'CREATED', pspRef: out.pspRef } }),
      ]);
      if (out.state !== 'PENDING') await this.pay.ingestVerifiedEvent(prov.adapter === 'synthetic' ? prov.id : prov.adapter, { eventId: `token:${id}:${out.state}`, type: out.state === 'CAPTURED' ? 'payment.captured' : 'payment.authorized', pspRef: out.pspRef, paymentId: id, amountMinor: i.amountMinor, currency: i.currency, occurredAt: new Date().toISOString() }, 'token');
    } catch (e) {
      const v = classifyFailure(e);
      const unknown = v.providerMayHaveActed;
      await this.prisma.$transaction([
        this.prisma.paymentAttempt.update({ where: { id: att.id }, data: { state: unknown ? 'UNKNOWN' : 'FAILED', failureClass: v.failureClass, failureCode: v.code, ...(unknown ? {} : { finishedAt: new Date() }) } }),
        this.prisma.paymentIntent.update({ where: { id }, data: { status: unknown ? 'UNKNOWN' : 'FAILED' } }),
      ]);
      await this.pay.queueProductEvent(this.prisma, id, 'PROCESSING', undefined, v.failureClass);
    }
    return this.prisma.paymentIntent.findUniqueOrThrow({ where: { id } });
  }

  /** G9: capture an authorised payment (full or less), with its own provider account. Idempotent per payment: a second call is a no-op once captured or requested. */
  async capture(id: string, scope: { tenantRef: string; product: string }, actor: string, amountMinor?: number) {
    const p = await this.get(id, scope);
    if (p.status === 'CAPTURED' || p.status === 'PARTIALLY_REFUNDED' || p.status === 'REFUNDED') return p;
    if (p.status !== 'AUTHORIZED') throw conflict('NOT_AUTHORIZED', `Payment is ${p.status}`);
    if (amountMinor !== undefined && (amountMinor <= 0 || amountMinor > p.amountMinor)) throw badRequest('INVALID_AMOUNT', 'A capture cannot exceed the authorised amount');
    await this.pay.captureAuthorized(p.id, actor);
    return this.get(id, scope);
  }

  async cancel(id: string, scope: { tenantRef: string; product: string }, actor: string) {
    const p = await this.get(id, scope);
    if (p.status === 'CREATED' && !p.pspRef) { await this.prisma.paymentIntent.update({ where: { id }, data: { status: 'VOIDED', voidedAt: new Date() } }); return this.get(id, scope); }
    if (p.status === 'AUTHORIZED') { await this.pay.voidAuthorized(p.id, actor, 'PRODUCT_CANCEL'); return this.get(id, scope); }
    if (p.status === 'VOIDED') return p;
    throw conflict('NOT_CANCELABLE', `Payment is ${p.status}`);
  }

  // ───────────── helpers ─────────────
  private environment(): PayEnvironment {
    const env = payEnvironment();
    const problem = payEnvironmentProblem();
    if (problem) throw new ApiError(503, 'PAY_ENVIRONMENT_REFUSED', problem); // fail closed: no payment in a mode the deployment may not use
    return env;
  }
  private async storeDecision(paymentId: string | null, mode: 'LIVE' | 'SHADOW' | 'SIMULATION', d: RouteDecision, ctx: PaymentContext) {
    const id = newId('prd');
    await this.prisma.payRoutingDecision.create({ data: { id, paymentId, mode, configVersion: d.configVersion, policyLabel: d.policyLabel, ruleId: d.ruleId, strategy: d.strategy, canary: d.canary, override: d.override, chosen: d.chosen, ordered: d.ordered, candidates: d.candidates as never, shadow: (d.shadow ?? undefined) as never, context: { country: ctx.country, currency: ctx.currency, method: ctx.method, product: ctx.product, amountMinor: ctx.amountMinor, merchantId: ctx.merchantId ?? null, environment: ctx.environment } } });
    return id;
  }
  /** Observed session outcomes per account over the last 7 days (success = the session was created). Counted, never modelled. */
  private async stats() {
    const g = await this.prisma.paymentAttempt.groupBy({ by: ['providerAccountId', 'state'], where: { operation: 'CREATE_SESSION', startedAt: { gte: new Date(Date.now() - 7 * 86400_000) } }, _count: { _all: true } });
    const out: Record<string, { attempts: number; successes: number }> = {};
    for (const r of g) { const s = (out[r.providerAccountId] ??= { attempts: 0, successes: 0 }); s.attempts += r._count._all; if (r.state === 'SUCCEEDED') s.successes += r._count._all; }
    return out;
  }

  /** Product-facing state (mandate section 9: pending and unknown are never collapsed into failed). */
  static stateOf(p: Pick<PaymentIntent, 'status' | 'pspRef' | 'checkoutUrl'>): IntentState { return intentStateOf(p); } // pspRef without a URL = PROCESSING

  /** The action the product renders now (contract CheckoutAction): the stored one while the payer has something to do, `pending` while we wait, else none. */
  static nextAction(p: Pick<PaymentIntent, 'status' | 'checkoutUrl'> & { nextAction?: unknown }): CheckoutAction {
    if (p.status === 'CREATED' && p.nextAction) return p.nextAction as CheckoutAction;
    if (p.status === 'CREATED' && p.checkoutUrl) return { type: 'redirect', url: p.checkoutUrl };
    if (p.status === 'PROCESSING' || p.status === 'UNKNOWN' || (p.status === 'CREATED' && (p as { pspRef?: string | null }).pspRef)) return { type: 'pending', pollAfterMs: 5000 };
    return { type: 'none' };
  }

  static requestHash(body: unknown) { return createHash('sha256').update(JSON.stringify(body ?? {})).digest('hex'); }
}

function resolvedCaptureSettings(cp: InForce, ctx: PaymentContext, accountId: string, requested: string | null) {
  // scoped overrides (mandate section 12) decide capture and 3DS; a locked wider setting wins over the product's request
  const r = resolveSettings(cp.doc, { environment: ctx.environment, country: ctx.country, product: ctx.product, tenantRef: ctx.tenantRef, merchantId: ctx.merchantId, providerAccountId: accountId, method: ctx.method, currency: ctx.currency }, { captureMode: requested ?? 'AUTO', threeDsMode: 'PREFERRED' });
  const lockedCapture = r.trace.some((t) => t.key === 'captureMode' && t.locked);
  return { captureMode: (lockedCapture ? r.settings.captureMode : requested ?? r.settings.captureMode) as 'AUTO' | 'MANUAL', threeDsMode: r.settings.threeDsMode as 'REQUIRED' | 'PREFERRED' | 'OFF' };
}
