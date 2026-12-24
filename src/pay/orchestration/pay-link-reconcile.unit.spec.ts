import { FakePayDb, fakeControlPlane } from './pay-orchestrator.fake-db';
import { PayOrchestratorService } from './pay-orchestrator.service';
import { deriveLinkClaimState } from './pay-link-claim-state';
import { MIN_GRACE_MS, type LinkReconcileDb, linkReconcileOn, renderLinkReconcileMetrics, runPayLinkReconcile } from './pay-link-reconcile';

/**
 * AH-C1.e: owner-side reconciliation of payment links. Report-only; the only write is a conditional cancel of an old orphan, behind a second flag. Fake clock, in-memory rows (FIXTURE_TESTED, not a database).
 */
const ON = { KX_PAY_LINK_RECONCILE: 'true' } as NodeJS.ProcessEnv;
const ON_CANCEL = { KX_PAY_LINK_RECONCILE: 'true', KX_PAY_LINK_RECONCILE_CANCEL: 'true' } as NodeJS.ProcessEnv;
const T0 = new Date('2026-12-25T12:00:00Z'); const ago = (min: number) => new Date(T0.getTime() - min * 60_000); const now = () => T0;
type Row = Record<string, any>;

function match(r: Row, w: Row): boolean {
  return Object.entries(w).every(([k, v]) => {
    if (v !== null && typeof v === 'object' && !(v instanceof Date)) {
      const c = v as Row; const x = r[k];
      return (!('lt' in c) || x < c.lt) && (!('gte' in c) || x >= c.gte) && (!('in' in c) || c.in.includes(x)) && (!('startsWith' in c) || (typeof x === 'string' && x.startsWith(c.startsWith))) && (!('not' in c) || x !== c.not);
    }
    return r[k] === v;
  });
}
class Mem {
  links: Row[] = []; intents: Row[] = []; audit: Row[] = []; reads = 0; onIntentLookup?: () => void;
  payLinkIssue = {
    findMany: async (a: any) => { this.reads++; await Promise.resolve(); return this.links.filter((r) => match(r, a.where)).sort((p, q) => +q.createdAt - +p.createdAt).slice(0, a.take ?? 1e9).map((r) => ({ ...r })); },
    updateMany: async (a: any) => { await Promise.resolve(); let count = 0; for (const r of this.links) if (match(r, a.where)) { Object.assign(r, a.data); count++; } return { count }; },
  };
  paymentIntent = { findMany: async (a: any) => { this.reads++; this.onIntentLookup?.(); await Promise.resolve(); return this.intents.filter((r) => match(r, a.where)).sort((p, q) => +q.createdAt - +p.createdAt).slice(0, a.take ?? 1e9).map((r) => ({ ...r })); } };
  auditLog = { create: async (a: any) => { this.audit.push(a.data); return a.data; } };
  addLink(id: string, ageMin: number, o: Row = {}) { this.links.push({ id, product: 'kiorly-clinic', organisationId: 'org_1', idempotencyKey: `kiorly-clinic:org_1:link:k_${id}`, subjectType: 'PASSPORT_INSTALLMENT', subjectId: 'pl:1', cancelledAt: null, usedAt: null, paymentIntentId: null, createdAt: ago(ageMin), expiresAt: new Date(ago(ageMin).getTime() + 60 * 60_000), ...o }); }
  addIntent(id: string, ageMin: number, o: Row = {}) { this.intents.push({ id, status: 'CREATED', sub: 'sub_a', pspRef: null, disputeState: null, product: 'kiorly-clinic', clinicId: 'org_1', orderRef: 'PASSPORT_INSTALLMENT:pl:1', idempotencyKey: null, createdAt: ago(ageMin), ...o }); }
}
const withIntent = (m: Mem, linkId: string, ageMin = 30) => m.addIntent(`pay_${linkId}`, ageMin, { idempotencyKey: `kiorly-clinic:org_1:link:${linkId}` });

