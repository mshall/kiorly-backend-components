import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { IDEMPOTENCY_HEADER, MemoryPortStateStore, PORT_MAX_SKEW_MS, PORT_PATH_PREFIX, PortError, bodyHash, execIdempotent, verifyPortRequest } from '../service-ports/service-ports-public';
import {
  PAY_OWNER_ERROR, PAY_OWNER_OPS, PAY_OWNER_PORT_NAME, PayOwnerPortError, assertPayOwnerCommand, carriesCardData, type PayOwnerCaptureCommand, type PayOwnerCaptureView, type PayOwnerHoldCommand, type PayOwnerHoldView,
  type PayOwnerIntentCommand, type PayOwnerIntentQuery, type PayOwnerIntentView, type PayOwnerOp, type PayOwnerPayLinkCommand, type PayOwnerPayLinkView, type PayOwnerPayoutRequestCommand, type PayOwnerPayoutView,
  type PayOwnerPort, type PayOwnerRefundCommand, type PayOwnerRefundView, type PayOwnerReleaseCommand, type PayOwnerReleaseView, type PayOwnerPaymentTenantQuery, type PayOwnerPaymentTenantView,
} from '../common/ports/pay-owner-port';
import { PayOwnerPortHandlers } from './pay-owner-port-handlers';

/**
 * FIXTURE OWNER (MOCK money only; no PSP, no real funds, no legal value). A small in-memory Pay owner with a double-entry ledger, so the contract tests and the Provider two-service tests can prove the
 * money invariants against something that behaves like the owner: tenant scoped, idempotent per key (same key and body replays, same key and another body is 409), refund never above what was captured,
 * every ledger transaction balanced. It is NOT the Pay owner and never stands in for it in a deployment: the real owner is the Pay service that owns the ledger (see the W544 report).
 */
type St = 'CREATED' | 'AUTHORIZED' | 'CAPTURED' | 'PARTIALLY_REFUNDED' | 'REFUNDED' | 'FAILED';
interface FIntent { id: string; bookingId: string | null; orderRef: string | null; tenantRef: string; sub: string; status: St; amountMinor: number; currency: string; refundedMinor: number; purpose: string | null; psp: string; releasedAt: string | null; held: boolean; seq: number }
interface LedgerTx { key: string; paymentId: string; kind: string; entries: Array<{ account: string; debit: number; credit: number }> }
interface Payout { payoutRef: string; tenantRef: string; amountMinor: number; currency: string; status: string }

const NF = () => new PayOwnerPortError(404, PAY_OWNER_ERROR.NOT_FOUND, 'Payment not found');
export class FixturePayOwner implements PayOwnerPort {
  readonly mode = 'LOCAL' as const;
  readonly intents = new Map<string, FIntent>();
  readonly ledger: LedgerTx[] = [];
  readonly payouts: Payout[] = [];
  readonly refunds = new Map<string, { id: string; paymentId: string; amountMinor: number; reason: string }>();
  private readonly links = new Map<string, PayOwnerPayLinkView>();
  private readonly keys = new Map<string, { hash: string; result?: unknown; error?: PayOwnerPortError }>();
  private n = 0;
  /** every executed command, by operation (a replay is NOT counted: this is how a test proves one key is one money effect) */
  readonly executed: Record<string, number> = {};
  /** simulates a restart of the caller's process between attempts is a test concern; here a failure BEFORE commit is injected to prove no partial state remains */
  failBeforeCommit?: (op: PayOwnerOp) => boolean;

