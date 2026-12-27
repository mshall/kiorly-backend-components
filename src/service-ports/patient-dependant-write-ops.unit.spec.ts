/**
 * AH-C2 P12-12d: the three `Dependant` write commands on the `patient-identity` port (addDependant, updateDependant,
 * removeDependant) and the DW4 binding inside P12-11d's W4 performDeletion transaction. Synthetic data and in-memory
 * delegates only: no database, network, flag or deploy.
 * Design: Clinic _docs/separation/AH_C2_P12_12D_DEPENDANT_WRITE_COMMANDS_DESIGN_2026-12-27.md.
 */
import { PORT_DEFS } from '../common/ports/port-definitions';
import { PortClients } from './port-clients';
import { PortUnavailableError } from './port-contract';
import { PortRegistry } from './port-registry';
import { MemoryPortStateStore } from './port-state-store';
import { SharedPortHandlers } from './shared-port-handlers';
import { PatientService } from '../patient/patient.service';
import { subRefOf } from '../common/privacy-hash';

type Row = Record<string, any>;
const clone = <T>(v: T): T => {
  if (v === undefined || v === null) return v;
  if (v instanceof Date) return new Date(v.getTime()) as unknown as T;
  if (Array.isArray(v)) return v.map((x) => clone(x)) as unknown as T;
  if (typeof v === 'object') { const o: Record<string, unknown> = {}; for (const k of Object.keys(v as Record<string, unknown>)) o[k] = clone((v as Record<string, unknown>)[k]); return o as T; }
  return v;
};
const p2002 = () => Object.assign(new Error('unique'), { code: 'P2002' });
/** Prisma ignores `undefined` values in create/update data; the double does the same so stored rows carry real nulls. */
const defined = (o: Row): Row => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** In-memory Prisma double with a real interactive-transaction attempt: snapshot, rollback on throw, one commit per call. */
function makeDb() {
  const state = {
    profiles: new Map<string, Row>(),
    dependants: [] as Row[],
    layouts: [] as Row[],
    sessions: [] as Row[],
    dataRequests: new Map<string, Row>(),
    kv: new Map<string, Row>(),
    audits: [] as Row[],
  };
  const events: string[] = [];
  const ops: Array<{ name: string; args: any; inTx: boolean }> = [];
  const hooks: { hideKvOnce?: boolean } = {};
  let txDepth = 0;
  /** True only while a call goes through the `tx` client handed to the interactive callback (NOT through the root client). */
  let txMember = false;
  let txCalls = 0;
  let commits = 0;
  let rollbacks = 0;
  let idSeq = 0;
  const snapshot = () => clone({ profiles: [...state.profiles], dependants: state.dependants, layouts: state.layouts, sessions: state.sessions, dataRequests: [...state.dataRequests], kv: [...state.kv], audits: state.audits });
  const restore = (s: ReturnType<typeof snapshot>) => {
    state.profiles = new Map(s.profiles as any); state.dependants = s.dependants; state.layouts = s.layouts; state.sessions = s.sessions;
    state.dataRequests = new Map(s.dataRequests as any); state.kv = new Map(s.kv as any); state.audits = s.audits;
  };
  const matchesDependant = (r: Row, where: any): boolean => {
    if (where.id !== undefined && r.id !== where.id) return false;
    if (where.guardianSub !== undefined && r.guardianSub !== where.guardianSub) return false;
    if (where.deletedAt === null && r.deletedAt !== null) return false;
    return true;
  };
  const project = (row: Row | undefined | null, select?: Record<string, boolean>): Row | null => {
    if (!row) return null;
    if (!select) return clone(row);
    const out: Row = {};
    for (const k of Object.keys(select)) if (select[k]) out[k] = clone(row[k]);
    return out;
  };

  const delegates = {
    patientProfile: {
      findUnique: async ({ where }: any) => { ops.push({ name: 'patientProfile.findUnique', args: { where }, inTx: txMember }); const r = state.profiles.get(where.sub); return r ? clone(r) : null; },
      create: async ({ data }: any) => {
        ops.push({ name: 'patientProfile.create', args: { data: clone(data) }, inTx: txMember });
        if (state.profiles.has(data.sub)) throw p2002();
        const row: Row = { id: `pp-${++idSeq}`, phone: null, email: null, nameEn: null, nameAr: null, dateOfBirth: null, gender: null, nationalIdEnc: null, nationalIdHash: null, preferredLocale: 'ar', market: 'EG', noShowCount: 0, deletedAt: null, createdAt: new Date('2026-12-27T00:00:00.000Z'), updatedAt: new Date('2026-12-27T00:00:00.000Z'), ...defined(clone(data)) };
        state.profiles.set(data.sub, row);
        return clone(row);
      },
      updateMany: async ({ where, data }: any) => {
        ops.push({ name: 'patientProfile.updateMany', args: { where, data: clone(data) }, inTx: txMember });
        let count = 0;
        for (const r of state.profiles.values()) if (r.sub === where.sub) { count++; Object.assign(r, defined(clone(data))); }
        return { count };
      },
    },
    dependant: {
      create: async ({ data }: any) => {
        ops.push({ name: 'dependant.create', args: { data: clone(data) }, inTx: txMember });
        const id = data.id ?? `dep-${++idSeq}`;
        if (state.dependants.some((r) => r.id === id)) throw p2002();
        const row: Row = { id, guardianSub: null, nameEn: null, nameAr: null, dateOfBirth: null, gender: null, relationship: null, evidence: null, expiresAt: null, deletedAt: null, createdAt: new Date('2026-12-27T00:00:00.000Z'), ...defined(clone(data)) };
        state.dependants.push(row);
        return clone(row);
      },
      updateMany: async ({ where, data }: any) => {
        ops.push({ name: 'dependant.updateMany', args: { where: clone(where), data: clone(data) }, inTx: txMember });
        let count = 0;
        for (const r of state.dependants) if (matchesDependant(r, where)) { Object.assign(r, defined(clone(data))); count++; }
        return { count };
      },
      findUnique: async ({ where, select }: any) => {
        ops.push({ name: 'dependant.findUnique', args: { where, ...(select ? { select } : {}) }, inTx: txMember });
        return project(state.dependants.find((r) => r.id === where.id), select);
      },
      findFirst: async ({ where, select }: any) => {
        ops.push({ name: 'dependant.findFirst', args: { where, ...(select ? { select } : {}) }, inTx: txMember });
        return project(state.dependants.find((r) => matchesDependant(r, where)), select);
      },
    },
    dashboardLayout: {
      deleteMany: async ({ where }: any) => {
        ops.push({ name: 'dashboardLayout.deleteMany', args: { where }, inTx: txMember });
        const before = state.layouts.length; state.layouts = state.layouts.filter((r) => r.sub !== where.sub); return { count: before - state.layouts.length };
      },
    },
    authSession: {
      updateMany: async ({ where, data }: any) => {
        ops.push({ name: 'authSession.updateMany', args: { where, data: clone(data) }, inTx: txMember });
        let count = 0;
        for (const r of state.sessions) if (r.sub === where.sub && (where.revokedAt === undefined || (where.revokedAt === null ? r.revokedAt === null : r.revokedAt === where.revokedAt))) { Object.assign(r, clone(data)); count++; }
        return { count };
      },
    },
    dataRequest: {
      findUnique: async ({ where }: any) => { ops.push({ name: 'dataRequest.findUnique', args: { where }, inTx: txMember }); const r = state.dataRequests.get(where.id); return r ? clone(r) : null; },
      create: async ({ data }: any) => {
        ops.push({ name: 'dataRequest.create', args: { data: clone(data) }, inTx: txMember });
        if (state.dataRequests.has(data.id)) throw p2002();
        const row: Row = { id: data.id, sub: data.sub, kind: data.kind, status: 'REQUESTED', result: null, requestedAt: new Date('2026-12-27T00:00:00.000Z'), completedAt: null, ...clone(data) };
        state.dataRequests.set(data.id, row); return clone(row);
      },
      update: async ({ where, data }: any) => {
        ops.push({ name: 'dataRequest.update', args: { where, data: clone(data) }, inTx: txMember });
        const r = state.dataRequests.get(where.id); if (!r) throw Object.assign(new Error('missing'), { code: 'P2025' });
        Object.assign(r, clone(data)); return clone(r);
      },
    },
    kvState: {
      findUnique: async ({ where }: any) => {
        ops.push({ name: 'kvState.findUnique', args: { where }, inTx: txMember });
        if (hooks.hideKvOnce && txDepth > 0) { hooks.hideKvOnce = false; return null; }
        const r = state.kv.get(where.key); return r ? clone(r) : null;
      },
      create: async ({ data }: any) => {
        ops.push({ name: 'kvState.create', args: { data: clone(data) }, inTx: txMember });
        if (state.kv.has(data.key)) throw p2002();
        const row = { key: data.key, value: clone(data.value), updatedAt: new Date() };
        state.kv.set(data.key, row); return clone(row);
      },
    },
    auditLog: {
      create: async ({ data }: any) => { ops.push({ name: 'auditLog.create', args: { data: clone(data) }, inTx: txMember }); const row = { id: `au-${++idSeq}`, ...clone(data) }; state.audits.push(row); return row; },
    },
    $transaction: async (arg: any, _opts?: any) => {
      if (typeof arg !== 'function') throw new Error('this double supports only the interactive transaction form');
      txCalls++; txDepth++; const snap = snapshot(); events.push('tx:begin');
      try {
        // distinct tx client: only calls through it are marked inTx and participate in the snapshot/rollback
        const out = await arg(txClient);
        commits++; txDepth--; events.push('tx:commit');
        return out;
      } catch (e) {
        rollbacks++; restore(snap); txDepth--; events.push('tx:rollback');
        throw e;
      }
    },
  };
  // The tx client handed to the interactive callback wraps every delegate method of the root client and marks the call as in-transaction.
  // A call made through the ROOT client (`this.prisma...`) from inside the callback is NOT marked inTx, exactly as in real Prisma it would
  // run outside the transaction: a mutant that moves a write out of the transaction is therefore visible to the in-tx op assertions.
  const wrapTxDelegate = (d: Record<string, any>) => Object.fromEntries(Object.keys(d).map((m) => [m, async (...args: any[]) => {
    const prev = txMember; txMember = true;
    try { return await d[m](...args); } finally { txMember = prev; }
  }]));
  const txClient: any = {};
  for (const k of ['patientProfile', 'dependant', 'dashboardLayout', 'authSession', 'dataRequest', 'kvState', 'auditLog']) txClient[k] = wrapTxDelegate((delegates as any)[k]);
  return { prisma: delegates as any, state, events, ops, hooks, txStats: () => ({ txCalls, commits, rollbacks }) };
}