describe('runPayLinkReconcile', () => {
  it('is OFF by default: with the flag unset nothing is read or written', async () => {
    const m = new Mem(); m.addLink('a', 500);
    expect(linkReconcileOn({} as never)).toBe(false);
    const r = await runPayLinkReconcile(m as never, { now, env: {} as never });
    expect(r.ran).toBe(false); expect(r.findings).toEqual([]); expect(m.reads).toBe(0); expect(m.audit).toHaveLength(0);
  });

  it('reports a link older than the grace period without a payment; a young one and a complete one are not findings', async () => {
    const m = new Mem(); m.addLink('orphan', 30); m.addLink('young', 1); m.addLink('ok', 30); withIntent(m, 'ok');
    const seen: string[] = []; const r = await runPayLinkReconcile(m as never, { now, env: ON, onFinding: (f) => { seen.push(`${f.kind}:${f.linkId}`); } });
    expect(r.findings.map((f) => [f.kind, f.linkId, f.recovery])).toEqual([['LINK_NO_INTENT', 'orphan', 'REPLAY_SAME_KEY']]);
    expect(seen).toEqual(['LINK_NO_INTENT:orphan']); expect(r.metrics.pay_claim_orphan_total).toBe(1); expect(r.counts).toEqual({ 'kiorly-clinic': 1 });
    expect(m.audit.map((a) => a.action)).toEqual(['pay.link_reconcile_report']); expect(m.links.every((l) => !l.cancelledAt)).toBe(true); // report only
  });

  it('the grace period has a floor: a tiny value cannot flag a request that is still being written', async () => {
    const m = new Mem(); m.addLink('live', 1);
    expect((await runPayLinkReconcile(m as never, { now, env: ON, graceMs: 1 })).findings).toHaveLength(0); expect(MIN_GRACE_MS).toBe(120_000);
  });

  it('flags a payer-bound payment (PASSPORT_INSTALLMENT) with no payer; other subject types and bound payers are not findings', async () => {
    const m = new Mem(); m.addIntent('legacy', 30, { sub: null }); m.addIntent('bound', 30); m.addIntent('other', 30, { sub: null, orderRef: 'BOOKING:b1' }); m.addIntent('fresh', 1, { sub: null });
    const r = await runPayLinkReconcile(m as never, { now, env: ON });
    expect(r.findings.map((f) => [f.kind, f.intentId, f.recovery])).toEqual([['INTENT_PAYER_MISSING', 'legacy', 'BLOCK_AND_ALERT']]); expect(r.metrics.pay_claim_payer_missing_total).toBe(1);
  });

  it('never cancels without the second flag, even for an old orphan', async () => {
    const m = new Mem(); m.addLink('old', 300, { expiresAt: ago(299) }); // ttl 1 min... age 300 min > 2 x ttl
    const r = await runPayLinkReconcile(m as never, { now, env: ON });
    expect(r.cancelled).toBe(0); expect(m.links[0]!.cancelledAt).toBeNull(); expect(r.findings[0]!.cancelled).toBeUndefined();
  });

  it('cancels an orphan older than twice its TTL exactly once: a repeat and a concurrent run change nothing twice and write one audit row for it', async () => {
    const m = new Mem(); m.addLink('old', 300); m.addLink('mid', 90); // ttl 60 min: old = 300 > 120 cancel, mid = 90 < 120 report only
    const [x, y] = await Promise.all([runPayLinkReconcile(m as never, { now, env: ON_CANCEL }), runPayLinkReconcile(m as never, { now, env: ON_CANCEL })]);
    expect(x.cancelled + y.cancelled).toBe(1); expect(m.audit.filter((a) => a.action === 'pay.link_orphan_cancelled')).toHaveLength(1);
    expect(m.links.find((l) => l.id === 'old')!.cancelledAt).toEqual(T0); expect(m.links.find((l) => l.id === 'mid')!.cancelledAt).toBeNull();
    const again = await runPayLinkReconcile(m as never, { now, env: ON_CANCEL }); // cancelled links are no longer candidates
    expect(again.cancelled).toBe(0); expect(again.findings.map((f) => f.linkId)).toEqual(['mid']);
  });

  it('double-claim race: a payment written by a replay between the first read and the cancel is respected, the link stays open', async () => {
    const m = new Mem(); m.addLink('old', 300); let lookups = 0;
    m.onIntentLookup = () => { if (++lookups === 2) withIntent(m, 'old', 0); }; // the replay lands right before the re-check
    const r = await runPayLinkReconcile(m as never, { now, env: ON_CANCEL });
    expect(r.cancelled).toBe(0); expect(m.links[0]!.cancelledAt).toBeNull(); expect(m.audit.some((a) => a.action === 'pay.link_orphan_cancelled')).toBe(false);
  });

  it('a used link is never cancelled', async () => {
    const m = new Mem(); m.addLink('used', 300, { usedAt: ago(200) });
    const r = await runPayLinkReconcile(m as never, { now, env: ON_CANCEL });
    expect(r.cancelled).toBe(0); expect(m.links[0]!.cancelledAt).toBeNull();
  });

  it('is bounded: at most `limit` links per run, newest first', async () => {
    const m = new Mem(); for (let i = 0; i < 8; i++) m.addLink(`l${i}`, 30 + i);
    const r = await runPayLinkReconcile(m as never, { now, env: ON, limit: 3 });
    expect(r.linksChecked).toBe(3); expect(r.findings.map((f) => f.linkId)).toEqual(['l0', 'l1', 'l2']);
  });

  it('does not swallow errors: a failing read, a failing write and a throwing alert hook all reject the run', async () => {
    const a = new Mem(); a.addLink('x', 30); a.payLinkIssue.findMany = async () => { throw new Error('db down'); };
    await expect(runPayLinkReconcile(a as never, { now, env: ON })).rejects.toThrow('db down');
    const b = new Mem(); b.addLink('x', 300); b.payLinkIssue.updateMany = async () => { throw new Error('write failed'); };
    await expect(runPayLinkReconcile(b as never, { now, env: ON_CANCEL })).rejects.toThrow('write failed');
    const c = new Mem(); c.addLink('x', 30);
    await expect(runPayLinkReconcile(c as never, { now, env: ON, onFinding: () => { throw new Error('pager down'); } })).rejects.toThrow('pager down');
  });

  it('renders the three counters and the failure counter as Prometheus text', () => {
    const t = renderLinkReconcileMetrics({ pay_claim_orphan_total: 2 }, 1);
    expect(t).toContain('kiorly_pay_claim_orphan_total 2'); expect(t).toContain('kiorly_pay_claim_payer_missing_total 0'); expect(t).toContain('kiorly_pay_link_reconcile_failed_total 1');
  });
});