  private post(key: string, paymentId: string, kind: string, entries: LedgerTx['entries']) {
    if (this.ledger.some((t) => t.key === key)) return false;
    const d = entries.reduce((s, e) => s + e.debit, 0), c = entries.reduce((s, e) => s + e.credit, 0);
    if (d !== c) throw new Error(`unbalanced ledger transaction ${key}`);
    this.ledger.push({ key, paymentId, kind, entries }); return true;
  }
  private async once<T>(op: PayOwnerOp, c: object, run: () => T): Promise<T> {
    assertPayOwnerCommand(op, c);
    const key = (c as { idempotencyKey?: string }).idempotencyKey!;
    const hash = createHash('sha256').update(JSON.stringify(c)).digest('hex');
    const seen = this.keys.get(`${op}:${key}`);
    if (seen) { if (seen.hash !== hash) throw new PayOwnerPortError(409, 'IDEMPOTENCY_KEY_REUSED', 'the key was used with another command'); if (seen.error) throw seen.error; return seen.result as T; }
    if (this.failBeforeCommit?.(op)) throw new PayOwnerPortError(503, PAY_OWNER_ERROR.UNAVAILABLE, 'injected failure before commit', true); // nothing is written, the key is not stored
    try { const result = run(); this.keys.set(`${op}:${key}`, { hash, result }); this.executed[op] = (this.executed[op] ?? 0) + 1; return result; }
    catch (e) { if (e instanceof PayOwnerPortError && e.status < 500) this.keys.set(`${op}:${key}`, { hash, error: e }); throw e; }
  }
  private mine(c: { tenantRef: string; paymentId?: string; bookingId?: string }): FIntent | undefined {
    const all = [...this.intents.values()].filter((p) => p.tenantRef === c.tenantRef);
    return c.paymentId ? all.find((p) => p.id === c.paymentId) : all.filter((p) => p.bookingId === c.bookingId).sort((a, b) => b.seq - a.seq)[0];
  }
  private view(p: FIntent): PayOwnerIntentView {
    return { paymentId: p.id, bookingId: p.bookingId, orderRef: p.orderRef, tenantRef: p.tenantRef, sub: p.sub, status: p.status, amountMinor: p.amountMinor, currency: p.currency, refundedMinor: p.refundedMinor, rewardMinor: 0, sponsoredMinor: 0, corporateMinor: 0, purpose: p.purpose, psp: p.psp, checkoutUrl: `https://checkout.fixture.invalid/${p.id}`, releasedAt: p.releasedAt };
  }

  /** MOCK PSP: the payer completed the hosted checkout. Books the capture: PSP receivable to the tenant's held money. */
  simulateCapture(paymentId: string) {
    const p = this.intents.get(paymentId); if (!p || (p.status !== 'CREATED' && p.status !== 'AUTHORIZED')) throw new Error('nothing to capture');
    p.status = 'CAPTURED';
    this.post(`capture:${p.id}`, p.id, 'CAPTURE', [{ account: 'PSP_RECEIVABLE', debit: p.amountMinor, credit: 0 }, { account: `HELD:${p.tenantRef}`, debit: 0, credit: p.amountMinor }]);
  }
  simulateAuthorize(paymentId: string) { const p = this.intents.get(paymentId); if (!p || p.status !== 'CREATED') throw new Error('nothing to authorize'); p.status = 'AUTHORIZED'; }

  /** The invariants of the owner's ledger: every transaction balanced, the trial balance is zero, a refund never exceeds the captured amount, released money was captured. */
  invariants() {
    const bal = new Map<string, number>();
    for (const t of this.ledger) for (const e of t.entries) bal.set(e.account, (bal.get(e.account) ?? 0) + e.debit - e.credit);
    const trial = [...bal.values()].reduce((s, v) => s + v, 0);
    const refundedOk = [...this.intents.values()].every((p) => p.refundedMinor >= 0 && p.refundedMinor <= p.amountMinor);
    const refundsSum = new Map<string, number>(); for (const r of this.refunds.values()) refundsSum.set(r.paymentId, (refundsSum.get(r.paymentId) ?? 0) + r.amountMinor);
    const refundRowsMatch = [...this.intents.values()].every((p) => (refundsSum.get(p.id) ?? 0) === p.refundedMinor);
    const heldNonNegative = [...bal.entries()].every(([a, v]) => !a.startsWith('HELD:') || v <= 0); // HELD is credit-normal (debit minus credit is never positive)
    return { balanced: this.ledger.every((t) => t.entries.reduce((s, e) => s + e.debit - e.credit, 0) === 0), trialBalanceZero: trial === 0, refundedOk, refundRowsMatch, heldNonNegative, balances: Object.fromEntries(bal), ledgerTxCount: this.ledger.length };
  }

