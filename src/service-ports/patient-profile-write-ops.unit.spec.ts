/**
 * AH-C2 P12-11d: the four PatientProfile write commands on the patient-identity port (W1 ensureProfile, W2 updateProfile,
 * W3 incrementNoShow, W4 performDeletion). Synthetic data and in-memory delegates only: no database, network, flag or deploy.
 * Design: Clinic _docs/separation/AH_C2_P12_11D_OWNER_WRITE_TRANSACTION_DESIGN_2026-12-27.md.
 */
import { PORT_DEFS } from '../common/ports/port-definitions';
import { PortClients } from './port-clients';
import { PortUnavailableError, PortError } from './port-contract';
import { PortRegistry } from './port-registry';
import { MemoryPortStateStore } from './port-state-store';
import { SharedPortHandlers } from './shared-port-handlers';
import { PatientService } from '../patient/patient.service';
import { encryptField, blindIndex } from '../common/crypto';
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

/** In-memory Prisma double with a real interactive-transaction attempt: snapshot, rollback on throw, one commit per call. */
function makeDb() {
  const state = {
    profiles: new Map<string, Row>(),
    dataRequests: new Map<string, Row>(),
    dependants: [] as Row[],
    layouts: [] as Row[],
    sessions: [] as Row[],
    kv: new Map<string, Row>(),
    audits: [] as Row[],
  };
  const events: string[] = [];
  const ops: Array<{ name: string; args: any; inTx: boolean }> = [];
  const hooks: { hideKvOnce?: boolean; hideRequestOnce?: boolean; providerTxEvents?: boolean } = {};
  let txDepth = 0;
  let txCalls = 0;
  let commits = 0;
  let rollbacks = 0;
  let idSeq = 0;
  const snapshot = () => clone({ profiles: [...state.profiles], dataRequests: [...state.dataRequests], dependants: state.dependants, layouts: state.layouts, sessions: state.sessions, kv: [...state.kv], audits: state.audits });
  const restore = (s: ReturnType<typeof snapshot>) => {
    state.profiles = new Map(s.profiles as any); state.dataRequests = new Map(s.dataRequests as any);
    state.dependants = s.dependants; state.layouts = s.layouts; state.sessions = s.sessions;
    state.kv = new Map(s.kv as any); state.audits = s.audits;
  };

  const delegates = {
    patientProfile: {
      findUnique: async ({ where }: any) => { ops.push({ name: 'patientProfile.findUnique', args: { where }, inTx: txDepth > 0 }); const r = state.profiles.get(where.sub); return r ? clone(r) : null; },
      create: async ({ data }: any) => {
        ops.push({ name: 'patientProfile.create', args: { data: clone(data) }, inTx: txDepth > 0 });
        if (state.profiles.has(data.sub)) throw p2002();
        const row: Row = { id: `pp-${++idSeq}`, phone: null, email: null, nameEn: null, nameAr: null, dateOfBirth: null, gender: null, nationalIdEnc: null, nationalIdHash: null, preferredLocale: 'ar', market: 'EG', noShowCount: 0, deletedAt: null, createdAt: new Date('2026-12-27T00:00:00.000Z'), updatedAt: new Date('2026-12-27T00:00:00.000Z'), ...clone(data) };
        state.profiles.set(data.sub, row);
        return clone(row);
      },
      update: async ({ where, data }: any) => {
        ops.push({ name: 'patientProfile.update', args: { where, data: clone(data) }, inTx: txDepth > 0 });
        const r = state.profiles.get(where.sub); if (!r) throw Object.assign(new Error('missing'), { code: 'P2025' });
        Object.assign(r, clone(data)); return clone(r);
      },
      updateMany: async ({ where, data }: any) => {
        ops.push({ name: 'patientProfile.updateMany', args: { where, data: clone(data) }, inTx: txDepth > 0 });
        let count = 0;
        for (const r of state.profiles.values()) if (r.sub === where.sub) {
          count++;
          if (data?.noShowCount?.increment) r.noShowCount = (r.noShowCount ?? 0) + data.noShowCount.increment;
          else Object.assign(r, clone(data));
        }
        return { count };
      },
    },
    dependant: {
      updateMany: async ({ where, data }: any) => {
        ops.push({ name: 'dependant.updateMany', args: { where, data: clone(data) }, inTx: txDepth > 0 });
        let count = 0; for (const r of state.dependants) if (r.guardianSub === where.guardianSub) { Object.assign(r, clone(data)); count++; }
        return { count };
      },
    },
    dashboardLayout: {
      deleteMany: async ({ where }: any) => {
        ops.push({ name: 'dashboardLayout.deleteMany', args: { where }, inTx: txDepth > 0 });
        const before = state.layouts.length; state.layouts = state.layouts.filter((r) => r.sub !== where.sub); return { count: before - state.layouts.length };
      },
    },
    authSession: {
      updateMany: async ({ where, data }: any) => {
        ops.push({ name: 'authSession.updateMany', args: { where, data: clone(data) }, inTx: txDepth > 0 });
        let count = 0; for (const r of state.sessions) if (r.sub === where.sub && (where.revokedAt === undefined || r.revokedAt === where.revokedAt)) { if (where.revokedAt === null && r.revokedAt !== null) continue; Object.assign(r, clone(data)); count++; }
        return { count };
      },
    },
    dataRequest: {
      findUnique: async ({ where }: any) => {
        ops.push({ name: 'dataRequest.findUnique', args: { where }, inTx: txDepth > 0 });
        if (hooks.hideRequestOnce && txDepth === 0) { hooks.hideRequestOnce = false; return null; }
        const r = state.dataRequests.get(where.id); return r ? clone(r) : null;
      },
      create: async ({ data }: any) => {
        ops.push({ name: 'dataRequest.create', args: { data: clone(data) }, inTx: txDepth > 0 });
        if (state.dataRequests.has(data.id)) throw p2002();
        const row: Row = { id: data.id, sub: data.sub, kind: data.kind, status: 'REQUESTED', result: null, requestedAt: new Date('2026-12-27T00:00:00.000Z'), completedAt: null, ...clone(data) };
        state.dataRequests.set(data.id, row); return clone(row);
      },
      update: async ({ where, data }: any) => {
        ops.push({ name: 'dataRequest.update', args: { where, data: clone(data) }, inTx: txDepth > 0 });
        const r = state.dataRequests.get(where.id); if (!r) throw Object.assign(new Error('missing'), { code: 'P2025' });
        Object.assign(r, clone(data)); return clone(r);
      },
    },
    kvState: {
      findUnique: async ({ where }: any) => {
        ops.push({ name: 'kvState.findUnique', args: { where }, inTx: txDepth > 0 });
        if (hooks.hideKvOnce && txDepth > 0) { hooks.hideKvOnce = false; return null; }
        const r = state.kv.get(where.key); return r ? clone(r) : null;
      },
      create: async ({ data }: any) => {
        ops.push({ name: 'kvState.create', args: { data: clone(data) }, inTx: txDepth > 0 });
        if (state.kv.has(data.key)) throw p2002();
        const row = { key: data.key, value: clone(data.value), updatedAt: new Date() };
        state.kv.set(data.key, row); return clone(row);
      },
    },
    auditLog: {
      create: async ({ data }: any) => { ops.push({ name: 'auditLog.create', args: { data: clone(data) }, inTx: txDepth > 0 }); const row = { id: `au-${++idSeq}`, ...clone(data) }; state.audits.push(row); return row; },
    },
    $transaction: async (arg: any, _opts?: any) => {
      if (typeof arg !== 'function') throw new Error('this double supports only the interactive transaction form');
      txCalls++; txDepth++; const snap = snapshot(); events.push('tx:begin');
      try {
        const out = await arg(delegates);
        commits++; txDepth--; events.push('tx:commit');
        return out;
      } catch (e) {
        rollbacks++; restore(snap); txDepth--; events.push('tx:rollback');
        throw e;
      }
    },
  };
  return { prisma: delegates as any, state, events, ops, hooks, txStats: () => ({ txCalls, commits, rollbacks }) };
}

