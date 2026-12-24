import { EMPTY_CONTROL_PLANE, type PayControlPlaneDoc } from './types';

/**
 * Test harness (W65): an in-memory stand-in for the Prisma calls PayOrchestratorService.confirm() makes, with a faithful model of `pg_advisory_xact_lock`
 * (a transaction holding the lock blocks every other transaction asking for the same key until it ends) and an `await` on every operation so that two
 * concurrent confirm() calls really interleave. `lock: false` removes the lock: the negative control that proves the harness can see a race.
 * It is NOT a database: the claim it supports is "the claim step is serialised and re-checks state under the lock", not "Postgres behaves so" (Postgres advisory locks are documented behaviour).
 */
type Row = Record<string, any>;
const tick = () => new Promise<void>((r) => setImmediate(r));

export class FakePayDb {
  links = new Map<string, Row>();
  intents = new Map<string, Row>(); attempts: Row[] = []; decisions: Row[] = []; audit: Row[] = [];
  private held = new Map<string, Promise<void>>();
  constructor(private readonly opts: { lock: boolean } = { lock: true }) {}

  private async acquire(key: string): Promise<() => void> {
    if (!this.opts.lock) return () => undefined;
    while (this.held.has(key)) await this.held.get(key);
    let release!: () => void; this.held.set(key, new Promise<void>((r) => { release = () => { this.held.delete(key); r(); }; }));
    return release;
  }
  paymentIntent = {
    findUnique: async (a: { where: Row }) => { await tick(); return [...this.intents.values()].find((r) => Object.entries(a.where).every(([k, v]) => r[k] === v)) ?? null; },
    create: async (a: { data: Row }) => { await tick(); FakePayDb.unique(this.intents.values(), a.data); const row: Row = { sub: null, pspRef: null, ...a.data }; this.intents.set(row.id, row); return { ...row }; },
    findUniqueOrThrow: async (a: { where: Row }) => { const r = await this.paymentIntent.findUnique(a); if (!r) throw new Error('not found'); return { ...r }; },
    update: async (a: { where: { id: string }; data: Row }) => { await tick(); const r = this.intents.get(a.where.id)!; Object.assign(r, a.data); return { ...r }; },
    updateMany: async (a: { where: Row; data: Row }) => { await tick(); let count = 0; for (const r of this.intents.values()) if (Object.entries(a.where).every(([k, v]) => r[k] === v)) { Object.assign(r, a.data); count++; } return { count }; },
  };
  /** Enforces the unique idempotencyKey like the database (P2002), which is what the create-link race handling relies on. */
  private static unique(rows: Iterable<Row>, row: Row) { if (row.idempotencyKey && [...rows].some((r) => r.id !== row.id && r.idempotencyKey === row.idempotencyKey)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' }); }
  private static match(r: Row, w: Row) { return Object.entries(w).every(([k, v]) => (v && typeof v === 'object' && 'gt' in (v as Row)) ? r[k] > (v as Row).gt : r[k] === v); }
  payLinkIssue = {
    findUnique: async (a: { where: Row }) => { await tick(); return [...this.links.values()].find((r) => FakePayDb.match(r, a.where)) ?? null; },
    findMany: async (a: { where?: Row; take?: number }) => { await tick(); return [...this.links.values()].filter((r) => !a.where || FakePayDb.match(r, a.where)).slice(0, a.take ?? 1000); },
    update: async (a: { where: { id: string }; data: Row }) => { await tick(); const r = this.links.get(a.where.id)!; const next = { ...r, ...a.data }; FakePayDb.unique(this.links.values(), next); Object.assign(r, a.data); return { ...r }; },
    updateMany: async (a: { where: Row; data: Row }) => { await tick(); let count = 0; for (const r of this.links.values()) if (FakePayDb.match(r, a.where)) { Object.assign(r, a.data); count++; } return { count }; },
  };
  paymentAttempt = {
    count: async (a: { where: { paymentId?: string; state?: { in: string[] } } }) => { await tick(); return this.attempts.filter((x) => (!a.where.paymentId || x.paymentId === a.where.paymentId) && (!a.where.state || a.where.state.in.includes(x.state))).length; },
    create: async (a: { data: Row }) => { await tick(); const row = { state: 'STARTED', startedAt: new Date(), ...a.data }; this.attempts.push(row); return row; },
    update: async (a: { where: { id: string }; data: Row }) => { await tick(); const r = this.attempts.find((x) => x.id === a.where.id)!; Object.assign(r, a.data); return r; },
    findMany: async (a: { where?: Row; take?: number; include?: Row; orderBy?: Row }) => { await tick(); return this.attempts.filter((x) => !a.where || Object.entries(a.where).every(([k, v]) => (v && typeof v === 'object' && 'lt' in (v as Row) ? x[k] < (v as Row).lt : x[k] === v))).sort((p: Row, q: Row) => +p.startedAt - +q.startedAt).slice(0, a.take ?? 1e9).map((x: Row) => (a.include?.payment ? { ...x, payment: this.intents.get(x.paymentId) } : x)); },
    updateMany: async (a: { where: Row; data: Row }) => { await tick(); let count = 0; for (const r of this.attempts) if (Object.entries(a.where).every(([k, v]) => r[k] === v)) { Object.assign(r, a.data); count++; } return { count }; },
    groupBy: async () => [],
  };
  payRoutingDecision = { create: async (a: { data: Row }) => { await tick(); this.decisions.push(a.data); return a.data; } };
  auditLog = { count: async () => 0, create: async (a: { data: Row }) => { this.audit.push(a.data); return a.data; } };

  async $transaction(arg: ((tx: FakePayDb) => Promise<unknown>) | Promise<unknown>[]) {
    if (Array.isArray(arg)) return Promise.all(arg);
    const held: Array<() => void> = [];
    const tx = Object.create(this) as FakePayDb;
    tx.$executeRaw = async (_s: TemplateStringsArray, ...v: unknown[]) => { held.push(await this.acquire(String(v[0]))); return 0; };
    try { return await arg(tx); } finally { for (const r of held) r(); }
  }
  $executeRaw: (s: TemplateStringsArray, ...v: unknown[]) => Promise<number> = async () => 0;
}

export function fakeControlPlane(extra: Partial<PayControlPlaneDoc> = {}, accountIds = ['acct_A']): { doc: PayControlPlaneDoc; version: number } {
  const L = { implemented: true, documented: true, countryAvailable: true, merchantEnabled: true, contractApproved: true, sandboxVerified: true, productionApproved: false, operational: true };
  const doc: PayControlPlaneDoc = {
    ...EMPTY_CONTROL_PLANE,
    legalEntities: [{ id: 'le', name: 'x', country: 'EG' }] as never,
    providers: [{ id: 'syn', adapter: 'synthetic', adapterVersion: '1.0.0', displayName: 'Synthetic' }] as never,
    providerAccounts: accountIds.map((id, i) => ({ id, providerId: 'syn', legalEntityId: 'le', environment: 'SIMULATED', lifecycle: 'ACTIVE', countries: ['EG'], currencies: ['EGP'], operatingModels: ['MARKETPLACE'], ownership: 'PLATFORM', secretRefs: {}, priority: i + 1, capabilities: [{ capability: 'HOSTED_CHECKOUT', methods: ['card'], layers: { ...L } }] })) as never,
    merchants: [{ id: 'm1', tenantRef: 'org_1', product: 'kiorly-clinic', country: 'EG', operatingModel: 'MARKETPLACE', status: 'ACTIVE', kybStatus: 'APPROVED', accounts: accountIds.map((a) => ({ providerAccountId: a, status: 'ACTIVE' })) }] as never,
    countryProfiles: [{ country: 'EG', currencies: ['EGP'], defaultCurrency: 'EGP', settlementCurrencies: ['EGP'], methods: ['card'], timeZone: 'Africa/Cairo', legalEntityIds: [], refundWindowDays: 30 }] as never,
    ...extra,
  };
  return { doc, version: 1 };
}