  async createIntent(c: PayOwnerIntentCommand): Promise<PayOwnerIntentView> {
    return this.once('createIntent', c, () => {
      const purpose = c.kind === 'ORDER' ? c.purpose : 'DEPOSIT';
      const open = [...this.intents.values()].find((p) => (c.kind === 'DEPOSIT' ? p.bookingId === c.reference : p.orderRef === c.reference && p.purpose === purpose) && ['CREATED', 'AUTHORIZED', 'CAPTURED'].includes(p.status));
      if (open) { if (open.tenantRef !== c.tenantRef) throw new PayOwnerPortError(409, PAY_OWNER_ERROR.TENANT_CONFLICT, 'The reference already has a payment of another tenant'); return this.view(open); }
      const id = `pay_fx_${++this.n}`;
      const p: FIntent = { id, bookingId: c.kind === 'DEPOSIT' ? c.reference : null, orderRef: c.kind === 'ORDER' ? c.reference : null, tenantRef: c.tenantRef, sub: c.sub, status: 'CREATED', amountMinor: c.amountMinor, currency: c.currency, refundedMinor: 0, purpose, psp: c.psp ?? 'fixture', releasedAt: null, held: false, seq: this.n };
      this.intents.set(id, p); return this.view(p);
    });
  }
  async refund(c: PayOwnerRefundCommand): Promise<PayOwnerRefundView> {
    return this.once('refund', c, () => {
      const p = this.mine(c); if (!p) throw NF();
      if (p.status === 'CREATED') { p.status = 'FAILED'; return { outcome: 'NOTHING_TO_REFUND', paymentId: p.id, refundId: null, amountMinor: 0, status: null, reason: c.reason } as PayOwnerRefundView; }
      if (!['CAPTURED', 'PARTIALLY_REFUNDED'].includes(p.status) || p.releasedAt || p.held) return { outcome: 'NOTHING_TO_REFUND', paymentId: p.id, refundId: null, amountMinor: 0, status: null, reason: c.reason } as PayOwnerRefundView;
      const remaining = p.amountMinor - p.refundedMinor;
      const amount = c.amountMinor ?? remaining;
      if (amount > remaining) throw new PayOwnerPortError(409, 'PAY_OWNER_REFUND_EXCEEDS', 'The refund is above the amount still held');
      const id = `rf_fx_${this.refunds.size + 1}`;
      this.post(`refund:${id}`, p.id, 'REFUND', [{ account: `HELD:${p.tenantRef}`, debit: amount, credit: 0 }, { account: 'PSP_RECEIVABLE', debit: 0, credit: amount }]);
      p.refundedMinor += amount; p.status = p.refundedMinor === p.amountMinor ? 'REFUNDED' : 'PARTIALLY_REFUNDED';
      this.refunds.set(id, { id, paymentId: p.id, amountMinor: amount, reason: c.reason });
      return { outcome: 'REFUNDED', paymentId: p.id, refundId: id, amountMinor: amount, status: 'SUCCEEDED', reason: c.reason } as PayOwnerRefundView;
    });
  }
  async release(c: PayOwnerReleaseCommand): Promise<PayOwnerReleaseView> {
    return this.once('release', c, () => {
      const p = this.mine(c); if (!p) throw NF();
      if (!['CAPTURED', 'PARTIALLY_REFUNDED'].includes(p.status) || p.releasedAt || p.held) return { outcome: 'NOTHING_TO_RELEASE', paymentId: p.id, kind: c.kind } as PayOwnerReleaseView;
      const net = p.amountMinor - p.refundedMinor; const fee = Math.min(Math.max(c.feeMinor ?? 0, 0), net);
      p.releasedAt = new Date(0).toISOString();
      this.post(`release:${p.id}`, p.id, `RELEASE_${c.kind}`, [{ account: `HELD:${p.tenantRef}`, debit: net, credit: 0 }, { account: `PAYABLE:${p.tenantRef}`, debit: 0, credit: net - fee }, ...(fee ? [{ account: 'KIORLY_FEE', debit: 0, credit: fee }] : [])]);
      return { outcome: 'RELEASED', paymentId: p.id, kind: c.kind } as PayOwnerReleaseView;
    });
  }
  async capture(c: PayOwnerCaptureCommand): Promise<PayOwnerCaptureView> {
    return this.once('capture', c, () => {
      const p = this.mine({ tenantRef: c.tenantRef, bookingId: c.bookingId });
      if (!p || p.status !== 'AUTHORIZED') return { bookingId: c.bookingId, outcome: 'NOTHING_TO_CAPTURE' } as PayOwnerCaptureView;
      this.simulateCapture(p.id); return { bookingId: c.bookingId, outcome: 'QUEUED' } as PayOwnerCaptureView;
    });
  }
  async hold(c: PayOwnerHoldCommand): Promise<PayOwnerHoldView> {
    return this.once('hold', c, () => {
      const p = this.mine({ tenantRef: c.tenantRef, bookingId: c.bookingId });
      if (!p || !['CAPTURED', 'PARTIALLY_REFUNDED'].includes(p.status) || p.releasedAt) return { outcome: 'NOTHING_TO_HOLD', intent: null } as PayOwnerHoldView;
      const n = p.amountMinor - p.refundedMinor;
      if (!p.held) { p.held = true; this.post(`hold:${p.id}`, p.id, 'HOLD_FOR_REVIEW', [{ account: `HELD:${p.tenantRef}`, debit: n, credit: 0 }, { account: `REVIEW_HOLD:${p.tenantRef}`, debit: 0, credit: n }]); }
      return { outcome: 'HELD', intent: this.view(p) } as PayOwnerHoldView;
    });
  }
  async requestPayout(c: PayOwnerPayoutRequestCommand): Promise<PayOwnerPayoutView> {
    return this.once('requestPayout', c, () => {
      const due = this.ledger.filter((t) => t.kind.startsWith('RELEASE_') && this.intents.get(t.paymentId)?.tenantRef === c.tenantRef && !this.payouts.some((po) => po.payoutRef === `po_${t.paymentId}`));
      const out: Payout[] = [];
      for (const t of due) { const amt = t.entries.find((e) => e.account === `PAYABLE:${c.tenantRef}`)!.credit; const cur = this.intents.get(t.paymentId)!.currency; if (c.currency && c.currency !== cur) continue; const po = { payoutRef: `po_${t.paymentId}`, tenantRef: c.tenantRef, amountMinor: amt, currency: cur, status: 'REQUESTED' }; this.payouts.push(po); out.push(po); this.post(`payout:${po.payoutRef}`, t.paymentId, 'PAYOUT_REQUESTED', [{ account: `PAYABLE:${c.tenantRef}`, debit: amt, credit: 0 }, { account: `PAYOUT_IN_TRANSIT:${c.tenantRef}`, debit: 0, credit: amt }]); }
      return { payouts: out.map((po) => ({ payoutRef: po.payoutRef, amountMinor: po.amountMinor, currency: po.currency, status: po.status })) } as PayOwnerPayoutView;
    });
  }
  async createPayLink(c: PayOwnerPayLinkCommand): Promise<PayOwnerPayLinkView> {
    return this.once('createPayLink', c, () => {
      const cur = c.currency ?? 'EGP';
      const ex = this.links.get(c.token);
      if (ex) { if (ex.tenantRef !== c.tenantRef || ex.amountMinor !== c.amountMinor || ex.currency !== cur) throw new PayOwnerPortError(409, 'PAY_LINK_CONFLICT', 'A pay link with this token already exists with different values'); return ex; }
      const l: PayOwnerPayLinkView = { token: c.token, tenantRef: c.tenantRef, amountMinor: c.amountMinor, currency: cur, status: 'OPEN', expiresAt: c.expiresAt ?? new Date(7 * 86400_000).toISOString() };
      this.links.set(c.token, l); return l;
    });
  }
  async getIntent(q: PayOwnerIntentQuery): Promise<PayOwnerIntentView | null> { assertPayOwnerCommand('getIntent', q); const p = this.mine(q); return p ? this.view(p) : null; }
  async getPaymentTenant(q: PayOwnerPaymentTenantQuery): Promise<PayOwnerPaymentTenantView | null> { assertPayOwnerCommand('getPaymentTenant', q); const p = this.intents.get(q.paymentId); return p ? { tenantRef: p.tenantRef, bookingId: p.bookingId ?? null } : null; }
}