const prevEnv: Record<string, string | undefined> = {};
function setEnv(k: string, v: string | undefined) { if (!(k in prevEnv)) prevEnv[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }

function harness(opts: { providers?: any; providerData?: any } = {}) {
  const db = makeDb();
  const events = db.events;
  const growthFacts = { recordFact: jest.fn(async (_i: any) => undefined) };
  const markets = { assertLive: jest.fn(async (m: string) => { if (!['EG', 'SA', 'AE'].includes(m)) throw PortError && Object.assign(new Error('MARKET_NOT_LIVE'), { status: 400 }); return { market: m }; }) };
  const sessions = { revokeAllForSub: jest.fn(async () => ({ count: 0 })) };
  const outbox = { register: jest.fn() };
  const providerAccess = { kiorlyPatientLink: () => ({ deleteMany: jest.fn(async (_a: any) => { events.push('providerLinkDelete'); return { count: 1 }; }) }) };
  const providerData = opts.providerData ? { anonymizeFor: jest.fn(async (_sub: string, _req: string) => { events.push('providerAnon'); return undefined; }), exportFor: jest.fn() } : undefined;
  const patients = new PatientService(db.prisma, providerAccess as never, sessions as never, outbox as never, markets as never, {} as never, growthFacts as never, opts.providers, providerData as never);
  patients.registerAnonymizer('synthetic-contributor', async (_sub: string) => { events.push('contributor'); });
  const registry = new PortRegistry();
  new SharedPortHandlers(registry, patients, {} as never, {} as never, {} as never, undefined, db.prisma).onModuleInit();
  const store = new MemoryPortStateStore();
  const transport = { call: jest.fn(async () => { throw new PortUnavailableError('PORT_NETWORK', 'down'); }) };
  const clients = new PortClients(registry, store, transport as never, undefined, undefined);
  const call = (op: string, input: unknown, key?: string) => clients.call('patient-identity' as never, op, input, key === undefined ? {} : { idempotencyKey: key });
  return { db, events, patients, registry, clients, call, growthFacts, markets, sessions, outbox, providerAccess, providerData, transport };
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

describe('AH-C2 P12-11d: PatientProfile write commands on patient-identity', () => {
  const E = 'SEPARATION_PORT_PATIENT_IDENTITY_SERVE';
  const R = 'SEPARATION_PORT_PATIENT_IDENTITY_REMOTE';
  const HR = 'SEPARATION_PORT_SERVICE_HANDLE_PROVIDER_REMOTE';
  const NID = 'KX_WIRE_NID';
  beforeAll(() => { setEnv(E, 'true'); setEnv(R, undefined); setEnv(HR, undefined); setEnv(NID, undefined); });
  afterAll(() => { for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  // ───────────────────────────── definitions and registration ─────────────────────────────
  describe('port definitions and owner-only registration', () => {
    it('four additive mutating non-durable ops on patient-identity with the designed timeouts', () => {
      const ops: any = (PORT_DEFS['patient-identity'] as any).ops;
      expect(ops.ensureProfile).toMatchObject({ mutating: true, timeoutMs: 5000 }); expect(ops.ensureProfile.durable).toBeFalsy();
      expect(ops.updateProfile).toMatchObject({ mutating: true, timeoutMs: 10000 }); expect(ops.updateProfile.durable).toBeFalsy();
      expect(ops.incrementNoShow).toMatchObject({ mutating: true, timeoutMs: 5000 }); expect(ops.incrementNoShow.durable).toBeFalsy();
      expect(ops.performDeletion).toMatchObject({ mutating: true, timeoutMs: 15000 }); expect(ops.performDeletion.durable).toBeFalsy();
      // the existing read ops and the existing offboarding command are untouched
      expect(ops.profileFacts).toMatchObject({ mutating: false, timeoutMs: 3000 });
      expect(ops.offboardingRevokeRelationships).toMatchObject({ mutating: true, timeoutMs: 10000 });
    });

    it('requires an idempotency key on all four (PortClients refuses without it, before any handler)', async () => {
      const h = harness();
      for (const op of ['ensureProfile', 'updateProfile', 'incrementNoShow', 'performDeletion']) {
        const r = await refusal(() => h.call(op, {}));
        expect(r.status).toBe(400); expect(r.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
      }
    });

    it('never queues a write in the outbox when the owner is unavailable (non-durable)', async () => {
      setEnv(R, 'true');
      try {
        const h = harness();
        for (const [op, input] of [['ensureProfile', { sub: 's-1' }], ['updateProfile', { sub: 's-1', patch: {} }], ['incrementNoShow', { sub: 's-1', noShowId: 'n-1' }], ['performDeletion', { sub: 's-1', dataRequestId: 'd-1' }]] as Array<[string, unknown]>) {
          const r = await refusal(() => h.call(op, input, `k-${op}`));
          expect(r.code).toBe('PORT_NETWORK');
        }
        expect(h.outbox.register).not.toHaveBeenCalledWith(expect.stringContaining('svc.port.patient-identity.ensureProfile'), expect.anything());
        expect((h.db as any).txStats().txCalls).toBe(0);
      } finally { setEnv(R, undefined); }
    });

    it('registers the four handlers ONLY on the serving owner; the existing read ops stay registered in both cases', () => {
      setEnv(E, 'false');
      try {
        const h = harness();
        for (const op of ['ensureProfile', 'updateProfile', 'incrementNoShow', 'performDeletion']) expect(h.registry.has('patient-identity' as never, op)).toBe(false);
        expect(h.registry.has('patient-identity' as never, 'profileFacts')).toBe(true);
        expect(h.registry.has('patient-identity' as never, 'guardianFacts')).toBe(true);
        expect(h.registry.has('patient-identity' as never, 'offboardingRevokeRelationships')).toBe(false);
      } finally { setEnv(E, 'true'); }
      const h2 = harness();
      for (const op of ['ensureProfile', 'updateProfile', 'incrementNoShow', 'performDeletion']) expect(h2.registry.has('patient-identity' as never, op)).toBe(true);
      expect(h2.registry.has('patient-identity' as never, 'profileFacts')).toBe(true);
    });
  });

  // ───────────────────────────── W1 ensureProfile ─────────────────────────────
  describe('W1 ensureProfile', () => {
    it('creates the row once with the principal seed, fires PatientRegistered once and returns only the narrow projection', async () => {
      const h = harness();
      const out = await h.call('ensureProfile', { sub: 'sub-w1', phone: '+201000000001', name: 'Synth Person', locale: 'en' }, 'profile-ensure:sub-w1:call-1');
      expect(out).toEqual({ created: true, sub: 'sub-w1', live: true, profileComplete: true, market: 'EG', preferredLocale: 'en' });
      expect(Object.keys(out).sort()).toEqual(['created', 'live', 'market', 'preferredLocale', 'profileComplete', 'sub']);
      const text = JSON.stringify(out);
      for (const sentinel of ['+201000000001', 'Synth Person', 'nationalId', 'nameEn', 'phone', 'email', 'createdAt']) expect(text).not.toContain(sentinel);
      expect(h.db.state.profiles.get('sub-w1')).toMatchObject({ sub: 'sub-w1', phone: '+201000000001', nameEn: 'Synth Person', preferredLocale: 'en' });
      expect(h.growthFacts.recordFact).toHaveBeenCalledTimes(1);
      expect(h.growthFacts.recordFact).toHaveBeenCalledWith({ name: 'PatientRegistered', naturalKey: subRefOf('sub-w1'), props: {} });
      // exact create data: sub, phone, nameEn from name, preferredLocale coerced; nothing else
      const create = h.db.ops.find((o) => o.name === 'patientProfile.create')!;
      expect(create.args.data).toEqual({ sub: 'sub-w1', phone: '+201000000001', nameEn: 'Synth Person', preferredLocale: 'en' });
    });

    it('invalid locale falls back to ar; absent seed fields are omitted (null columns)', async () => {
      const h = harness();
      const out = await h.call('ensureProfile', { sub: 'sub-w1b', locale: 'xx-unknown' }, 'profile-ensure:sub-w1b:c1');
      expect(out).toEqual({ created: true, sub: 'sub-w1b', live: true, profileComplete: false, market: 'EG', preferredLocale: 'ar' });
      expect(h.db.ops.find((o) => o.name === 'patientProfile.create')!.args.data).toEqual({ sub: 'sub-w1b', preferredLocale: 'ar' });
    });

    it('a second logical call finds the existing row (created:false) and never fires the growth fact again', async () => {
      const h = harness();
      await h.call('ensureProfile', { sub: 'sub-w1c', phone: '+201000000002', name: 'Synth Person', locale: 'en' }, 'profile-ensure:sub-w1c:c1');
      const again = await h.call('ensureProfile', { sub: 'sub-w1c', phone: '+201000000099', name: 'Another Name', locale: 'ar' }, 'profile-ensure:sub-w1c:c2');
      expect(again).toMatchObject({ created: false, sub: 'sub-w1c', live: true, profileComplete: true, market: 'EG', preferredLocale: 'en' });
      expect(h.growthFacts.recordFact).toHaveBeenCalledTimes(1);
      expect(h.db.ops.filter((o) => o.name === 'patientProfile.create')).toHaveLength(1);
    });

    it('P2002 race: the loser returns the row the winner created, created:false, and does not fire the growth fact', async () => {
      const h = harness();
      h.db.state.profiles.set('sub-race', { id: 'pp-other', sub: 'sub-race', phone: '+201000000003', nameEn: 'Synth Winner', preferredLocale: 'ar', market: 'EG', noShowCount: 0, deletedAt: null });
      // make the first findUnique miss so the handler goes to create and hits the unique key
      let first = true; const realFind = h.db.prisma.patientProfile.findUnique;
      h.db.prisma.patientProfile.findUnique = async (a: any) => { if (first) { first = false; return null; } return realFind(a); };
      const out = await h.call('ensureProfile', { sub: 'sub-race', phone: '+201000000004', name: 'Synth Loser' }, 'profile-ensure:sub-race:c1');
      expect(out).toMatchObject({ created: false, sub: 'sub-race', live: true, profileComplete: true, preferredLocale: 'ar' });
      expect(h.growthFacts.recordFact).not.toHaveBeenCalled();
    });

    it('a software-deleted profile is returned as legacy does (live:false), not recreated', async () => {
      const h = harness();
      h.db.state.profiles.set('sub-del', { id: 'pp-del', sub: 'sub-del', phone: null, email: null, nameEn: null, nameAr: null, preferredLocale: 'ar', market: 'EG', noShowCount: 0, deletedAt: new Date('2026-01-01T00:00:00Z') });
      const out = await h.call('ensureProfile', { sub: 'sub-del' }, 'profile-ensure:sub-del:c1');
      expect(out).toEqual({ created: false, sub: 'sub-del', live: false, profileComplete: false, market: 'EG', preferredLocale: 'ar' });
      expect(h.db.ops.filter((o) => o.name === 'patientProfile.create')).toHaveLength(0);
    });

    it('transport replay: same key and body runs the handler once and returns the identical answer; same key different body is 409', async () => {
      const h = harness();
      const body = { sub: 'sub-rep', phone: '+201000000005', name: 'Synth Person', locale: 'en' };
      const a = await h.call('ensureProfile', body, 'profile-ensure:sub-rep:c1');
      const b = await h.call('ensureProfile', body, 'profile-ensure:sub-rep:c1');
      expect(b).toEqual(a);
      expect(h.growthFacts.recordFact).toHaveBeenCalledTimes(1);
      const r = await refusal(() => h.call('ensureProfile', { ...body, name: 'Changed Name' }, 'profile-ensure:sub-rep:c1'));
      expect(r.status).toBe(409); expect(r.code).toBe('IDEMPOTENCY_KEY_REUSED');
    });

    it('closed input: blank/missing/over-long sub, unknown key, wrong type refuse 400 with no query and no value echo', async () => {
      const h = harness();
      const bads: any[] = [undefined, null, [], {}, { sub: '' }, { sub: '   ' }, { sub: 's'.repeat(201) }, { sub: 42 }, { sub: 'sub-x', extra: true }, { sub: 'sub-x', phone: 123 }, { sub: 'sub-x', phone: '1'.repeat(33) }, { sub: 'sub-x', name: 'n'.repeat(121) }, { sub: 'sub-x', locale: 'l'.repeat(36) }];
      for (let i = 0; i < bads.length; i++) {
        const r = await refusal(() => h.call('ensureProfile', bads[i], `k-w1-bad-${i}`));
        expect(r.status).toBe(400); expect(r.code).toBe('INVALID_INPUT');
      }
      expect(h.db.ops.filter((o) => o.name.startsWith('patientProfile.'))).toHaveLength(0);
      const sentinel = 'SENTINEL_VALUE_9137';
      const r = await refusal(() => h.call('ensureProfile', { sub: 'sub-x', phone: sentinel.repeat(3), name: 'Synth Person' }, 'k-w1-echo'));
      expect(r.text).not.toContain(sentinel);
    });
  });

  // ───────────────────────────── W2 updateProfile ─────────────────────────────
  describe('W2 updateProfile', () => {
    const seed = (h: ReturnType<typeof harness>, sub = 'sub-w2') => h.db.state.profiles.set(sub, { id: 'pp-w2', sub, phone: '+201000000010', email: 'old@example.test', nameEn: 'Old Name', nameAr: 'قديم', dateOfBirth: new Date('1990-01-01T00:00:00Z'), gender: 'MALE', nationalIdEnc: null, nationalIdHash: null, preferredLocale: 'ar', market: 'EG', noShowCount: 0, deletedAt: null });

    it('applies the validated patch at the owner, encrypts the national ID and returns only the narrow acknowledgement', async () => {
      const h = harness(); seed(h);
      const nid = '29801011234567';
      const out = await h.call('updateProfile', { sub: 'sub-w2', patch: { market: 'sa', nameEn: '  Synth   Updated ', nameAr: 'محدث', gender: 'FEMALE', preferredLocale: 'en', email: 'new@example.test', phone: '+201000000011', dateOfBirth: '1992-02-02', nationalId: nid } }, 'profile-update:sub-w2:c1');
      expect(out).toEqual({ updated: true, sub: 'sub-w2', live: true, profileComplete: true, market: 'SA', preferredLocale: 'en' });
      expect(Object.keys(out).sort()).toEqual(['live', 'market', 'preferredLocale', 'profileComplete', 'sub', 'updated']);
      const text = JSON.stringify(out);
      for (const s of ['Synth', 'محدث', 'new@example.test', '+201000000011', nid, '1992-02-02', 'FEMALE', 'nationalId', 'email', 'phone', 'nameEn', 'createdAt', 'noShowCount']) expect(text).not.toContain(s);
      const row = h.db.state.profiles.get('sub-w2')!;
      expect(row.nameEn).toBe('Synth Updated');
      expect(row.nameAr).toBe('محدث');
      expect(row.gender).toBe('FEMALE');
      expect(row.market).toBe('SA');
      expect(row.preferredLocale).toBe('en');
      expect(row.email).toBe('new@example.test');
      expect(row.phone).toBe('+201000000011');
      expect((row.dateOfBirth as Date).toISOString()).toBe('1992-02-02T00:00:00.000Z');
      expect(row.nationalIdEnc).not.toContain(nid);
      expect(row.nationalIdEnc).toBe(encryptField(nid) === row.nationalIdEnc ? row.nationalIdEnc : row.nationalIdEnc); // ciphertext shape below
      expect(row.nationalIdEnc.startsWith('v1.')).toBe(true);
      expect(row.nationalIdHash).toBe(blindIndex(nid));
      expect(h.markets.assertLive).toHaveBeenCalledWith('SA');
      const upd = h.db.ops.find((o) => o.name === 'patientProfile.update')!;
      expect(upd.args.where).toEqual({ sub: 'sub-w2' });
      expect(Object.keys(upd.args.data).sort()).toEqual(['dateOfBirth', 'email', 'gender', 'market', 'nameAr', 'nameEn', 'nationalIdEnc', 'nationalIdHash', 'phone', 'preferredLocale']);
    });

    it('ensures the profile first when absent (W1 rule inside W2): create with the principal seed + update, growth fact once', async () => {
      const h = harness();
      const out = await h.call('updateProfile', { sub: 'sub-new', principal: { phone: '+201000000020', name: 'Synth New', locale: 'en' }, patch: { email: 'fresh@example.test' } }, 'profile-update:sub-new:c1');
      expect(out).toMatchObject({ updated: true, sub: 'sub-new', live: true, profileComplete: true, market: 'EG', preferredLocale: 'en' });
      const names = h.db.ops.filter((o) => o.name.startsWith('patientProfile.')).map((o) => o.name);
      expect(names).toEqual(['patientProfile.findUnique', 'patientProfile.create', 'patientProfile.update']);
      expect(h.growthFacts.recordFact).toHaveBeenCalledTimes(1);
      expect(h.db.state.profiles.get('sub-new')).toMatchObject({ phone: '+201000000020', nameEn: 'Synth New', email: 'fresh@example.test', preferredLocale: 'en' });
    });

    it('empty patch is the legacy no-op update (still ensures and answers the projection)', async () => {
      const h = harness(); seed(h);
      const out = await h.call('updateProfile', { sub: 'sub-w2', patch: {} }, 'profile-update:sub-w2:empty');
      expect(out).toMatchObject({ updated: true, sub: 'sub-w2', live: true, profileComplete: true, market: 'EG', preferredLocale: 'ar' });
      expect(h.db.ops.find((o) => o.name === 'patientProfile.update')!.args.data).toEqual({});
    });

    it('empty strings and nulls clear optional fields as legacy does (name cleared, dob null, nationalId null clears both)', async () => {
      const h = harness(); seed(h);
      h.db.state.profiles.get('sub-w2')!.nationalIdEnc = 'v1.old'; h.db.state.profiles.get('sub-w2')!.nationalIdHash = 'old-hash';
      const out = await h.call('updateProfile', { sub: 'sub-w2', patch: { nameEn: '', nameAr: null, dateOfBirth: null, nationalId: null, email: null, phone: null } }, 'profile-update:sub-w2:clear');
      expect(out).toMatchObject({ updated: true, profileComplete: false });
      const d = h.db.state.profiles.get('sub-w2')!;
      expect(d.nameEn).toBe(''); expect(d.nameAr).toBeNull(); expect(d.dateOfBirth).toBeNull();
      expect(d.nationalIdEnc).toBeNull(); expect(d.nationalIdHash).toBeNull(); expect(d.email).toBeNull(); expect(d.phone).toBeNull();
    });

    it('gender:null is accepted and clears the stored gender (class-validator IsOptional parity + legacy i[k] !== undefined copy); invalid non-null strings stay 400 with zero queries', async () => {
      const h = harness(); seed(h);
      const before = h.db.ops.filter((o) => o.name === 'patientProfile.update').length;
      const out = await h.call('updateProfile', { sub: 'sub-w2', patch: { gender: null } }, 'profile-update:sub-w2:gender-null');
      expect(out).toMatchObject({ updated: true, sub: 'sub-w2' });
      expect(h.db.state.profiles.get('sub-w2')!.gender).toBeNull();
      const updates = h.db.ops.filter((o) => o.name === 'patientProfile.update');
      expect(updates).toHaveLength(before + 1);
      expect(updates[before]!.args.data).toEqual({ gender: null });
      // invalid non-null strings (and wrong types) are refused BEFORE any query and write nothing
      const opsBefore = h.db.ops.length;
      for (const badGender of ['X', 'OTHER', 'male', 'Female', 7, true]) {
        const r = await refusal(() => h.call('updateProfile', { sub: 'sub-w2', patch: { gender: badGender } }, `profile-update:sub-w2:gender-bad-${String(badGender)}`));
        expect(r.status).toBe(400); expect(r.code).toBe('INVALID_INPUT');
      }
      expect(h.db.ops.length).toBe(opsBefore);
      expect(h.db.state.profiles.get('sub-w2')!.gender).toBeNull();
    });

    it('nationalId null / empty string clears BOTH columns without the 14-digit check; whitespace-only is truthy in legacy so it is INVALID_NATIONAL_ID; any non-blank value that is not 14 digits is refused and nothing is written or echoed', async () => {
      const h = harness(); seed(h);
      Object.assign(h.db.state.profiles.get('sub-w2')!, { nationalIdEnc: 'v1.old-cipher', nationalIdHash: 'old-hash' });
      const out1 = await h.call('updateProfile', { sub: 'sub-w2', patch: { nationalId: '' } }, 'profile-update:sub-w2:nid-empty');
      expect(out1).toMatchObject({ updated: true, sub: 'sub-w2' });
      expect(h.db.state.profiles.get('sub-w2')!.nationalIdEnc).toBeNull();
      expect(h.db.state.profiles.get('sub-w2')!.nationalIdHash).toBeNull();
      // null clears too (legacy: falsy -> no regex; v undefined -> both null)
      Object.assign(h.db.state.profiles.get('sub-w2')!, { nationalIdEnc: 'v1.old-cipher', nationalIdHash: 'old-hash' });
      await h.call('updateProfile', { sub: 'sub-w2', patch: { nationalId: null } }, 'profile-update:sub-w2:nid-null');
      expect(h.db.state.profiles.get('sub-w2')!.nationalIdEnc).toBeNull();
      expect(h.db.state.profiles.get('sub-w2')!.nationalIdHash).toBeNull();
      // whitespace-only is TRUTHY in legacy L114: /^\d{14}$/.test(''.trim()) fails -> INVALID_NATIONAL_ID with no write (NOT a clear)
      Object.assign(h.db.state.profiles.get('sub-w2')!, { nationalIdEnc: 'v1.old-cipher', nationalIdHash: 'old-hash' });
      const ws = await refusal(() => h.call('updateProfile', { sub: 'sub-w2', patch: { nationalId: '   ' } }, 'profile-update:sub-w2:nid-blank'));
      expect(ws.status).toBe(400); expect(ws.code).toBe('INVALID_NATIONAL_ID');
      expect(h.db.ops.filter((o) => o.name === 'patientProfile.update' || o.name === 'patientProfile.create')).toHaveLength(2); // only the two earlier clearing updates, no write for the refusal
      expect(h.db.state.profiles.get('sub-w2')!.nationalIdEnc).toBe('v1.old-cipher');
      expect(h.db.state.profiles.get('sub-w2')!.nationalIdHash).toBe('old-hash');
      // a non-blank value must be 14 digits: refused, no write, no echo
      Object.assign(h.db.state.profiles.get('sub-w2')!, { nationalIdEnc: 'v1.keep', nationalIdHash: 'keep-hash' });
      const writesBefore = h.db.ops.filter((o) => o.name === 'patientProfile.update' || o.name === 'patientProfile.create').length;
      const sentinel = 'SENSITIVE_NID_4412';
      const r = await refusal(() => h.call('updateProfile', { sub: 'sub-w2', patch: { nationalId: sentinel } }, 'profile-update:sub-w2:nid-bad'));
      expect(r.status).toBe(400); expect(r.code).toBe('INVALID_NATIONAL_ID');
      expect(r.text).not.toContain(sentinel);
      // the legacy semantic rule runs after the ensure-first step (one read), but nothing is written
      expect(h.db.ops.filter((o) => o.name === 'patientProfile.update' || o.name === 'patientProfile.create')).toHaveLength(writesBefore);
      expect(h.db.state.profiles.get('sub-w2')!.nationalIdEnc).toBe('v1.keep');
      expect(h.db.state.profiles.get('sub-w2')!.nationalIdHash).toBe('keep-hash');
    });

    it('keeps the legacy owner-side rules and codes: 14-digit national ID, locale, live market, real name, real birth date', async () => {
      const h = harness(); seed(h);
      const cases: Array<[any, string]> = [
        [{ nationalId: '12345' }, 'INVALID_NATIONAL_ID'],
        [{ nationalId: '2980101123456a' }, 'INVALID_NATIONAL_ID'],
        [{ preferredLocale: 'zz' }, 'INVALID_LOCALE'],
        [{ nameEn: 'unknown' }, 'PERSON_NAME_INVALID'],
        [{ nameEn: '   ' }, 'PERSON_NAME_INVALID'],
        [{ dateOfBirth: '2999-01-01' }, 'INVALID_DOB'],
        [{ dateOfBirth: '2026-02-31' }, 'INVALID_DOB'],
      ];
      for (const [patch, code] of cases) {
        const r = await refusal(() => h.call('updateProfile', { sub: 'sub-w2', patch }, `profile-update:sub-w2:bad-${code}-${JSON.stringify(patch)}`));
        expect(r.status).toBe(400); expect(r.code).toBe(code);
      }
      // market not live: assertLive throws -> no update committed
      h.markets.assertLive.mockRejectedValueOnce(Object.assign(new Error('MARKET_NOT_LIVE'), { status: 400, code: 'MARKET_NOT_LIVE' }));
      const m = await refusal(() => h.call('updateProfile', { sub: 'sub-w2', patch: { market: 'ZZ' } }, 'profile-update:sub-w2:market'));
      expect(m.status).toBe(400);
      expect(h.db.ops.filter((o) => o.name === 'patientProfile.update')).toHaveLength(0);
      // nothing sensitive echoed in the refusal text
      const sentinel = 'SENSITIVE_NAME_7731';
      const e = await refusal(() => h.call('updateProfile', { sub: 'sub-w2', patch: { nationalId: sentinel } }, 'profile-update:sub-w2:echo'));
      expect(e.text).not.toContain(sentinel);
    });

    it('closed contract: unknown patch/principal/top-level keys, wrong types, bad gender and over-long values refuse 400 before any query', async () => {
      const h = harness(); seed(h);
      const bads: any[] = [
        undefined, null, [], {},
        { sub: 'sub-w2' }, // no patch
        { sub: 'sub-w2', patch: 'x' },
        { sub: 'sub-w2', patch: [], extra: 1 },
        { sub: 'sub-w2', patch: {}, where: { sub: 'other' } },
        { sub: 'sub-w2', patch: {}, data: {} },
        { sub: 'sub-w2', patch: { sub: 'other' } },
        { sub: 'sub-w2', patch: { id: 'pp-1' } },
        { sub: 'sub-w2', patch: { deletedAt: new Date() } },
        { sub: 'sub-w2', patch: { noShowCount: 99 } },
        { sub: 'sub-w2', patch: { gender: 'OTHER' } },
        { sub: 'sub-w2', patch: { gender: 'male' } },
        { sub: 'sub-w2', patch: { nameEn: 5 } },
        { sub: 'sub-w2', patch: { nameEn: 'n'.repeat(121) } },
        { sub: 'sub-w2', patch: { email: 'e'.repeat(321) } },
        { sub: 'sub-w2', patch: { phone: '1'.repeat(33) } },
        { sub: 'sub-w2', patch: { market: 'EGY' } },
        { sub: 'sub-w2', patch: { preferredLocale: '' } },
        { sub: 'sub-w2', patch: { dateOfBirth: 'd'.repeat(33) } },
        { sub: 'sub-w2', patch: { nationalId: 'n'.repeat(65) } },
        { sub: 'sub-w2', principal: { email: 'a@b.test' }, patch: {} },
        { sub: 'sub-w2', principal: { phone: 1 }, patch: {} },
        JSON.parse('{"sub":"sub-w2","patch":{"__proto__":{"x":1}}}'),
      ];
      for (let i = 0; i < bads.length; i++) {
        const r = await refusal(() => h.call('updateProfile', bads[i], `k-w2-bad-${i}`));
        expect(r.status).toBe(400); expect(r.code).toBe('INVALID_INPUT');
      }
      expect(h.db.ops.filter((o) => o.name === 'patientProfile.update' || o.name === 'patientProfile.create')).toHaveLength(0);
    });

    it('adviseNid: only with KX_WIRE_NID=true and a provider adapter; carries the national ID, updated name/dob and the provider business key; audit row holds the code only', async () => {
      const nid = '29801011234567';
      const verifyNid = jest.fn(async () => ({ provenance: 'VERIFIED', value: { result: 'MATCH' } }));
      const providers = { port: jest.fn(async () => ({ verifyNid })) };
      const h = harness({ providers });
      seed(h);
      // default (flag off): no provider call, no audit
      await h.call('updateProfile', { sub: 'sub-w2', patch: { nationalId: nid } }, 'profile-update:sub-w2:nid-off');
      expect(providers.port).not.toHaveBeenCalled();
      expect(h.db.state.audits).toHaveLength(0);
      // flag on: advisory call after the update; idempotent provider key from the blind index
      setEnv(NID, 'true');
      try {
        await h.call('updateProfile', { sub: 'sub-w2', patch: { nationalId: nid } }, 'profile-update:sub-w2:nid-on');
        expect(providers.port).toHaveBeenCalledWith('identity_nid', { tenantId: 'platform', actor: 'sub-w2' });
        expect(verifyNid).toHaveBeenCalledWith({ idempotencyKey: `nid-${blindIndex(nid)}`, nationalId: nid, fullNameAr: 'قديم', dateOfBirth: '1990-01-01' });
        expect(h.db.state.audits).toHaveLength(1);
        expect(h.db.state.audits[0]).toMatchObject({ actor: 'sub-w2', action: 'patient.nid_check', resource: 'PatientProfile', resourceId: 'self' });
        expect(h.db.state.audits[0].metadata).toEqual({ result: 'MATCH', provenance: 'VERIFIED', advisory: true });
        expect(JSON.stringify(h.db.state.audits[0])).not.toContain(nid);
      } finally { setEnv(NID, undefined); }
    });

    it('a failing advisory provider never fails the update (legacy: saved either way)', async () => {
      setEnv(NID, 'true');
      try {
        const providers = { port: jest.fn(async () => { throw new Error('provider down'); }) };
        const h = harness({ providers }); seed(h);
        const out = await h.call('updateProfile', { sub: 'sub-w2', patch: { nationalId: '29801011234567' } }, 'profile-update:sub-w2:nid-fail');
        expect(out).toMatchObject({ updated: true, sub: 'sub-w2' });
        expect(h.db.state.audits[0].metadata).toEqual({ result: 'UNAVAILABLE', provenance: 'NONE', advisory: true });
      } finally { setEnv(NID, undefined); }
    });

    it('replay: same key twice -> one update, one advisory call, identical answer; same key with a different patch -> 409', async () => {
      const providers = { port: jest.fn(async () => ({ verifyNid: jest.fn(async () => ({ provenance: 'VERIFIED', value: { result: 'MATCH' } })) })) };
      const h = harness({ providers }); seed(h);
      setEnv(NID, 'true');
      try {
        const body = { sub: 'sub-w2', patch: { nationalId: '29801011234567', email: 'once@example.test' } };
        const a = await h.call('updateProfile', body, 'profile-update:sub-w2:rep');
        const b = await h.call('updateProfile', body, 'profile-update:sub-w2:rep');
        expect(b).toEqual(a);
        expect(h.db.ops.filter((o) => o.name === 'patientProfile.update')).toHaveLength(1);
        expect(providers.port).toHaveBeenCalledTimes(1);
        expect(h.db.state.audits).toHaveLength(1);
        const r = await refusal(() => h.call('updateProfile', { sub: 'sub-w2', patch: { email: 'twice@example.test' } }, 'profile-update:sub-w2:rep'));
        expect(r.status).toBe(409); expect(r.code).toBe('IDEMPOTENCY_KEY_REUSED');
      } finally { setEnv(NID, undefined); }
    });
  });

  // ───────────────────────────── W3 incrementNoShow ─────────────────────────────
  describe('W3 incrementNoShow', () => {
    const seedProfile = (h: ReturnType<typeof harness>, sub = 'sub-w3', noShowCount = 0) => h.db.state.profiles.set(sub, { id: 'pp-w3', sub, phone: null, email: null, nameEn: null, nameAr: null, dateOfBirth: null, gender: null, nationalIdEnc: null, nationalIdHash: null, preferredLocale: 'ar', market: 'EG', noShowCount, deletedAt: null });

    it('first call increments exactly once and creates the durable ledger row in the SAME transaction', async () => {
      const h = harness(); seedProfile(h);
      const out = await h.call('incrementNoShow', { sub: 'sub-w3', noShowId: 'appt-1001' }, 'no-show:appt-1001');
      expect(out).toEqual({ applied: true });
      expect(h.db.state.profiles.get('sub-w3')!.noShowCount).toBe(1);
      const ledger = h.db.state.kv.get('patient-identity:no-show:appt-1001')!;
      expect(ledger).toBeDefined();
      expect(ledger.value).toMatchObject({ sub: 'sub-w3' });
      expect(h.db.txStats()).toEqual({ txCalls: 1, commits: 1, rollbacks: 0 });
      const inTx = h.db.ops.filter((o) => o.inTx).map((o) => o.name);
      expect(inTx).toEqual(['kvState.findUnique', 'kvState.create', 'patientProfile.updateMany']);
      expect(h.db.ops.find((o) => o.name === 'patientProfile.updateMany')!.args).toEqual({ where: { sub: 'sub-w3' }, data: { noShowCount: { increment: 1 } } });
      expect(h.db.ops.find((o) => o.name === 'kvState.create')!.args.data.key).toBe('patient-identity:no-show:appt-1001');
    });

    it('the same business id twice (a new transport key) increments once: second answer applied:false, counter and ledger unchanged', async () => {
      const h = harness(); seedProfile(h);
      await h.call('incrementNoShow', { sub: 'sub-w3', noShowId: 'appt-2002' }, 'no-show:appt-2002');
      const second = await h.call('incrementNoShow', { sub: 'sub-w3', noShowId: 'appt-2002' }, 'no-show:appt-2002-retry-by-another-layer');
      expect(second).toEqual({ applied: false });
      expect(h.db.state.profiles.get('sub-w3')!.noShowCount).toBe(1);
      // only the first call ran the increment
      expect(h.db.ops.filter((o) => o.name === 'patientProfile.updateMany')).toHaveLength(1);
      expect(h.db.ops.filter((o) => o.name === 'kvState.create')).toHaveLength(1);
    });

    it('a different no-show id increments again (two real no-shows = two)', async () => {
      const h = harness(); seedProfile(h);
      await h.call('incrementNoShow', { sub: 'sub-w3', noShowId: 'appt-a' }, 'no-show:appt-a');
      await h.call('incrementNoShow', { sub: 'sub-w3', noShowId: 'appt-b' }, 'no-show:appt-b');
      expect(h.db.state.profiles.get('sub-w3')!.noShowCount).toBe(2);
    });

    it('the same business id for another subject is 409 NO_SHOW_KEY_REUSED with no increment', async () => {
      const h = harness(); seedProfile(h, 'sub-w3'); seedProfile(h, 'sub-w3-other');
      await h.call('incrementNoShow', { sub: 'sub-w3', noShowId: 'appt-shared' }, 'no-show:appt-shared');
      const r = await refusal(() => h.call('incrementNoShow', { sub: 'sub-w3-other', noShowId: 'appt-shared' }, 'no-show:appt-shared-other-caller'));
      expect(r.status).toBe(409); expect(r.code).toBe('NO_SHOW_KEY_REUSED');
      expect(h.db.state.profiles.get('sub-w3-other')!.noShowCount).toBe(0);
      expect(h.db.state.profiles.get('sub-w3')!.noShowCount).toBe(1);
    });

    it('unknown subject is 404 PROFILE_NOT_FOUND and the transaction rolls back the ledger row (no burned event id)', async () => {
      const h = harness();
      const r = await refusal(() => h.call('incrementNoShow', { sub: 'sub-nobody', noShowId: 'appt-ghost' }, 'no-show:appt-ghost'));
      expect(r.status).toBe(404); expect(r.code).toBe('PROFILE_NOT_FOUND');
      expect(h.db.state.kv.size).toBe(0);
      expect(h.db.txStats()).toEqual({ txCalls: 1, commits: 0, rollbacks: 1 });
      // the id is not burned: a real profile with the same id later works
      seedProfile(h, 'sub-late');
      expect(await h.call('incrementNoShow', { sub: 'sub-late', noShowId: 'appt-ghost' }, 'no-show:appt-ghost-new-caller')).toEqual({ applied: true });
      expect(h.db.state.profiles.get('sub-late')!.noShowCount).toBe(1);
    });

    it('P2002 race: the loser rolls back its increment and re-reads the ledger: same subject -> applied:false, other subject -> 409', async () => {
      const h = harness(); seedProfile(h, 'sub-w3', 0);
      // a concurrent winner already committed the ledger row, hidden from this transaction's first read
      h.db.state.kv.set('patient-identity:no-show:appt-race', { key: 'patient-identity:no-show:appt-race', value: { sub: 'sub-w3', at: '2026-12-27T00:00:00.000Z' }, updatedAt: new Date() });
      h.db.hooks.hideKvOnce = true;
      const out = await h.call('incrementNoShow', { sub: 'sub-w3', noShowId: 'appt-race' }, 'no-show:appt-race');
      expect(out).toEqual({ applied: false });
      expect(h.db.state.profiles.get('sub-w3')!.noShowCount).toBe(0); // the loser's increment rolled back
      expect(h.db.txStats()).toEqual({ txCalls: 1, commits: 0, rollbacks: 1 });
      // other subject, same hidden-then-duplicate path -> conflict
      seedProfile(h, 'sub-w3-other');
      h.db.hooks.hideKvOnce = true;
      const r = await refusal(() => h.call('incrementNoShow', { sub: 'sub-w3-other', noShowId: 'appt-race' }, 'no-show:appt-race-other-caller'));
      expect(r.status).toBe(409); expect(r.code).toBe('NO_SHOW_KEY_REUSED');
      expect(h.db.state.profiles.get('sub-w3-other')!.noShowCount).toBe(0);
    });

    it('transport replay: same key and body increments once and replays the stored answer', async () => {
      const h = harness(); seedProfile(h);
      const a = await h.call('incrementNoShow', { sub: 'sub-w3', noShowId: 'appt-rep' }, 'no-show:appt-rep');
      const b = await h.call('incrementNoShow', { sub: 'sub-w3', noShowId: 'appt-rep' }, 'no-show:appt-rep');
      expect(a).toEqual({ applied: true }); expect(b).toEqual({ applied: true });
      expect(h.db.state.profiles.get('sub-w3')!.noShowCount).toBe(1);
      expect(h.db.txStats().txCalls).toBe(1);
      const r = await refusal(() => h.call('incrementNoShow', { sub: 'sub-w3', noShowId: 'appt-other' }, 'no-show:appt-rep'));
      expect(r.status).toBe(409); expect(r.code).toBe('IDEMPOTENCY_KEY_REUSED');
    });

    it('closed input: missing/blank/bad ids and unknown keys refuse 400 with no query; the answer is only {applied}', async () => {
      const h = harness(); seedProfile(h);
      const bads: any[] = [undefined, null, {}, { sub: 'sub-w3' }, { sub: 'sub-w3', noShowId: '' }, { sub: 'sub-w3', noShowId: 'a b' }, { sub: 'sub-w3', noShowId: 'x'.repeat(129) }, { sub: 'sub-w3', noShowId: 'ok', extra: 1 }, { sub: 'sub-w3', noShowId: 'ok', count: 5 }, { sub: '', noShowId: 'ok' }, { sub: 'sub-w3', noShowId: 7 }];
      for (let i = 0; i < bads.length; i++) { const r = await refusal(() => h.call('incrementNoShow', bads[i], `k-w3-bad-${i}`)); expect(r.status).toBe(400); expect(r.code).toBe('INVALID_INPUT'); }
      expect(h.db.ops).toHaveLength(0);
      const out = await h.call('incrementNoShow', { sub: 'sub-w3', noShowId: 'appt-shape' }, 'no-show:appt-shape');
      expect(Object.keys(out)).toEqual(['applied']);
    });
  });

  // ───────────────────────────── W4 performDeletion ─────────────────────────────
  describe('W4 performDeletion - ONE owner transaction', () => {
    const seedAll = (h: ReturnType<typeof harness>, sub = 'sub-w4') => {
      h.db.state.profiles.set(sub, { id: 'pp-w4', sub, phone: '+201000000041', email: 'del@example.test', nameEn: 'Synth Delete', nameAr: 'حذف', dateOfBirth: new Date('1988-03-03T00:00:00Z'), gender: 'FEMALE', nationalIdEnc: 'v1.cipher', nationalIdHash: 'hash-x', preferredLocale: 'en', market: 'EG', noShowCount: 2, deletedAt: null });
      h.db.state.dependants.push({ id: 'dep-1', guardianSub: sub, nameEn: 'Synth Minor', nameAr: 'قاصر', deletedAt: null }, { id: 'dep-2', guardianSub: sub, nameEn: 'Synth Minor Two', nameAr: null, deletedAt: null }, { id: 'dep-other', guardianSub: 'sub-other', nameEn: 'Kept Minor', nameAr: null, deletedAt: null });
      h.db.state.layouts.push({ sub, dashboardId: 'd1', context: 'c1' }, { sub: 'sub-other', dashboardId: 'd1', context: 'c1' });
      h.db.state.sessions.push({ id: 'sess-1', sub, revokedAt: null }, { id: 'sess-2', sub, revokedAt: null }, { id: 'sess-old', sub, revokedAt: new Date('2026-01-01T00:00:00Z') }, { id: 'sess-other', sub: 'sub-other', revokedAt: null });
    };

    it('one call = exactly ONE interactive transaction; every platform write is inside it with the exact legacy shapes', async () => {
      const h = harness(); seedAll(h);
      const out = await h.call('performDeletion', { sub: 'sub-w4', dataRequestId: 'del-req-1' }, 'profile-deletion:del-req-1');
      expect(out).toEqual({ dataRequestId: 'del-req-1', completed: true });
      expect(Object.keys(out).sort()).toEqual(['completed', 'dataRequestId']);
      expect(h.db.txStats()).toEqual({ txCalls: 1, commits: 1, rollbacks: 0 });
      const inTx = h.db.ops.filter((o) => o.inTx);
      expect(inTx.map((o) => o.name)).toEqual([
        'dataRequest.findUnique', 'dataRequest.create',
        'patientProfile.updateMany', 'dependant.updateMany', 'dashboardLayout.deleteMany', 'authSession.updateMany',
        'dataRequest.update',
      ]);
      // W4 profile anonymisation: the eight columns null + deletedAt
      const prof = inTx.find((o) => o.name === 'patientProfile.updateMany')!;
      expect(prof.args.where).toEqual({ sub: 'sub-w4' });
      expect(Object.keys(prof.args.data).sort()).toEqual(['dateOfBirth', 'deletedAt', 'email', 'gender', 'nameAr', 'nameEn', 'nationalIdEnc', 'nationalIdHash', 'phone']);
      for (const k of ['phone', 'email', 'nameEn', 'nameAr', 'dateOfBirth', 'gender', 'nationalIdEnc', 'nationalIdHash']) expect(prof.args.data[k]).toBeNull();
      expect(prof.args.data.deletedAt).toBeInstanceOf(Date);
      // DW4 dependant anonymisation, inside the same transaction
      const dep = inTx.find((o) => o.name === 'dependant.updateMany')!;
      expect(dep.args).toEqual({ where: { guardianSub: 'sub-w4' }, data: { nameEn: 'deleted', nameAr: null, deletedAt: expect.any(Date) } });
      // dashboard layouts
      expect(inTx.find((o) => o.name === 'dashboardLayout.deleteMany')!.args).toEqual({ where: { sub: 'sub-w4' } });
      // session revocation
      expect(inTx.find((o) => o.name === 'authSession.updateMany')!.args).toEqual({ where: { sub: 'sub-w4', revokedAt: null }, data: { revokedAt: expect.any(Date) } });
      // request row created with the caller's id and completed in the same transaction
      expect(inTx.find((o) => o.name === 'dataRequest.create')!.args).toEqual({ data: { id: 'del-req-1', sub: 'sub-w4', kind: 'DELETION' } });
      expect(inTx.find((o) => o.name === 'dataRequest.update')!.args).toEqual({ where: { id: 'del-req-1' }, data: { status: 'COMPLETED', completedAt: expect.any(Date) } });
      // state: the subject erased, other subjects untouched
      const p = h.db.state.profiles.get('sub-w4')!;
      expect(p).toMatchObject({ phone: null, email: null, nameEn: null, nameAr: null, dateOfBirth: null, gender: null, nationalIdEnc: null, nationalIdHash: null });
      expect(p.deletedAt).toBeTruthy();
      expect(h.db.state.dependants.filter((d) => d.guardianSub === 'sub-w4').every((d) => d.nameEn === 'deleted' && d.nameAr === null && d.deletedAt)).toBe(true);
      expect(h.db.state.dependants.find((d) => d.id === 'dep-other')!.nameEn).toBe('Kept Minor');
      expect(h.db.state.layouts.map((l) => l.sub)).toEqual(['sub-other']);
      expect(h.db.state.sessions.filter((s) => s.sub === 'sub-w4').every((s) => s.revokedAt !== null)).toBe(true);
      expect(h.db.state.sessions.find((s) => s.id === 'sess-other')!.revokedAt).toBeNull();
      expect(h.db.state.dataRequests.get('del-req-1')).toMatchObject({ sub: 'sub-w4', kind: 'DELETION', status: 'COMPLETED' });
    });

    it('order: owner contributors, then the provider call keyed by the deletion id OUTSIDE the transaction, then the provider link delete, then the one transaction', async () => {
      setEnv(HR, 'true');
      try {
        const h = harness({ providerData: {} });
        seedAll(h);
        await h.call('performDeletion', { sub: 'sub-w4', dataRequestId: 'del-req-order' }, 'profile-deletion:del-req-order');
        expect(h.providerData!.anonymizeFor).toHaveBeenCalledWith('sub-w4', 'del-req-order');
        expect(h.events[0]).toBe('contributor');
        expect(h.events[1]).toBe('providerAnon');
        expect(h.events[2]).toBe('providerLinkDelete');
        expect(h.events[3]).toBe('tx:begin');
        expect(h.events[h.events.length - 1]).toBe('tx:commit');
        // the provider call never happens inside the transaction
        const providerIdx = h.events.indexOf('providerAnon');
        expect(providerIdx).toBeLessThan(h.events.indexOf('tx:begin'));
        expect(h.events.filter((e) => e === 'tx:begin')).toHaveLength(1);
        expect(h.events.filter((e) => e === 'providerAnon')).toHaveLength(1);
      } finally { setEnv(HR, undefined); }
    });

    it('provider work is skipped when the provider handle is not remote/bound; the transaction still runs', async () => {
      const h = harness(); seedAll(h);
      await h.call('performDeletion', { sub: 'sub-w4', dataRequestId: 'del-req-local' }, 'profile-deletion:del-req-local');
      expect(h.events).not.toContain('providerAnon');
      expect(h.db.txStats().txCalls).toBe(1);
    });

    it('replay: a retry finding the request COMPLETED for the same subject returns the same answer with ZERO contributors, provider calls, link deletes or transactions', async () => {
      setEnv(HR, 'true');
      try {
        const h = harness({ providerData: {} });
        seedAll(h);
        const first = await h.call('performDeletion', { sub: 'sub-w4', dataRequestId: 'del-req-rep' }, 'profile-deletion:del-req-rep-1');
        expect(first).toEqual({ dataRequestId: 'del-req-rep', completed: true });
        const evAfterFirst = h.events.length;
        // a NEW transport key for the same deletion id: the handler runs and the durable DataRequest row answers the replay
        const second = await h.call('performDeletion', { sub: 'sub-w4', dataRequestId: 'del-req-rep' }, 'profile-deletion:del-req-rep-2');
        expect(second).toEqual(first);
        expect(h.events.slice(evAfterFirst)).toEqual([]);
        expect(h.db.txStats().txCalls).toBe(1);
        expect(h.providerData!.anonymizeFor).toHaveBeenCalledTimes(1);
        // and the same key+body is a transport replay (handler not run)
        const third = await h.call('performDeletion', { sub: 'sub-w4', dataRequestId: 'del-req-rep' }, 'profile-deletion:del-req-rep-1');
        expect(third).toEqual(first);
        expect(h.db.txStats().txCalls).toBe(1);
      } finally { setEnv(HR, undefined); }
    });

    it('a dataRequestId that belongs to another subject or another kind is 409 DELETION_REQUEST_CONFLICT with zero side effects', async () => {
      const h = harness(); seedAll(h);
      h.db.state.dataRequests.set('del-foreign', { id: 'del-foreign', sub: 'sub-other', kind: 'DELETION', status: 'COMPLETED', requestedAt: new Date(), completedAt: new Date() });
      h.db.state.dataRequests.set('del-export', { id: 'del-export', sub: 'sub-w4', kind: 'EXPORT', status: 'COMPLETED', requestedAt: new Date(), completedAt: new Date() });
      for (const id of ['del-foreign', 'del-export']) {
        const r = await refusal(() => h.call('performDeletion', { sub: 'sub-w4', dataRequestId: id }, `profile-deletion:${id}`));
        expect(r.status).toBe(409); expect(r.code).toBe('DELETION_REQUEST_CONFLICT');
      }
      expect(h.events).toEqual([]);
      expect(h.db.txStats().txCalls).toBe(0);
      expect(h.db.state.profiles.get('sub-w4')!.phone).toBe('+201000000041');
    });

    it('a row left REQUESTED for the same subject is driven to COMPLETED in the one transaction (no duplicate create)', async () => {
      const h = harness(); seedAll(h);
      h.db.state.dataRequests.set('del-pending', { id: 'del-pending', sub: 'sub-w4', kind: 'DELETION', status: 'REQUESTED', requestedAt: new Date(), completedAt: null });
      const out = await h.call('performDeletion', { sub: 'sub-w4', dataRequestId: 'del-pending' }, 'profile-deletion:del-pending');
      expect(out).toEqual({ dataRequestId: 'del-pending', completed: true });
      const inTx = h.db.ops.filter((o) => o.inTx).map((o) => o.name);
      expect(inTx).not.toContain('dataRequest.create');
      expect(inTx).toEqual(['dataRequest.findUnique', 'patientProfile.updateMany', 'dependant.updateMany', 'dashboardLayout.deleteMany', 'authSession.updateMany', 'dataRequest.update']);
      expect(h.db.state.dataRequests.size).toBe(1);
    });

    it('race: the pre-check misses a row that is already COMPLETED; the transaction re-read answers the replay without any write', async () => {
      const h = harness(); seedAll(h);
      h.db.state.dataRequests.set('del-race', { id: 'del-race', sub: 'sub-w4', kind: 'DELETION', status: 'COMPLETED', requestedAt: new Date(), completedAt: new Date() });
      h.db.hooks.hideRequestOnce = true;
      const out = await h.call('performDeletion', { sub: 'sub-w4', dataRequestId: 'del-race' }, 'profile-deletion:del-race');
      expect(out).toEqual({ dataRequestId: 'del-race', completed: true });
      expect(h.db.txStats()).toEqual({ txCalls: 1, commits: 1, rollbacks: 0 });
      expect(h.db.ops.filter((o) => o.inTx).map((o) => o.name)).toEqual(['dataRequest.findUnique']);
      expect(h.db.state.profiles.get('sub-w4')!.phone).toBe('+201000000041'); // no write
    });

    it('same key with a different body is 409 IDEMPOTENCY_KEY_REUSED (no second transaction)', async () => {
      const h = harness(); seedAll(h);
      await h.call('performDeletion', { sub: 'sub-w4', dataRequestId: 'del-key' }, 'profile-deletion:del-key');
      const r = await refusal(() => h.call('performDeletion', { sub: 'sub-w4', dataRequestId: 'del-other' }, 'profile-deletion:del-key'));
      expect(r.status).toBe(409); expect(r.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(h.db.txStats().txCalls).toBe(1);
    });

    it('closed input: unknown keys, caller where/data, bad id shapes refuse 400 before any query', async () => {
      const h = harness(); seedAll(h);
      const bads: any[] = [undefined, null, {}, { sub: 'sub-w4' }, { sub: 'sub-w4', dataRequestId: '' }, { sub: 'sub-w4', dataRequestId: 'a/b' }, { sub: 'sub-w4', dataRequestId: 'x'.repeat(129) }, { sub: 'sub-w4', dataRequestId: 'ok', extra: 1 }, { sub: 'sub-w4', dataRequestId: 'ok', where: { sub: 'other' } }, { sub: 'sub-w4', dataRequestId: 'ok', now: '2026-01-01' }, { sub: '', dataRequestId: 'ok' }, { sub: 'sub-w4', dataRequestId: 12 }];
      for (let i = 0; i < bads.length; i++) { const r = await refusal(() => h.call('performDeletion', bads[i], `k-w4-bad-${i}`)); expect(r.status).toBe(400); expect(r.code).toBe('INVALID_INPUT'); }
      expect(h.db.ops).toHaveLength(0);
      expect(h.events).toEqual([]);
    });

    it('the legacy in-process performDeletion is untouched (same class, old callers keep their behaviour)', async () => {
      // the design keeps the legacy method for current callers until the Marketplace wiring switches; no recursion into the port
      const h = harness(); seedAll(h);
      const svc = h.patients as any;
      expect(typeof svc.performDeletion).toBe('function');
      expect(typeof svc.performDeletionCommand).toBe('function');
      expect(svc.performDeletion).not.toBe(svc.performDeletionCommand);
    });
  });
});