const prevEnv: Record<string, string | undefined> = {};
function setEnv(k: string, v: string | undefined) { if (!(k in prevEnv)) prevEnv[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }

function harness() {
  const db = makeDb();
  const growthFacts = { recordFact: jest.fn(async (_i: any) => undefined) };
  const markets = { assertLive: jest.fn(async () => ({})) };
  const sessions = { revokeAllForSub: jest.fn(async () => ({ count: 0 })) };
  const outbox = { register: jest.fn() };
  const providerAccess = { kiorlyPatientLink: () => ({ deleteMany: jest.fn(async (_a: any) => ({ count: 0 })) }) };
  const patients = new PatientService(db.prisma, providerAccess as never, sessions as never, outbox as never, markets as never, {} as never, growthFacts as never);
  patients.registerAnonymizer('synthetic-contributor', async (_sub: string) => { db.events.push('contributor'); });
  const registry = new PortRegistry();
  new SharedPortHandlers(registry, patients, {} as never, {} as never, {} as never, undefined, db.prisma).onModuleInit();
  const store = new MemoryPortStateStore();
  const transport = { call: jest.fn(async () => { throw new PortUnavailableError('PORT_NETWORK', 'down'); }) };
  const clients = new PortClients(registry, store, transport as never, undefined, undefined);
  const call = (op: string, input: unknown, key?: string) => clients.call('patient-identity' as never, op, input, key === undefined ? {} : { idempotencyKey: key });
  return { db, events: db.events, patients, registry, clients, call, growthFacts, markets, sessions, outbox, providerAccess, transport };
}

async function refusal(fn: () => Promise<unknown>): Promise<{ status: number; code: string; text: string }> {
  try { await fn(); } catch (e) {
    const x = e as any;
    const status = typeof x.getStatus === 'function' ? x.getStatus() : x.status;
    const resp = typeof x.getResponse === 'function' ? x.getResponse() : undefined;
    const code = (resp && resp.code) || x.code;
    return { status, code, text: `${x.message ?? ''} ${JSON.stringify(resp ?? x.extra ?? '')}` };
  }
  throw new Error('expected a refusal, the call resolved');
}

/** The legacy ensure-first step seeds the profile with these principal values (AuthUser shape). */
const PRINCIPAL = { phone: '+201000000001', name: 'Synth Guardian', locale: 'en' };
const CHILD = { nameEn: '  Synth   Child ', nameAr: 'طفل', dateOfBirth: '2015-05-05', gender: 'FEMALE', relationship: 'CHILD', evidence: 'SYNTH_EVIDENCE_4412' };
const SEED_PROFILE = { id: 'pp-g', phone: '+201000000001', email: null, nameEn: 'Synth Guardian', nameAr: null, dateOfBirth: null, gender: null, nationalIdEnc: null, nationalIdHash: null, preferredLocale: 'ar', market: 'EG', noShowCount: 0, deletedAt: null };
const SEED_DEPENDANT = { id: 'dep-seed', guardianSub: 'sub-g', nameEn: 'Synth Minor', nameAr: 'قاصر', dateOfBirth: new Date('2015-05-05T00:00:00.000Z'), gender: 'MALE', relationship: 'CHILD', evidence: 'SYNTH_EVIDENCE', expiresAt: new Date('2033-05-05T00:00:00.000Z'), deletedAt: null, createdAt: new Date('2026-01-01T00:00:00.000Z') };

describe('AH-C2 P12-12d: Dependant write commands on patient-identity + DW4 inside P12-11d W4', () => {
  const E = 'SEPARATION_PORT_PATIENT_IDENTITY_SERVE';
  const R = 'SEPARATION_PORT_PATIENT_IDENTITY_REMOTE';
  beforeAll(() => { setEnv(E, 'true'); setEnv(R, undefined); });
  afterAll(() => { for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  const seedProfile = (h: ReturnType<typeof harness>, sub = 'sub-g') => h.db.state.profiles.set(sub, { ...clone(SEED_PROFILE), id: `pp-${sub}`, sub });
  const seedDependant = (h: ReturnType<typeof harness>, over: Row = {}) => { const row = { ...clone(SEED_DEPENDANT), ...clone(over) }; h.db.state.dependants.push(row); return row; };
  const ledgerKeyOf = (sub: string, callId: string) => `patient-identity:dependant-add:${JSON.stringify([sub, callId])}`;

  // ───────────────────────────── definitions and registration ─────────────────────────────
  describe('port definitions and owner-only registration', () => {
    it('three additive mutating non-durable ops on patient-identity with the designed timeouts; P12-11d ops untouched', () => {
      const ops: any = (PORT_DEFS['patient-identity'] as any).ops;
      expect(ops.addDependant).toMatchObject({ mutating: true, timeoutMs: 8000 }); expect(ops.addDependant.durable).toBeFalsy();
      expect(ops.updateDependant).toMatchObject({ mutating: true, timeoutMs: 5000 }); expect(ops.updateDependant.durable).toBeFalsy();
      expect(ops.removeDependant).toMatchObject({ mutating: true, timeoutMs: 5000 }); expect(ops.removeDependant.durable).toBeFalsy();
      // the P12-11d write commands and the existing reads are untouched
      expect(ops.ensureProfile).toMatchObject({ mutating: true, timeoutMs: 5000 });
      expect(ops.updateProfile).toMatchObject({ mutating: true, timeoutMs: 10000 });
      expect(ops.incrementNoShow).toMatchObject({ mutating: true, timeoutMs: 5000 });
      expect(ops.performDeletion).toMatchObject({ mutating: true, timeoutMs: 15000 });
      expect(ops.guardianFacts).toMatchObject({ mutating: false, timeoutMs: 3000 });
      expect(ops.offboardingRevokeRelationships).toMatchObject({ mutating: true, timeoutMs: 10000 });
      // no standalone anonymisation command was added: DW4 stays inside W4
      expect(Object.keys(ops).filter((k) => /anonym|erase|purge|dw4/i.test(k))).toEqual([]);
    });

    it('requires an idempotency key on all three (PortClients refuses without it, before any handler)', async () => {
      const h = harness();
      for (const op of ['addDependant', 'updateDependant', 'removeDependant']) {
        const r = await refusal(() => h.call(op, {}));
        expect(r.status).toBe(400); expect(r.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
      }
      expect(h.db.ops).toHaveLength(0);
    });

    it('never queues a dependant command in the outbox when the owner is unavailable (non-durable)', async () => {
      setEnv(R, 'true');
      try {
        const h = harness();
        const bodies: Array<[string, unknown]> = [
          ['addDependant', { sub: 'sub-g', callId: 'c-1', dependant: { nameEn: 'Synth Child', dateOfBirth: '2015-05-05', relationship: 'CHILD' } }],
          ['updateDependant', { sub: 'sub-g', dependantId: 'dep-1', patch: { nameEn: 'Synth Updated' } }],
          ['removeDependant', { sub: 'sub-g', dependantId: 'dep-1' }],
        ];
        for (const [op, input] of bodies) {
          const r = await refusal(() => h.call(op, input, `k-${op}`));
          expect(r.code).toBe('PORT_NETWORK');
        }
        for (const op of ['addDependant', 'updateDependant', 'removeDependant']) expect(h.outbox.register).not.toHaveBeenCalledWith(expect.stringContaining(op), expect.anything());
        expect(h.outbox.register).not.toHaveBeenCalled();
        expect(h.db.txStats().txCalls).toBe(0);
        expect(h.db.ops).toHaveLength(0);
        expect(h.db.state.dependants).toHaveLength(0);
      } finally { setEnv(R, undefined); }
    });

    it('registers the three handlers ONLY on the serving owner; existing reads and P12-11d writes keep their registration', () => {
      setEnv(E, 'false');
      try {
        const h = harness();
        for (const op of ['addDependant', 'updateDependant', 'removeDependant']) expect(h.registry.has('patient-identity' as never, op)).toBe(false);
        expect(h.registry.has('patient-identity' as never, 'performDeletion')).toBe(false);
        expect(h.registry.has('patient-identity' as never, 'profileFacts')).toBe(true);
        expect(h.registry.has('patient-identity' as never, 'guardianFacts')).toBe(true);
        expect(h.registry.has('patient-identity' as never, 'guardianCheck')).toBe(true);
      } finally { setEnv(E, 'true'); }
      const h2 = harness();
      for (const op of ['addDependant', 'updateDependant', 'removeDependant']) expect(h2.registry.has('patient-identity' as never, op)).toBe(true);
      for (const op of ['ensureProfile', 'updateProfile', 'incrementNoShow', 'performDeletion']) expect(h2.registry.has('patient-identity' as never, op)).toBe(true);
      expect(h2.registry.has('patient-identity' as never, 'profileFacts')).toBe(true);
      expect(h2.registry.has('patient-identity' as never, 'guardianFacts')).toBe(true);
    });

    it('per-handler re-check: a handler registered while served refuses 404 PORT_NOT_SERVED after the flag flips off, before any command runs or writes', async () => {
      const h = harness(); seedProfile(h);
      seedDependant(h, { id: 'dep-recheck', guardianSub: 'sub-g', relationship: 'CHILD' });
      const ops = ['addDependant', 'updateDependant', 'removeDependant'] as const;
      for (const op of ops) expect(h.registry.has('patient-identity' as never, op)).toBe(true);
      const spies = ['addDependantCommand', 'updateDependantCommand', 'removeDependantCommand'].map((m) => jest.spyOn(h.patients as any, m));
      const inputs: Array<[typeof ops[number], unknown]> = [
        ['addDependant', { sub: 'sub-g', callId: 'call-recheck', principal: PRINCIPAL, dependant: CHILD }],
        ['updateDependant', { sub: 'sub-g', dependantId: 'dep-recheck', patch: { relationship: 'Sibling' } }],
        ['removeDependant', { sub: 'sub-g', dependantId: 'dep-recheck' }],
      ];
      setEnv(E, 'false');
      try {
        for (const [op, input] of inputs) {
          // the handler stays registered after the flip; the handler itself must re-check the flag on every call
          expect(h.registry.has('patient-identity' as never, op)).toBe(true);
          const handler = h.registry.get('patient-identity' as never, op);
          const r = await refusal(async () => handler(input, { port: 'patient-identity' as never, op, remote: false }));
          expect(r.status).toBe(404); expect(r.code).toBe('PORT_NOT_SERVED');
        }
        for (const s of spies) expect(s).not.toHaveBeenCalled();
        expect(h.db.ops).toHaveLength(0);
        expect(h.db.state.dependants).toHaveLength(1);
        expect(h.db.state.dependants[0]).toMatchObject({ id: 'dep-recheck', guardianSub: 'sub-g', relationship: 'CHILD', deletedAt: null });
        expect(h.db.state.kv.size).toBe(0);
      } finally { setEnv(E, 'true'); for (const s of spies) s.mockRestore(); }
    });
  });

  // ───────────────────────────── addDependant ─────────────────────────────
  describe('addDependant', () => {
    it('creates the dependant at the owner with the legacy fields + computed expiresAt and the durable ledger in the SAME transaction; answer is only { added, dependantId }', async () => {
      const h = harness();
      const out = await h.call('addDependant', { sub: 'sub-g', callId: 'call-1', principal: PRINCIPAL, dependant: CHILD }, 'dependant-add:sub-g:call-1');
      expect(out.added).toBe(true);
      expect(Object.keys(out).sort()).toEqual(['added', 'dependantId']);
      expect(h.db.state.dependants).toHaveLength(1);
      expect(out.dependantId).toBe(h.db.state.dependants[0]!.id);
      const row = h.db.state.dependants[0]!;
      expect(row).toMatchObject({ guardianSub: 'sub-g', nameEn: 'Synth Child', nameAr: 'طفل', gender: 'FEMALE', relationship: 'CHILD', evidence: 'SYNTH_EVIDENCE_4412', deletedAt: null });
      expect((row.dateOfBirth as Date).toISOString()).toBe('2015-05-05T00:00:00.000Z');
      expect((row.expiresAt as Date).toISOString()).toBe('2033-05-05T00:00:00.000Z');
      // the answer carries no name, DOB, gender, relationship, evidence or expiry (all sentinels are absent)
      const text = JSON.stringify(out);
      for (const sentinel of ['Synth', 'طفل', 'SYNTH_EVIDENCE_4412', '2015-05-05', '2033-05-05', 'FEMALE', 'CHILD', 'nameEn', 'nameAr', 'dateOfBirth', 'gender', 'evidence', 'relationship', 'expiresAt', 'deletedAt', 'guardianSub']) expect(text).not.toContain(sentinel);
      // legacy ensure-first: the profile was created from the principal seed and PatientRegistered fired once
      expect(h.db.state.profiles.get('sub-g')).toMatchObject({ sub: 'sub-g', phone: '+201000000001', nameEn: 'Synth Guardian', preferredLocale: 'en' });
      expect(h.growthFacts.recordFact).toHaveBeenCalledTimes(1);
      expect(h.growthFacts.recordFact).toHaveBeenCalledWith({ name: 'PatientRegistered', naturalKey: subRefOf('sub-g'), props: {} });
      // durable ledger: existing KvState table, value is only the opaque dependant id + a timestamp
      const key = ledgerKeyOf('sub-g', 'call-1');
      const ledger = h.db.state.kv.get(key)!;
      expect(ledger).toBeDefined();
      expect(Object.keys(ledger.value).sort()).toEqual(['at', 'dependantId']);
      expect(ledger.value.dependantId).toBe(out.dependantId);
      expect(h.db.state.kv.size).toBe(1);
      // one interactive owner transaction holds the ledger check, the create and the ledger write
      expect(h.db.txStats()).toEqual({ txCalls: 1, commits: 1, rollbacks: 0 });
      expect(h.db.ops.filter((o) => o.inTx).map((o) => o.name)).toEqual(['kvState.findUnique', 'dependant.create', 'kvState.create']);
      expect(h.db.ops.find((o) => o.name === 'kvState.create')!.args.data.key).toBe(key);
      const create = h.db.ops.find((o) => o.name === 'dependant.create')!;
      expect(create.args.data).toMatchObject({ guardianSub: 'sub-g', nameEn: 'Synth Child', nameAr: 'طفل', gender: 'FEMALE', relationship: 'CHILD', evidence: 'SYNTH_EVIDENCE_4412', dateOfBirth: new Date('2015-05-05T00:00:00.000Z'), expiresAt: new Date('2033-05-05T00:00:00.000Z') });
      // the key/business id and body are not echoed into the stored answer
      expect(JSON.stringify(ledger.value)).not.toContain('Synth');
    });

    it('an existing profile is reused (no second PatientRegistered, no profile create); optional minor fields stay null', async () => {
      const h = harness(); seedProfile(h);
      const out = await h.call('addDependant', { sub: 'sub-g', callId: 'call-min', dependant: { nameEn: 'Synth Child', dateOfBirth: '2015-05-05', relationship: 'CHILD' } }, 'dependant-add:sub-g:call-min');
      expect(out.added).toBe(true);
      expect(Object.keys(out).sort()).toEqual(['added', 'dependantId']);
      expect(h.growthFacts.recordFact).not.toHaveBeenCalled();
      expect(h.db.ops.filter((o) => o.name === 'patientProfile.create' || o.name === 'patientProfile.findUnique').map((o) => o.name)).toEqual(['patientProfile.findUnique']);
      const row = h.db.state.dependants[0]!;
      expect(row).toMatchObject({ guardianSub: 'sub-g', nameEn: 'Synth Child', nameAr: null, gender: null, relationship: 'CHILD', evidence: null, deletedAt: null });
      expect((row.expiresAt as Date).toISOString()).toBe('2033-05-05T00:00:00.000Z');
    });

    it('legacy parity: the command and the in-process addDependant produce the same row for the same valid input', async () => {
      const hLegacy = harness(); const hCmd = harness();
      const legacyRow = await (hLegacy.patients as any).addDependant({ sub: 'sub-g', ...PRINCIPAL }, clone(CHILD));
      const cmd = await hCmd.call('addDependant', { sub: 'sub-g', callId: 'parity-1', principal: PRINCIPAL, dependant: CHILD }, 'dependant-add:sub-g:parity-1');
      const cmdRow = hCmd.db.state.dependants[0]!;
      expect(cmdRow.id).toBe(cmd.dependantId);
      expect(legacyRow.id).toBe(hLegacy.db.state.dependants[0]!.id);
      for (const k of ['guardianSub', 'nameEn', 'nameAr', 'dateOfBirth', 'gender', 'relationship', 'evidence', 'expiresAt', 'deletedAt']) expect(cmdRow[k]).toEqual(legacyRow[k]);
      // the legacy ensure-first side effect is identical (profile + growth fact once)
      expect(hCmd.db.state.profiles.get('sub-g')).toMatchObject({ phone: PRINCIPAL.phone, nameEn: PRINCIPAL.name, preferredLocale: 'en' });
      expect(hLegacy.db.state.profiles.get('sub-g')).toMatchObject({ phone: PRINCIPAL.phone, nameEn: PRINCIPAL.name, preferredLocale: 'en' });
      expect(hCmd.growthFacts.recordFact).toHaveBeenCalledTimes(1);
      expect(hLegacy.growthFacts.recordFact).toHaveBeenCalledTimes(1);
    });

    it('gender:null, nameAr:null and evidence:null are accepted as legacy accepts them (optional DTO fields); gender is MALE|FEMALE or null only', async () => {
      const h = harness(); seedProfile(h);
      const out = await h.call('addDependant', { sub: 'sub-g', callId: 'call-nulls', dependant: { nameEn: 'Synth Child', nameAr: null, dateOfBirth: '2015-05-05', gender: null, relationship: 'OTHER', evidence: null } }, 'dependant-add:sub-g:call-nulls');
      expect(out.added).toBe(true);
      const row = h.db.state.dependants[0]!;
      expect(row).toMatchObject({ nameEn: 'Synth Child', nameAr: null, gender: null, relationship: 'OTHER', evidence: null });
    });

    it('keeps the legacy owner-side rules and codes after the ensure-first step: real name, real DOB, under 18; nothing is written on refusal', async () => {
      const h = harness(); seedProfile(h);
      const cases: Array<[Row, string]> = [
        [{ nameEn: 'unknown', dateOfBirth: '2015-05-05', relationship: 'CHILD' }, 'PERSON_NAME_INVALID'],
        [{ nameEn: '   ', dateOfBirth: '2015-05-05', relationship: 'CHILD' }, 'PERSON_NAME_INVALID'],
        [{ nameEn: 'Synth Child', nameAr: 'unknown', dateOfBirth: '2015-05-05', relationship: 'CHILD' }, 'PERSON_NAME_INVALID'],
        [{ nameEn: 'Synth Child', nameAr: '   ', dateOfBirth: '2015-05-05', relationship: 'CHILD' }, 'PERSON_NAME_INVALID'],
        [{ nameEn: 'Synth Child', dateOfBirth: '2026-02-31', relationship: 'CHILD' }, 'INVALID_DOB'],
        [{ nameEn: 'Synth Child', dateOfBirth: 'not-a-date', relationship: 'CHILD' }, 'INVALID_DOB'],
        [{ nameEn: 'Synth Child', dateOfBirth: '2999-01-01', relationship: 'CHILD' }, 'INVALID_DOB'],
        [{ nameEn: 'Synth Child', dateOfBirth: '2000-01-01', relationship: 'CHILD' }, 'DEPENDANT_ADULT'],
        [{ nameEn: 'Synth Child', dateOfBirth: '2008-12-26', relationship: 'CHILD' }, 'DEPENDANT_ADULT'],
      ];
      for (let i = 0; i < cases.length; i++) {
        const [dependant, code] = cases[i]!;
        const r = await refusal(() => h.call('addDependant', { sub: 'sub-g', callId: `bad-${i}`, dependant }, `dependant-add:sub-g:bad-${i}`));
        expect(r.status).toBe(400); expect(r.code).toBe(code);
      }
      expect(h.db.state.dependants).toHaveLength(0);
      expect(h.db.state.kv.size).toBe(0); // no ledger row is burnt by a refused add
      expect(h.db.txStats().txCalls).toBe(0);
    });

    it('ensure-first on a first call: a semantic refusal may still create the profile and fire PatientRegistered once (legacy order), and writes no dependant', async () => {
      const h = harness();
      const r = await refusal(() => h.call('addDependant', { sub: 'sub-new', callId: 'call-first', dependant: { nameEn: 'unknown', dateOfBirth: '2015-05-05', relationship: 'CHILD' } }, 'dependant-add:sub-new:call-first'));
      expect(r.status).toBe(400); expect(r.code).toBe('PERSON_NAME_INVALID');
      expect(h.db.state.profiles.has('sub-new')).toBe(true);
      expect(h.growthFacts.recordFact).toHaveBeenCalledTimes(1);
      expect(h.db.state.dependants).toHaveLength(0);
      expect(h.db.state.kv.size).toBe(0);
      expect(h.db.txStats().txCalls).toBe(0);
    });

    it('closed input: unknown keys (top-level, principal, dependant), wrong types, over-long values and bad enums refuse 400 before ANY query; no value echo', async () => {
      const h = harness(); seedProfile(h);
      const base = { sub: 'sub-g', callId: 'call-bad', dependant: { nameEn: 'Synth Child', dateOfBirth: '2015-05-05', relationship: 'CHILD' } };
      const d = (over: Row) => ({ ...base, dependant: { ...base.dependant, ...over } });
      const bads: any[] = [
        undefined, null, [], {},
        { sub: 'sub-g' }, { sub: 'sub-g', callId: '', dependant: base.dependant }, { sub: 'sub-g', callId: 'a b', dependant: base.dependant }, { sub: 'sub-g', callId: 'x'.repeat(81), dependant: base.dependant },
        { ...base, extra: true }, { ...base, where: { sub: 'sub-g' } }, { ...base, data: {} }, { ...base, principal: 'x' }, { ...base, principal: { email: 'a@b.test' } }, { ...base, principal: { phone: 1 } }, { ...base, principal: { phone: '1'.repeat(33) } }, { ...base, principal: { name: 'n'.repeat(121) } }, { ...base, principal: { locale: 'l'.repeat(36) } },
        { sub: 'sub-g', callId: 'c' }, { ...base, dependant: null }, { ...base, dependant: [] }, { ...base, dependant: 'x' },
        { sub: '', callId: 'c', dependant: base.dependant }, { sub: '   ', callId: 'c', dependant: base.dependant }, { sub: 's'.repeat(201), callId: 'c', dependant: base.dependant }, { sub: 'sub-g', callId: 7, dependant: base.dependant },
        d({ extra: 1 }), d({ id: 'dep-forged' }), d({ guardianSub: 'sub-other' }), d({ expiresAt: '2033-01-01' }), d({ deletedAt: null }), d({ createdAt: '2020-01-01' }),
        d({ nameEn: 5 }), d({ nameEn: undefined }), d({ nameEn: 'n'.repeat(121) }), d({ nameAr: 5 }), d({ nameAr: 'n'.repeat(121) }),
        d({ dateOfBirth: 5 }), d({ dateOfBirth: undefined }), d({ dateOfBirth: 'd'.repeat(33) }),
        d({ gender: 'X' }), d({ gender: 'male' }), d({ gender: 'Female' }), d({ gender: 7 }), d({ gender: true }),
        d({ relationship: 'FRIEND' }), d({ relationship: 'child' }), d({ relationship: undefined }), d({ relationship: 7 }),
        d({ evidence: 5 }), d({ evidence: 'e'.repeat(257) }),
      ];
      for (let i = 0; i < bads.length; i++) {
        const r = await refusal(() => h.call('addDependant', bads[i], `k-add-bad-${i}`));
        expect(r.status).toBe(400); expect(r.code).toBe('INVALID_INPUT');
      }
      expect(h.db.ops).toHaveLength(0);
      expect(h.db.state.dependants).toHaveLength(0);
      expect(h.db.state.kv.size).toBe(0);
      const sentinel = 'SENTINEL_CHILD_9137';
      const echoed = await refusal(() => h.call('addDependant', { ...base, callId: 'call-echo', dependant: { ...base.dependant, evidence: sentinel.repeat(20) } }, 'k-add-echo'));
      expect(echoed.status).toBe(400); expect(echoed.code).toBe('INVALID_INPUT');
      expect(echoed.text).not.toContain(sentinel);
      const echoed2 = await refusal(() => h.call('addDependant', { ...base, callId: 'call-echo2', dependant: { ...base.dependant, nameEn: sentinel.repeat(10) } }, 'k-add-echo2'));
      expect(echoed2.status).toBe(400); expect(echoed2.code).toBe('INVALID_INPUT');
      expect(echoed2.text).not.toContain(sentinel);
      expect(h.db.ops).toHaveLength(0);
    });

    it('transport replay: same key+body runs the handler once and returns the identical stored answer; same key+different body is 409', async () => {
      const h = harness(); seedProfile(h);
      const body = { sub: 'sub-g', callId: 'call-rep', dependant: { nameEn: 'Synth Child', dateOfBirth: '2015-05-05', relationship: 'CHILD' } };
      const a = await h.call('addDependant', body, 'dependant-add:sub-g:call-rep');
      const b = await h.call('addDependant', body, 'dependant-add:sub-g:call-rep');
      expect(a.added).toBe(true); expect(b).toEqual(a);
      expect(h.db.txStats().txCalls).toBe(1);
      expect(h.db.state.dependants).toHaveLength(1);
      const r = await refusal(() => h.call('addDependant', { ...body, dependant: { ...body.dependant, nameEn: 'Changed Child' } }, 'dependant-add:sub-g:call-rep'));
      expect(r.status).toBe(409); expect(r.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(h.db.txStats().txCalls).toBe(1);
      expect(h.db.state.dependants).toHaveLength(1);
    });

    it('durable idempotency beyond the transport TTL: the same callId with a NEW transport key replays { added:false, dependantId } from the KvState ledger and creates nothing; a new callId is a new add', async () => {
      const h = harness(); seedProfile(h);
      const body = { sub: 'sub-g', callId: 'call-ttl', dependant: { nameEn: 'Synth Child', dateOfBirth: '2015-05-05', relationship: 'CHILD' } };
      const first = await h.call('addDependant', body, 'dependant-add:sub-g:call-ttl');
      expect(first.added).toBe(true);
      // same logical call, new transport key (a 24 h TTL expired or the stored transport answer was lost): the handler runs, the ledger answers
      const second = await h.call('addDependant', body, 'dependant-add:sub-g:call-ttl:retry-by-another-layer');
      expect(second).toEqual({ added: false, dependantId: first.dependantId });
      expect(Object.keys(second).sort()).toEqual(['added', 'dependantId']);
      expect(h.db.txStats()).toEqual({ txCalls: 2, commits: 2, rollbacks: 0 });
      expect(h.db.ops.filter((o) => o.name === 'dependant.create')).toHaveLength(1);
      expect(h.db.ops.filter((o) => o.name === 'kvState.create')).toHaveLength(1);
      expect(h.db.state.dependants).toHaveLength(1);
      // the ledger replay ran no write: only the ledger read inside the second transaction
      const secondTxOps = h.db.ops.filter((o) => o.inTx).slice(3).map((o) => o.name);
      expect(secondTxOps).toEqual(['kvState.findUnique']);
      // a NEW logical call (new callId) is a new dependant, even with the same minor data
      const third = await h.call('addDependant', { ...body, callId: 'call-ttl-2' }, 'dependant-add:sub-g:call-ttl-2');
      expect(third.added).toBe(true);
      expect(third.dependantId).not.toBe(first.dependantId);
      expect(h.db.state.dependants).toHaveLength(2);
    });

    it('P2002 race: the loser transaction (its create already done) rolls back completely and re-reads the committed ledger: { added:false, dependantId } with no second row', async () => {
      const h = harness(); seedProfile(h);
      const key = ledgerKeyOf('sub-g', 'call-race');
      // a concurrent winner already committed the ledger row; this execution's first ledger read misses it
      h.db.state.kv.set(key, { key, value: { dependantId: 'dep-winner', at: '2026-12-27T00:00:00.000Z' }, updatedAt: new Date() });
      h.db.hooks.hideKvOnce = true;
      const out = await h.call('addDependant', { sub: 'sub-g', callId: 'call-race', dependant: { nameEn: 'Synth Child', dateOfBirth: '2015-05-05', relationship: 'CHILD' } }, 'dependant-add:sub-g:call-race');
      expect(out).toEqual({ added: false, dependantId: 'dep-winner' });
      expect(h.db.state.dependants).toHaveLength(0); // the loser's insert was rolled back with its transaction
      expect(h.db.txStats()).toEqual({ txCalls: 1, commits: 0, rollbacks: 1 });
      expect(h.db.events).toEqual(['tx:begin', 'tx:rollback']);
      expect(h.db.ops.filter((o) => o.inTx).map((o) => o.name)).toEqual(['kvState.findUnique', 'dependant.create', 'kvState.create']);
    });

    it('an unreadable ledger value for the same (sub, callId) is 409 DEPENDANT_ADD_KEY_REUSED with no write', async () => {
      const h = harness(); seedProfile(h);
      const key = ledgerKeyOf('sub-g', 'call-corrupt');
      h.db.state.kv.set(key, { key, value: { oops: true }, updatedAt: new Date() });
      const r = await refusal(() => h.call('addDependant', { sub: 'sub-g', callId: 'call-corrupt', dependant: { nameEn: 'Synth Child', dateOfBirth: '2015-05-05', relationship: 'CHILD' } }, 'dependant-add:sub-g:call-corrupt'));
      expect(r.status).toBe(409); expect(r.code).toBe('DEPENDANT_ADD_KEY_REUSED');
      expect(h.db.state.dependants).toHaveLength(0);
      expect(h.db.txStats()).toEqual({ txCalls: 1, commits: 0, rollbacks: 1 });
    });
  });

  // ───────────────────────────── updateDependant ─────────────────────────────
  describe('updateDependant', () => {
    it('applies the normalised patch at the owner to the guardian-owned live row only; answer is only { updated:true, dependantId }', async () => {
      const h = harness(); seedProfile(h); seedDependant(h, { id: 'dep-u', nameEn: 'Old Name', nameAr: 'قديم', gender: 'MALE', relationship: 'CHILD' });
      const out = await h.call('updateDependant', { sub: 'sub-g', dependantId: 'dep-u', patch: { nameEn: '  Synth   Updated ', nameAr: 'محدث', gender: 'FEMALE', relationship: 'OTHER' } }, 'dependant-update:sub-g:dep-u:call-1');
      expect(out).toEqual({ updated: true, dependantId: 'dep-u' });
      expect(Object.keys(out).sort()).toEqual(['dependantId', 'updated']);
      const row = h.db.state.dependants[0]!;
      expect(row).toMatchObject({ id: 'dep-u', guardianSub: 'sub-g', nameEn: 'Synth Updated', nameAr: 'محدث', gender: 'FEMALE', relationship: 'OTHER', deletedAt: null });
      // untouched columns
      expect((row.dateOfBirth as Date).toISOString()).toBe('2015-05-05T00:00:00.000Z');
      expect(row.evidence).toBe('SYNTH_EVIDENCE');
      const upd = h.db.ops.filter((o) => o.name === 'dependant.updateMany');
      expect(upd).toHaveLength(1);
      expect(upd[0]!.args).toEqual({ where: { id: 'dep-u', guardianSub: 'sub-g', deletedAt: null }, data: { nameEn: 'Synth Updated', nameAr: 'محدث', gender: 'FEMALE', relationship: 'OTHER' } });
      // the narrow answer needs no row read back (no minor data leaves the owner on update)
      expect(h.db.ops.filter((o) => o.name === 'dependant.findUnique' || o.name === 'dependant.findFirst')).toHaveLength(0);
      const text = JSON.stringify(out);
      for (const sentinel of ['Synth', 'محدث', 'FEMALE', 'OTHER', 'nameEn', 'gender', 'relationship', 'dateOfBirth', 'expiresAt', 'evidence']) expect(text).not.toContain(sentinel);
    });

    it('legacy normalisation and clears: gender:null and nameAr:null clear (nullable columns), nameAr "" stays "", relationship is any bounded string, empty patch is the legacy no-op update', async () => {
      const h = harness(); seedProfile(h); seedDependant(h, { id: 'dep-u', gender: 'MALE', nameAr: 'قديم', relationship: 'CHILD' });
      let out = await h.call('updateDependant', { sub: 'sub-g', dependantId: 'dep-u', patch: { gender: null, nameAr: null } }, 'dependant-update:sub-g:dep-u:c1');
      expect(out).toEqual({ updated: true, dependantId: 'dep-u' });
      let row = h.db.state.dependants[0]!;
      expect(row.gender).toBeNull(); expect(row.nameAr).toBeNull();
      expect(h.db.ops.filter((o) => o.name === 'dependant.updateMany')[0]!.args.data).toEqual({ gender: null, nameAr: null });
      // DependantPatch has no IsIn and no case normalisation on relationship (legacy DTO quirk): a mixed-case non-enum value is written exactly as sent
      out = await h.call('updateDependant', { sub: 'sub-g', dependantId: 'dep-u', patch: { nameAr: '', relationship: 'Sibling' } }, 'dependant-update:sub-g:dep-u:c2');
      expect(out).toEqual({ updated: true, dependantId: 'dep-u' });
      row = h.db.state.dependants[0]!;
      expect(row.nameAr).toBe(''); expect(row.relationship).toBe('Sibling');
      expect(h.db.ops.filter((o) => o.name === 'dependant.updateMany')[1]!.args.data).toEqual({ nameAr: '', relationship: 'Sibling' });
      out = await h.call('updateDependant', { sub: 'sub-g', dependantId: 'dep-u', patch: {} }, 'dependant-update:sub-g:dep-u:c3');
      expect(out).toEqual({ updated: true, dependantId: 'dep-u' });
      expect(h.db.ops.filter((o) => o.name === 'dependant.updateMany')[2]!.args.data).toEqual({});
      expect(row.nameEn).toBe('Synth Minor'); expect(row.gender).toBeNull();
    });

    it('keeps the legacy owner-side name rules and codes: PERSON_NAME_INVALID for an empty, whitespace-only, placeholder or invalid nameEn / nameAr; nothing is written', async () => {
      const h = harness(); seedProfile(h); seedDependant(h, { id: 'dep-u', nameEn: 'Synth Minor', nameAr: 'قاصر', gender: 'MALE' });
      const cases: Array<[Row, string]> = [
        [{ nameEn: '' }, 'PERSON_NAME_INVALID'],
        [{ nameEn: '   ' }, 'PERSON_NAME_INVALID'],
        [{ nameEn: 'unknown' }, 'PERSON_NAME_INVALID'],
        [{ nameEn: 'a' }, 'PERSON_NAME_INVALID'],
        [{ nameAr: '   ' }, 'PERSON_NAME_INVALID'],
        [{ nameAr: 'unknown' }, 'PERSON_NAME_INVALID'],
      ];
      for (let i = 0; i < cases.length; i++) {
        const [patch, code] = cases[i]!;
        const r = await refusal(() => h.call('updateDependant', { sub: 'sub-g', dependantId: 'dep-u', patch }, `dependant-update:sub-g:dep-u:bad-${i}`));
        expect(r.status).toBe(400); expect(r.code).toBe(code);
      }
      expect(h.db.ops).toHaveLength(0);
      expect(h.db.state.dependants[0]).toMatchObject({ nameEn: 'Synth Minor', nameAr: 'قاصر', gender: 'MALE' });
    });

    it('a missing id, another guardian\'s row or a soft-deleted row is the legacy 404 DEPENDANT_NOT_FOUND and nothing changes', async () => {
      const h = harness(); seedProfile(h, 'sub-g'); seedProfile(h, 'sub-other');
      seedDependant(h, { id: 'dep-other', guardianSub: 'sub-other', nameEn: 'Other Minor' });
      seedDependant(h, { id: 'dep-gone', guardianSub: 'sub-g', nameEn: 'Gone Minor', deletedAt: new Date('2026-01-01T00:00:00.000Z') });
      for (const id of ['dep-missing', 'dep-other', 'dep-gone']) {
        const r = await refusal(() => h.call('updateDependant', { sub: 'sub-g', dependantId: id, patch: { nameEn: 'Synth Changed' } }, `dependant-update:sub-g:${id}:c1`));
        expect(r.status).toBe(404); expect(r.code).toBe('DEPENDANT_NOT_FOUND');
      }
      expect(h.db.state.dependants.find((d) => d.id === 'dep-other')!.nameEn).toBe('Other Minor');
      expect(h.db.state.dependants.find((d) => d.id === 'dep-gone')!.nameEn).toBe('Gone Minor');
      expect(h.db.state.dependants.find((d) => d.id === 'dep-gone')!.deletedAt).toEqual(new Date('2026-01-01T00:00:00.000Z'));
      expect(h.db.ops.every((o) => o.name === 'dependant.updateMany')).toBe(true); // only scoped updates were attempted; no read
    });

    it('legacy parity: the command and the in-process updateDependant leave the same row for the same valid patch', async () => {
      const hLegacy = harness(); const hCmd = harness();
      for (const h of [hLegacy, hCmd]) { seedProfile(h); seedDependant(h, { id: 'dep-p', nameEn: 'Old Name', nameAr: 'قديم', gender: 'MALE', relationship: 'CHILD' }); }
      const patch = { nameEn: '  Synth   Updated ', nameAr: 'محدث', gender: 'FEMALE', relationship: 'OTHER' };
      const legacyRow = await (hLegacy.patients as any).updateDependant('sub-g', 'dep-p', clone(patch));
      const cmd = await hCmd.call('updateDependant', { sub: 'sub-g', dependantId: 'dep-p', patch }, 'dependant-update:sub-g:dep-p:parity');
      expect(cmd).toEqual({ updated: true, dependantId: 'dep-p' });
      for (const k of ['nameEn', 'nameAr', 'gender', 'relationship', 'dateOfBirth', 'evidence', 'expiresAt', 'deletedAt', 'guardianSub']) expect(hCmd.db.state.dependants[0]![k]).toEqual(legacyRow[k]);
      // legacy clear parity: gender:null / nameAr:null go through for both paths
      await (hLegacy.patients as any).updateDependant('sub-g', 'dep-p', { gender: null, nameAr: null });
      await hCmd.call('updateDependant', { sub: 'sub-g', dependantId: 'dep-p', patch: { gender: null, nameAr: null } }, 'dependant-update:sub-g:dep-p:parity-clear');
      expect(hCmd.db.state.dependants[0]!.gender).toBeNull(); expect(hCmd.db.state.dependants[0]!.nameAr).toBeNull();
      expect(hLegacy.db.state.dependants[0]!.gender).toBeNull(); expect(hLegacy.db.state.dependants[0]!.nameAr).toBeNull();
    });

    it('replay: same key+body runs one update and returns the identical answer; a retry with a new key is the same absolute assignment; same key+different patch is 409', async () => {
      const h = harness(); seedProfile(h); seedDependant(h, { id: 'dep-r' });
      const body = { sub: 'sub-g', dependantId: 'dep-r', patch: { nameEn: 'Synth Once' } };
      const a = await h.call('updateDependant', body, 'dependant-update:sub-g:dep-r:c1');
      const b = await h.call('updateDependant', body, 'dependant-update:sub-g:dep-r:c1');
      expect(a).toEqual({ updated: true, dependantId: 'dep-r' }); expect(b).toEqual(a);
      expect(h.db.ops.filter((o) => o.name === 'dependant.updateMany')).toHaveLength(1);
      const c = await h.call('updateDependant', body, 'dependant-update:sub-g:dep-r:c2');
      expect(c).toEqual(a);
      expect(h.db.ops.filter((o) => o.name === 'dependant.updateMany')).toHaveLength(2);
      expect(h.db.state.dependants[0]!.nameEn).toBe('Synth Once');
      const r = await refusal(() => h.call('updateDependant', { ...body, patch: { nameEn: 'Synth Twice' } }, 'dependant-update:sub-g:dep-r:c1'));
      expect(r.status).toBe(409); expect(r.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(h.db.ops.filter((o) => o.name === 'dependant.updateMany')).toHaveLength(2);
      expect(h.db.state.dependants[0]!.nameEn).toBe('Synth Once');
    });

    it('closed input: unknown top-level/patch keys (id, guardianSub, deletedAt, dateOfBirth, evidence, expiresAt, where, data), wrong types, over-long values and bad gender refuse 400 before ANY query; no value echo', async () => {
      const h = harness(); seedProfile(h); seedDependant(h, { id: 'dep-u' });
      const base = { sub: 'sub-g', dependantId: 'dep-u', patch: { nameEn: 'Synth Updated' } };
      const p = (patch: any) => ({ ...base, patch });
      const bads: any[] = [
        undefined, null, [], {},
        { sub: 'sub-g' }, { sub: 'sub-g', patch: {} }, { sub: 'sub-g', dependantId: 'dep-u' },
        { ...base, extra: 1 }, { ...base, where: { id: 'dep-other' } }, { ...base, data: {} }, { ...base, id: 'dep-other' },
        { sub: '', dependantId: 'dep-u', patch: {} }, { sub: '   ', dependantId: 'dep-u', patch: {} }, { sub: 's'.repeat(201), dependantId: 'dep-u', patch: {} },
        { sub: 'sub-g', dependantId: '', patch: {} }, { sub: 'sub-g', dependantId: 'dep/u', patch: {} }, { sub: 'sub-g', dependantId: 'x'.repeat(129), patch: {} }, { sub: 'sub-g', dependantId: 7, patch: {} },
        p('x'), p([]), p(null),
        p({ id: 'dep-other' }), p({ guardianSub: 'sub-other' }), p({ deletedAt: null }), p({ dateOfBirth: '2012-01-01' }), p({ evidence: 'x' }), p({ expiresAt: '2033-01-01' }), p({ createdAt: '2020-01-01' }),
        p({ nameEn: null }), p({ nameEn: 5 }), p({ nameEn: 'n'.repeat(121) }),
        p({ nameAr: 5 }), p({ nameAr: 'n'.repeat(121) }),
        p({ relationship: null }), p({ relationship: 5 }), p({ relationship: 'r'.repeat(33) }),
        p({ gender: 'X' }), p({ gender: 'OTHER' }), p({ gender: 'male' }), p({ gender: 'Female' }), p({ gender: 7 }), p({ gender: true }),
        JSON.parse('{"sub":"sub-g","dependantId":"dep-u","patch":{"__proto__":{"x":1}}}'),
      ];
      for (let i = 0; i < bads.length; i++) {
        const r = await refusal(() => h.call('updateDependant', bads[i], `k-upd-bad-${i}`));
        expect(r.status).toBe(400); expect(r.code).toBe('INVALID_INPUT');
      }
      expect(h.db.ops).toHaveLength(0);
      expect(h.db.state.dependants[0]!.nameEn).toBe('Synth Minor');
      const sentinel = 'SENTINEL_UPDATE_5512';
      const echoed = await refusal(() => h.call('updateDependant', { ...base, patch: { nameEn: sentinel.repeat(10) } }, 'k-upd-echo'));
      expect(echoed.status).toBe(400); expect(echoed.code).toBe('INVALID_INPUT');
      expect(echoed.text).not.toContain(sentinel);
      const echoed2 = await refusal(() => h.call('updateDependant', { ...base, patch: { nameEn: 'unknown' } }, 'k-upd-echo2'));
      expect(echoed2.status).toBe(400); expect(echoed2.code).toBe('PERSON_NAME_INVALID');
      expect(echoed2.text).not.toContain('unknown');
      expect(h.db.ops).toHaveLength(0);
    });
  });

  // ───────────────────────────── removeDependant ─────────────────────────────
  describe('removeDependant', () => {
    it('soft-deletes only the guardian-owned live row (plain legacy soft delete, never anonymisation); answer is only { removed:true, dependantId }', async () => {
      const h = harness(); seedProfile(h);
      seedDependant(h, { id: 'dep-rm', nameEn: 'Synth Minor', nameAr: 'قاصر' });
      seedDependant(h, { id: 'dep-keep', nameEn: 'Synth Kept' });
      seedDependant(h, { id: 'dep-other-rm', guardianSub: 'sub-other', nameEn: 'Other Minor' });
      const out = await h.call('removeDependant', { sub: 'sub-g', dependantId: 'dep-rm' }, 'dependant-remove:sub-g:dep-rm:c1');
      expect(out).toEqual({ removed: true, dependantId: 'dep-rm' });
      expect(Object.keys(out).sort()).toEqual(['dependantId', 'removed']);
      const row = h.db.state.dependants.find((d) => d.id === 'dep-rm')!;
      expect(row.deletedAt).toBeInstanceOf(Date);
      expect(row.nameEn).toBe('Synth Minor'); expect(row.nameAr).toBe('قاصر'); expect(row.gender).toBe('MALE'); // only deletedAt changes
      const upd = h.db.ops.filter((o) => o.name === 'dependant.updateMany');
      expect(upd).toHaveLength(1);
      expect(upd[0]!.args).toEqual({ where: { id: 'dep-rm', guardianSub: 'sub-g', deletedAt: null }, data: { deletedAt: expect.any(Date) } });
      expect(h.db.state.dependants.find((d) => d.id === 'dep-keep')!.deletedAt).toBeNull();
      expect(h.db.state.dependants.find((d) => d.id === 'dep-other-rm')!.deletedAt).toBeNull();
      expect(h.db.state.dependants.find((d) => d.id === 'dep-keep')!.nameEn).toBe('Synth Kept');
      expect(h.db.ops.filter((o) => o.name === 'dependant.findUnique')).toHaveLength(0);
      expect(h.db.txStats().txCalls).toBe(0);
      const text = JSON.stringify(out);
      for (const sentinel of ['Synth', 'قاصر', 'nameEn', 'deletedAt', 'expiresAt', 'guardianSub']) expect(text).not.toContain(sentinel);
    });

    it('durable idempotency on the row state: a repeat for the same guardian answers { removed:false } with NO rewrite (deletedAt keeps its first value); an unknown id or another guardian\'s row is 404', async () => {
      const h = harness(); seedProfile(h, 'sub-g'); seedProfile(h, 'sub-other');
      seedDependant(h, { id: 'dep-rm', nameEn: 'Synth Minor', nameAr: 'قاصر' });
      seedDependant(h, { id: 'dep-other', guardianSub: 'sub-other' });
      seedDependant(h, { id: 'dep-other-deleted', guardianSub: 'sub-other', deletedAt: new Date('2026-01-01T00:00:00.000Z') });
      const first = await h.call('removeDependant', { sub: 'sub-g', dependantId: 'dep-rm' }, 'dependant-remove:sub-g:dep-rm:c1');
      const stamp = (h.db.state.dependants.find((d) => d.id === 'dep-rm')!.deletedAt as Date).getTime();
      // a NEW transport key (after the TTL / lost transport answer) runs the handler again: the row state answers, zero writes
      const again = await h.call('removeDependant', { sub: 'sub-g', dependantId: 'dep-rm' }, 'dependant-remove:sub-g:dep-rm:c2');
      expect(first).toEqual({ removed: true, dependantId: 'dep-rm' });
      expect(again).toEqual({ removed: false, dependantId: 'dep-rm' });
      expect((h.db.state.dependants.find((d) => d.id === 'dep-rm')!.deletedAt as Date).getTime()).toBe(stamp);
      // both executions attempted the scoped updateMany, only the first matched; the second used one projection-only read
      expect(h.db.ops.filter((o) => o.name === 'dependant.updateMany')).toHaveLength(2);
      const reads = h.db.ops.filter((o) => o.name === 'dependant.findUnique');
      expect(reads).toHaveLength(1);
      expect(reads[0]!.args.select).toEqual({ guardianSub: true, deletedAt: true }); // never reads a name, DOB, gender or evidence back
      for (const id of ['dep-missing', 'dep-other', 'dep-other-deleted']) {
        const r = await refusal(() => h.call('removeDependant', { sub: 'sub-g', dependantId: id }, `dependant-remove:sub-g:${id}:c1`));
        expect(r.status).toBe(404); expect(r.code).toBe('DEPENDANT_NOT_FOUND');
      }
      expect(h.db.state.dependants.find((d) => d.id === 'dep-other')!.deletedAt).toBeNull();
      expect(h.db.state.dependants.find((d) => d.id === 'dep-other-deleted')!.deletedAt).toEqual(new Date('2026-01-01T00:00:00.000Z'));
      expect(h.db.state.dependants.find((d) => d.id === 'dep-other')!.nameEn).toBe('Synth Minor');
    });

    it('transport replay: same key+body returns the stored { removed:true } with no second handler run; same key+different body is 409', async () => {
      const h = harness(); seedProfile(h); seedDependant(h, { id: 'dep-r' }); seedDependant(h, { id: 'dep-other' });
      const body = { sub: 'sub-g', dependantId: 'dep-r' };
      const a = await h.call('removeDependant', body, 'dependant-remove:sub-g:dep-r:c1');
      const b = await h.call('removeDependant', body, 'dependant-remove:sub-g:dep-r:c1');
      expect(a).toEqual({ removed: true, dependantId: 'dep-r' }); expect(b).toEqual(a);
      expect(h.db.ops.filter((o) => o.name === 'dependant.updateMany')).toHaveLength(1);
      const r = await refusal(() => h.call('removeDependant', { sub: 'sub-g', dependantId: 'dep-other' }, 'dependant-remove:sub-g:dep-r:c1'));
      expect(r.status).toBe(409); expect(r.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(h.db.ops.filter((o) => o.name === 'dependant.updateMany')).toHaveLength(1);
      expect(h.db.state.dependants.find((d) => d.id === 'dep-other')!.deletedAt).toBeNull();
    });

    it('closed input: missing/blank/bad sub or dependantId, unknown keys (guardianSub, deletedAt, where, ...) and wrong types refuse 400 before ANY query', async () => {
      const h = harness(); seedProfile(h); seedDependant(h, { id: 'dep-rm' });
      const bads: any[] = [
        undefined, null, [], {},
        { sub: 'sub-g' }, { dependantId: 'dep-rm' },
        { sub: '', dependantId: 'dep-rm' }, { sub: '   ', dependantId: 'dep-rm' }, { sub: 's'.repeat(201), dependantId: 'dep-rm' },
        { sub: 'sub-g', dependantId: '' }, { sub: 'sub-g', dependantId: '   ' }, { sub: 'sub-g', dependantId: 'dep rm' }, { sub: 'sub-g', dependantId: 'dep/rm' }, { sub: 'sub-g', dependantId: 'x'.repeat(129) }, { sub: 'sub-g', dependantId: 7 }, { sub: 'sub-g', dependantId: null },
        { sub: 'sub-g', dependantId: 'dep-rm', extra: 1 }, { sub: 'sub-g', dependantId: 'dep-rm', guardianSub: 'sub-other' }, { sub: 'sub-g', dependantId: 'dep-rm', deletedAt: null }, { sub: 'sub-g', dependantId: 'dep-rm', where: { id: 'dep-rm' } }, { sub: 'sub-g', dependantId: 'dep-rm', data: {} },
        JSON.parse('{"sub":"sub-g","dependantId":"dep-rm","__proto__":{"x":1}}'),
      ];
      for (let i = 0; i < bads.length; i++) {
        const r = await refusal(() => h.call('removeDependant', bads[i], `k-rm-bad-${i}`));
        expect(r.status).toBe(400); expect(r.code).toBe('INVALID_INPUT');
      }
      expect(h.db.ops).toHaveLength(0);
      expect(h.db.state.dependants[0]!.deletedAt).toBeNull();
      const out = await h.call('removeDependant', { sub: 'sub-g', dependantId: 'dep-rm' }, 'dependant-remove:sub-g:dep-rm:shape');
      expect(Object.keys(out).sort()).toEqual(['dependantId', 'removed']);
    });

    it('the legacy in-process dependant methods are untouched: removeDependant still answers { ok:true } then 404 DEPENDANT_NOT_FOUND on a repeat', async () => {
      const h = harness(); seedProfile(h); seedDependant(h, { id: 'dep-l' });
      const svc = h.patients as any;
      for (const m of ['addDependant', 'updateDependant', 'removeDependant', 'addDependantCommand', 'updateDependantCommand', 'removeDependantCommand']) expect(typeof svc[m]).toBe('function');
      expect(svc.addDependant).not.toBe(svc.addDependantCommand);
      expect(svc.updateDependant).not.toBe(svc.updateDependantCommand);
      expect(svc.removeDependant).not.toBe(svc.removeDependantCommand);
      expect(await svc.removeDependant('sub-g', 'dep-l')).toEqual({ ok: true });
      const r = await refusal(async () => svc.removeDependant('sub-g', 'dep-l'));
      expect(r.status).toBe(404); expect(r.code).toBe('DEPENDANT_NOT_FOUND');
    });
  });

  // ───────────────────────────── DW4 stays inside P12-11d's W4 transaction ─────────────────────────────
  describe('DW4 binding: dependant anonymisation stays inside the P12-11d W4 performDeletion transaction', () => {
    const seedW4 = (h: ReturnType<typeof harness>, sub = 'sub-w4') => {
      h.db.state.profiles.set(sub, { id: 'pp-w4', sub, phone: '+201000000041', email: 'del@example.test', nameEn: 'Synth Delete', nameAr: 'حذف', dateOfBirth: new Date('1988-03-03T00:00:00.000Z'), gender: 'FEMALE', nationalIdEnc: 'v1.cipher', nationalIdHash: 'hash-x', preferredLocale: 'en', market: 'EG', noShowCount: 2, deletedAt: null });
      h.db.state.dependants.push(
        { ...clone(SEED_DEPENDANT), id: 'dep-a', guardianSub: sub, nameEn: 'Synth Minor A', nameAr: 'قاصر' },
        { ...clone(SEED_DEPENDANT), id: 'dep-b', guardianSub: sub, nameEn: 'Synth Minor B', nameAr: null, gender: null, evidence: null },
        { ...clone(SEED_DEPENDANT), id: 'dep-other', guardianSub: 'sub-other', nameEn: 'Kept Minor', nameAr: null },
      );
      h.db.state.layouts.push({ sub, dashboardId: 'd1', context: 'c1' }, { sub: 'sub-other', dashboardId: 'd1', context: 'c1' });
      h.db.state.sessions.push({ id: 'sess-1', sub, revokedAt: null }, { id: 'sess-other', sub: 'sub-other', revokedAt: null });
    };

    it('the W4 performDeletion call still runs DW4 as the dependant.updateMany inside the ONE owner transaction, with the exact legacy anonymisation shape, alongside the profile anonymisation', async () => {
      const h = harness(); seedW4(h);
      const spies = ['addDependantCommand', 'updateDependantCommand', 'removeDependantCommand'].map((m) => jest.spyOn(h.patients as any, m));
      const out = await h.call('performDeletion', { sub: 'sub-w4', dataRequestId: 'del-dw4-1' }, 'profile-deletion:del-dw4-1');
      expect(out).toEqual({ dataRequestId: 'del-dw4-1', completed: true });
      expect(Object.keys(out).sort()).toEqual(['completed', 'dataRequestId']);
      expect(h.db.txStats()).toEqual({ txCalls: 1, commits: 1, rollbacks: 0 });
      const inTx = h.db.ops.filter((o) => o.inTx);
      expect(inTx.map((o) => o.name)).toEqual(['dataRequest.findUnique', 'dataRequest.create', 'patientProfile.updateMany', 'dependant.updateMany', 'dashboardLayout.deleteMany', 'authSession.updateMany', 'dataRequest.update']);
      const deps = h.db.ops.filter((o) => o.name === 'dependant.updateMany');
      expect(deps).toHaveLength(1);
      expect(deps[0]!.inTx).toBe(true);
      expect(deps[0]!.args).toEqual({ where: { guardianSub: 'sub-w4' }, data: { nameEn: 'deleted', nameAr: null, deletedAt: expect.any(Date) } });
      const erasedAt = deps[0]!.args.data.deletedAt as Date;
      for (const id of ['dep-a', 'dep-b']) {
        const r = h.db.state.dependants.find((d) => d.id === id)!;
        expect(r).toMatchObject({ nameEn: 'deleted', nameAr: null, deletedAt: erasedAt });
        expect(r.deletedAt).toBeInstanceOf(Date);
      }
      const kept = h.db.state.dependants.find((d) => d.id === 'dep-other')!;
      expect(kept).toMatchObject({ nameEn: 'Kept Minor', nameAr: null, deletedAt: null });
      for (const s of spies) expect(s).not.toHaveBeenCalled();
      // W4 writes no dependant ledger row, and no dependant write happens outside the transaction
      expect(h.db.ops.filter((o) => o.name === 'kvState.create')).toHaveLength(0);
      expect(h.db.ops.filter((o) => o.name.startsWith('dependant.') && !o.inTx)).toHaveLength(0);
      expect(h.db.state.dataRequests.get('del-dw4-1')).toMatchObject({ sub: 'sub-w4', kind: 'DELETION', status: 'COMPLETED' });
    });

    it('a dependant already soft-deleted by removeDependant is still anonymised by DW4 at W4 (the DW4 where is guardianSub only, legacy parity); the command itself never anonymises', async () => {
      const h = harness(); seedW4(h);
      await h.call('removeDependant', { sub: 'sub-w4', dependantId: 'dep-a' }, 'dependant-remove:sub-w4:dep-a:c1');
      // removeDependant is a plain soft delete: names stay until DW4 runs
      expect(h.db.state.dependants.find((d) => d.id === 'dep-a')).toMatchObject({ nameEn: 'Synth Minor A', nameAr: 'قاصر' });
      expect(h.db.state.dependants.find((d) => d.id === 'dep-a')!.deletedAt).toBeInstanceOf(Date);
      const out = await h.call('performDeletion', { sub: 'sub-w4', dataRequestId: 'del-dw4-2' }, 'profile-deletion:del-dw4-2');
      expect(out).toEqual({ dataRequestId: 'del-dw4-2', completed: true });
      for (const id of ['dep-a', 'dep-b']) expect(h.db.state.dependants.find((d) => d.id === id)!.nameEn).toBe('deleted');
      expect(h.db.state.dependants.find((d) => d.id === 'dep-a')!.nameAr).toBeNull();
      expect(h.db.state.dependants.find((d) => d.id === 'dep-other')!.nameEn).toBe('Kept Minor');
    });

    it('the three Dependant commands never anonymise: remove soft-deletes the one targeted row only (names kept) and update touches only that row; no other dependant of the guardian changes', async () => {
      const h = harness(); seedProfile(h, 'sub-g');
      seedDependant(h, { id: 'dep-1', nameEn: 'Synth Minor', nameAr: 'قاصر' });
      seedDependant(h, { id: 'dep-2', nameEn: 'Synth Second', nameAr: 'ثان' });
      await h.call('updateDependant', { sub: 'sub-g', dependantId: 'dep-1', patch: { nameEn: 'Synth Renamed' } }, 'dependant-update:sub-g:dep-1:c1');
      await h.call('removeDependant', { sub: 'sub-g', dependantId: 'dep-1' }, 'dependant-remove:sub-g:dep-1:c1');
      const r1 = h.db.state.dependants.find((d) => d.id === 'dep-1')!; const r2 = h.db.state.dependants.find((d) => d.id === 'dep-2')!;
      expect(r1).toMatchObject({ nameEn: 'Synth Renamed', nameAr: 'قاصر', deletedAt: expect.any(Date) });
      expect(r2).toMatchObject({ nameEn: 'Synth Second', nameAr: 'ثان', deletedAt: null });
      // every dependant.updateMany issued by the commands was scoped to one id + guardian; never the DW4 where {guardianSub} alone
      const writes = h.db.ops.filter((o) => o.name === 'dependant.updateMany');
      expect(writes).toHaveLength(2);
      expect(writes[0]!.args.data).toEqual({ nameEn: 'Synth Renamed' });
      expect(writes[1]!.args.data).toEqual({ deletedAt: expect.any(Date) });
      for (const op of writes) { expect(op.args.where).toEqual({ id: 'dep-1', guardianSub: 'sub-g', deletedAt: null }); expect(op.args.data.nameEn).not.toBe('deleted'); expect(op.args.data.nameAr).toBeUndefined(); }
      expect(h.db.state.dependants.every((d) => d.nameEn !== 'deleted')).toBe(true);
      expect(h.db.txStats().txCalls).toBe(0); // update / remove are single statements; DW4's transaction belongs to W4 only
    });
  });
});