/** The wire shell of the fixture owner: the REAL signature check, nonce claim, idempotent execution and handlers, over node:http, so the REMOTE client is tested against the same protocol the owner service serves. */
export interface FixtureOwnerServer { url: string; owner: FixturePayOwner; close(): Promise<void>; requests: Array<{ op: string; key?: string }>; dropResponseAfterCommit: Set<string>; stallMs: Map<string, number> }
export async function startFixturePayOwnerServer(o: { owner?: FixturePayOwner; secret: string; callers?: string[] }): Promise<FixtureOwnerServer> {
  const owner = o.owner ?? new FixturePayOwner();
  const store = new MemoryPortStateStore();
  const handlers = new PayOwnerPortHandlers(undefined, owner);
  const requests: FixtureOwnerServer['requests'] = []; const dropResponseAfterCommit = new Set<string>(); const stallMs = new Map<string, number>();
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (b) => chunks.push(b));
    req.on('end', async () => {
      const send = (status: number, body: unknown) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
      const raw = Buffer.concat(chunks).toString('utf8');
      const m = new RegExp(`^${PORT_PATH_PREFIX}/${PAY_OWNER_PORT_NAME}/([A-Za-z]+)$`).exec(req.url ?? '');
      const op = m?.[1] as PayOwnerOp | undefined;
      if (!op || !(op in PAY_OWNER_OPS)) return send(404, { code: 'PORT_NOT_SERVED' });
      const v = verifyPortRequest({ headers: req.headers, method: 'POST', path: req.url!, body: raw, secrets: [o.secret] });
      if (!v.ok) return send(401, { code: 'BAD_SIGNATURE' });
      if (o.callers?.length && !o.callers.includes(v.caller)) return send(403, { code: 'CALLER_NOT_ALLOWED' });
      if (!(await store.claim(`nonce:${v.nonce}`, PORT_MAX_SKEW_MS * 2 + 5000, { state: 'DONE', bodyHash: '', status: 200, body: null }))) return send(409, { code: 'REPLAYED' });
      const kh = req.headers[IDEMPOTENCY_HEADER]; const key = (Array.isArray(kh) ? kh[0] : kh)?.toString().trim() || undefined;
      if (PAY_OWNER_OPS[op] && !key) return send(400, { code: 'IDEMPOTENCY_KEY_REQUIRED' });
      requests.push({ op, key });
      let input: unknown; try { input = raw ? JSON.parse(raw) : {}; } catch { return send(400, { code: 'BAD_JSON' }); }
      const stall = stallMs.get(op); if (stall) await new Promise((r) => setTimeout(r, stall));
      try {
        const r = await execIdempotent(store, `${PAY_OWNER_PORT_NAME}.${op}`, PAY_OWNER_OPS[op] ? key : undefined, bodyHash(raw), async () => handlers.handler(op)(input, { port: PAY_OWNER_PORT_NAME, op, idempotencyKey: key, remote: true }));
        if (dropResponseAfterCommit.delete(op)) return void req.socket.destroy(); // the command committed, the answer is lost
        return send(200, { result: r.body });
      } catch (e) {
        if (e instanceof PortError) return send(e.status, { code: e.code, ...(e.extra ? { extra: e.extra } : {}) });
        return send(500, { code: 'PORT_HANDLER_FAILED' });
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, owner, requests, dropResponseAfterCommit, stallMs, close: () => new Promise<void>((r) => server.close(() => r())) };
}
export { carriesCardData };