describe('crash in the middle, recovery by replay (real createPaymentLink on the owner service)', () => {
  const penv = process.env;
  beforeAll(() => { process.env.KX_PAY_ORCHESTRATION = 'true'; process.env.PAY_LINK_SECRET = process.env.PAY_LINK_SECRET ?? 'unit-link-secret-0123456789abcdef0123456789'; });
  afterAll(() => { process.env = penv; });

  it('crash between the link insert and the payment insert: state LINK_NO_INTENT, reported with REPLAY_SAME_KEY; the same-key retry completes it to LINK_BOUND, one link, one payment; the report then clears', async () => {
    const db = new FakePayDb({ lock: true }); let n = 0;
    const unified = {
      createLink: async (a: { subjectId: string; organisationId: string; amountMinor: number; currency: string }) => { const id = `lnk_${++n}`; db.links.set(id, { id, subjectId: a.subjectId, organisationId: a.organisationId, amountMinor: a.amountMinor, currency: a.currency, cancelledAt: null, usedAt: null, paymentIntentId: null, idempotencyKey: null, tokenEnc: null, createdAt: ago(30), expiresAt: new Date(T0.getTime() + 86_400_000) }); return { id, token: `tok_${id}`, url: 'https://pay.test/l', expiresAt: new Date(T0.getTime() + 86_400_000).toISOString(), qr: {} }; },
      cancelLink: async (id: string) => { db.links.get(id)!.cancelledAt = T0; return { id }; },
    };
    const svc = new PayOrchestratorService(db as never, { queueProductEvent: async () => undefined } as never, { inForce: async () => fakeControlPlane(), suspendedTargets: async () => new Set<string>() } as never, {} as never, unified as never);
    const req = { product: 'kiorly-clinic', tenantRef: 'org_1', subject: { type: 'PASSPORT_INSTALLMENT', id: 'pl_1:1' }, amountMinor: 33_334, currency: 'EGP', idempotencyKey: 'pf-1', payer: { sub: 'sub_a' } };
    const create = db.paymentIntent.create; let crashed = false;
    db.paymentIntent.create = async (a: { data: Record<string, unknown> }) => { if (!crashed) { crashed = true; throw new Error('crash between the two inserts'); } return create(a); };
    await expect(svc.createPaymentLink(req)).rejects.toThrow('crash');

    // the owner's view over the same maps the service wrote (links carry the product and subject type the real row has)
    const view = (): LinkReconcileDb => ({
      payLinkIssue: { findMany: async (a: any) => [...db.links.values()].map((l) => ({ ...l, product: 'kiorly-clinic', subjectType: 'PASSPORT_INSTALLMENT' })).filter((r) => match(r, a.where)).slice(0, a.take ?? 1e9) as never, updateMany: async () => ({ count: 0 }) },
      paymentIntent: { findMany: async (a: any) => [...db.intents.values()].map((r) => ({ createdAt: ago(30), ...r })).filter((r) => match(r, a.where)).slice(0, a.take ?? 1e9) as never },
      auditLog: { create: async () => undefined },
    });
    const link = [...db.links.values()][0]!;
    expect(deriveLinkClaimState(link as never, null, T0)).toBe('LINK_NO_INTENT');
    const first = await runPayLinkReconcile(view(), { now, env: ON });
    expect(first.findings.map((f) => [f.kind, f.recovery])).toEqual([['LINK_NO_INTENT', 'REPLAY_SAME_KEY']]);

    const replay = await svc.createPaymentLink(req); // the product's retry, SAME key
    expect(replay).toMatchObject({ id: link.id, replayed: true, payer: { sub: 'sub_a', state: 'BOUND' } });
    expect(db.links.size).toBe(1); expect(db.intents.size).toBe(1); expect([...db.intents.values()][0]!.sub).toBe('sub_a');
    expect(deriveLinkClaimState([...db.links.values()][0] as never, [...db.intents.values()][0] as never, T0)).toBe('LINK_BOUND');
    const second = await runPayLinkReconcile(view(), { now, env: ON });
    expect(second.findings).toEqual([]);
  });
});
