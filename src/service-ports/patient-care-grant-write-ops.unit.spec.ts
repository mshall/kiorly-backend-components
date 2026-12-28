/**
 * Q-308 (C10 S3a, BC-first per coordinator ruling `20261228T0925Z`): two `CareFamilyGrant` owner write commands on the existing
 * `patient-identity` port (`updateCareFamilyGrantScopes`, `revokeCareFamilyGrant`). Synthetic data and in-memory delegates only:
 * no database, network, flag flip on any environment or deploy. `RecordAccessEvent` is MARKETPLACE-owned (`model-databases.json`),
 * so these owner commands must never touch it.
 */
import { PORT_DEFS } from '../common/ports/port-definitions';
import { PortClients } from './port-clients';
import { PortUnavailableError } from './port-contract';
import { PortRegistry } from './port-registry';
import { MemoryPortStateStore } from './port-state-store';
import { SharedPortHandlers } from './shared-port-handlers';
import { PatientService } from '../patient/patient.service';

type Row = Record<string, any>;
const clone = <T>(v: T): T => {
  if (v === undefined || v === null) return v;
  if (v instanceof Date) return new Date(v.getTime()) as unknown as T;
  if (Array.isArray(v)) return v.map((x) => clone(x)) as unknown as T;
  if (typeof v === 'object') { const o: Record<string, unknown> = {}; for (const k of Object.keys(v as Record<string, unknown>)) o[k] = clone((v as Record<string, unknown>)[k]); return o as T; }
  return v;
};

function matchWhere(r: Row, where: Row): boolean {
  if (where.OR && !where.OR.some((sub: Row) => matchWhere(r, sub))) return false;
  if (where.id !== undefined && r.id !== where.id) return false;
  if (where.ownerSub !== undefined && r.ownerSub !== where.ownerSub) return false;
  if (where.memberSub !== undefined && r.memberSub !== where.memberSub) return false;
  if (where.revokedAt === null && r.revokedAt !== null) return false;
  if (where.status && where.status.in && !where.status.in.includes(r.status)) return false;
  return true;
}

function makeDb(seed: Row[] = []) {
  const grants = seed.map((r) => clone(r)) as Row[];
  const ops: Array<{ name: string; args: unknown }> = [];
  const recordAccessCreate = jest.fn(async () => { throw new Error('cross-database audit write forbidden'); });
  const delegate = {
    updateMany: jest.fn(async ({ where, data }: any) => {
      ops.push({ name: 'careFamilyGrant.updateMany', args: { where: clone(where), data: clone(data) } });
      let count = 0;
      for (const g of grants) if (matchWhere(g, where)) { count++; Object.assign(g, clone(data)); }
      return { count };
    }),
    findUnique: jest.fn(async ({ where, select }: any) => {
      ops.push({ name: 'careFamilyGrant.findUnique', args: { where: clone(where), select: clone(select) } });
      const found = grants.find((g) => g.id === where.id);
      if (!found) return null;
      if (!select) return clone(found);
      const out: Row = {};
      for (const k of Object.keys(select)) if (select[k]) out[k] = clone(found[k]);
      return out;
    }),
  };
  return { grants, ops, delegate, recordAccessCreate, prisma: { careFamilyGrant: delegate, recordAccessEvent: { create: recordAccessCreate } as any } as any };
}

const prevEnv: Record<string, string | undefined> = {};
function setEnv(k: string, v: string | undefined) { if (!(k in prevEnv)) prevEnv[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }

function harness(seed: Row[] = []) {
  const db = makeDb(seed);
  const outbox = { register: jest.fn() };
  const patients = new PatientService(db.prisma, {} as never, {} as never, outbox as never, {} as never, {} as never, undefined);
  const registry = new PortRegistry();
  new SharedPortHandlers(registry, patients, {} as never, {} as never, {} as never, undefined, db.prisma).onModuleInit();
  const store = new MemoryPortStateStore();
  const transport = { call: jest.fn(async () => { throw new PortUnavailableError('PORT_NETWORK', 'down'); }) };
  const clients = new PortClients(registry, store, transport as never, undefined, undefined);
  const call = (op: string, input: unknown, key?: string) => clients.call('patient-identity' as never, op, input, key === undefined ? {} : { idempotencyKey: key });
  return { db, patients, registry, call, outbox, transport };
}

async function refusal(fn: () => Promise<unknown>): Promise<{ status: number; code: string }> {
  try { await fn(); } catch (e) {
    const x = e as any;
    const status = typeof x.getStatus === 'function' ? x.getStatus() : x.status;
    const resp = typeof x.getResponse === 'function' ? x.getResponse() : undefined;
    return { status, code: (resp && resp.code) || x.code };
  }
  throw new Error('expected a refusal, the call resolved');
}

const G1 = (): Row => ({ id: 'kg_01', ownerSub: 'sub-owner', memberSub: 'sub-member', status: 'PENDING', scope: 'VIEW', scopes: ['VISITS'], expiresAt: new Date('2026-12-30T00:00:00.000Z'), revokedAt: null });
const OP_SCOPE = 'updateCareFamilyGrantScopes';
const OP_REVOKE = 'revokeCareFamilyGrant';
const SCOPE_BODY = { sub: 'sub-owner', grantId: 'kg_01', scopes: ['RESULTS', 'IMAGING'] };

describe('Q-308: CareFamilyGrant owner write commands on patient-identity', () => {
  const E = 'SEPARATION_PORT_PATIENT_IDENTITY_SERVE';
  const R = 'SEPARATION_PORT_PATIENT_IDENTITY_REMOTE';
  beforeAll(() => { setEnv(E, 'true'); setEnv(R, undefined); });
  afterAll(() => { for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  it('two additive mutating non-durable 5000 ms ops on existing patient-identity; sibling ops unchanged; no new port', () => {
    const ops: any = (PORT_DEFS['patient-identity'] as any).ops;
    expect(ops[OP_SCOPE]).toMatchObject({ mutating: true, timeoutMs: 5000 });
    expect(ops[OP_SCOPE].durable).toBeFalsy();
    expect(ops[OP_REVOKE]).toMatchObject({ mutating: true, timeoutMs: 5000 });
    expect(ops[OP_REVOKE].durable).toBeFalsy();
    expect(ops.updateDependant).toMatchObject({ mutating: true, timeoutMs: 5000 });
    expect(ops.guardianFacts).toMatchObject({ mutating: false, timeoutMs: 3000 });
    expect(PORT_DEFS['owner-write-platform' as never]).toBeUndefined();
  });

  it('both require a transport idempotency key before any DB call (PortClients 400 IDEMPOTENCY_KEY_REQUIRED)', async () => {
    const h = harness([G1()]);
    for (const [op, body] of [[OP_SCOPE, SCOPE_BODY], [OP_REVOKE, { sub: 'sub-owner', grantId: 'kg_01' }]] as const) {
      const r = await refusal(() => h.call(op, body));
      expect(r).toMatchObject({ status: 400, code: 'IDEMPOTENCY_KEY_REQUIRED' });
    }
    expect(h.db.ops).toHaveLength(0);
  });

  it('non-durable: remote owner unavailable rejects PORT_NETWORK with no outbox row and no local DB call', async () => {
    setEnv(R, 'true');
    try {
      const h = harness([G1()]);
      const r = await refusal(() => h.call(OP_SCOPE, SCOPE_BODY, 'k-remote-down'));
      expect(r.code).toBe('PORT_NETWORK');
      expect(h.outbox.register).not.toHaveBeenCalled();
      expect(h.db.ops).toHaveLength(0);
    } finally { setEnv(R, undefined); }
  });

  it('registers ONLY on serving owner; per-handler re-check refuses 404 PORT_NOT_SERVED after flag flips off before DB work', async () => {
    setEnv(E, 'false');
    try {
      const h = harness([G1()]);
      expect(h.registry.has('patient-identity' as never, OP_SCOPE)).toBe(false);
      expect(h.registry.has('patient-identity' as never, OP_REVOKE)).toBe(false);
      expect(h.registry.has('patient-identity' as never, 'profileFacts')).toBe(true);
    } finally { setEnv(E, 'true'); }

    const h = harness([G1()]);
    setEnv(E, 'false');
    try {
      for (const [op, body] of [[OP_SCOPE, SCOPE_BODY], [OP_REVOKE, { sub: 'sub-owner', grantId: 'kg_01' }]] as const) {
        expect(h.registry.has('patient-identity' as never, op)).toBe(true);
        const handler = h.registry.get('patient-identity' as never, op);
        const r = await refusal(async () => handler(body, { port: 'patient-identity' as never, op, remote: false }));
        expect(r).toMatchObject({ status: 404, code: 'PORT_NOT_SERVED' });
      }
      expect(h.db.ops).toHaveLength(0);
    } finally { setEnv(E, 'true'); }
  });

  it('updateCareFamilyGrantScopes: owner sets scopes (deduped), narrow answer without member/status fields, natural absolute-assignment idempotency', async () => {
    const h = harness([G1()]);
    const ans: any = await h.call(OP_SCOPE, { sub: 'sub-owner', grantId: 'kg_01', scopes: ['RESULTS', 'IMAGING', 'RESULTS'] }, 's-1');
    expect(ans).toEqual({ updated: true, grantId: 'kg_01', scopes: ['RESULTS', 'IMAGING'] });
    expect(Object.keys(ans).sort()).toEqual(['grantId', 'scopes', 'updated']);
    expect(h.db.grants[0].scopes).toEqual(['RESULTS', 'IMAGING']);
    expect(h.db.grants[0].status).toBe('PENDING');
    const again: any = await h.call(OP_SCOPE, SCOPE_BODY, 's-new-transport-key');
    expect(again).toEqual({ updated: true, grantId: 'kg_01', scopes: ['RESULTS', 'IMAGING'] });
    expect(h.db.recordAccessCreate).not.toHaveBeenCalled();
  });

  it('updateCareFamilyGrantScopes: legacy where — non-owner caller, revoked status or revokedAt set -> 404 GRANT_NOT_FOUND, row unchanged', async () => {
    for (const over of [{}, { status: 'REVOKED', revokedAt: new Date('2026-12-28T00:00:00.000Z') }]) {
      const row = { ...G1(), ...over };
      const h = harness([row]);
      const body = 'status' in over ? SCOPE_BODY : { ...SCOPE_BODY, sub: 'sub-member' };
      const r = await refusal(() => h.call(OP_SCOPE, body, 's-deny'));
      expect(r).toMatchObject({ status: 404, code: 'GRANT_NOT_FOUND' });
      expect(h.db.grants[0].scopes).toEqual(['VISITS']);
      expect(h.db.recordAccessCreate).not.toHaveBeenCalled();
    }
    const hRev = harness([{ ...G1(), revokedAt: new Date('2026-12-28T00:00:00.000Z') }]);
    const r2 = await refusal(() => hRev.call(OP_SCOPE, SCOPE_BODY, 's-deny2'));
    expect(r2).toMatchObject({ status: 404, code: 'GRANT_NOT_FOUND' });
  });

  it('scope update input validation: closed keys (no where/data injection), bad types, SCOPES_REQUIRED, SCOPE_UNKNOWN, all 400 before any DB call', async () => {
    const h = harness([G1()]);
    const badShape: unknown[] = [
      null, [], 'x',
      { ...SCOPE_BODY, where: {} }, { ...SCOPE_BODY, data: {} }, { ...SCOPE_BODY, ownerSub: 'sub-owner' },
      { sub: '', grantId: 'kg_01', scopes: ['VISITS'] }, { sub: 'x'.repeat(201), grantId: 'kg_01', scopes: ['VISITS'] },
      { sub: 'sub-owner', grantId: 'bad id with spaces', scopes: ['VISITS'] },
      { sub: 'sub-owner', grantId: 'kg_01', scopes: 'VISITS' },
      { sub: 'sub-owner', grantId: 'kg_01', scopes: [1] },
    ];
    for (let i = 0; i < badShape.length; i++) {
      const r = await refusal(() => h.call(OP_SCOPE, badShape[i], `bad-s-${i}`));
      expect(r.status).toBe(400);
    }
    const empty = await refusal(() => h.call(OP_SCOPE, { ...SCOPE_BODY, scopes: [] }, 'bad-empty'));
    expect(empty).toMatchObject({ status: 400, code: 'SCOPES_REQUIRED' });
    for (const s of [['visits'], ['PAY_ALL'], ['MEDICAL']]) {
      const r = await refusal(() => h.call(OP_SCOPE, { ...SCOPE_BODY, scopes: s }, `bad-u-${s[0]}`));
      expect(r).toMatchObject({ status: 400, code: 'SCOPE_UNKNOWN' });
    }
    expect(h.db.ops).toHaveLength(0);
    expect(h.db.grants[0].scopes).toEqual(['VISITS']);
  });

  it('all 8 legacy timeline categories accepted', async () => {
    const all = ['VISITS', 'CARE_PLANS', 'RESULTS', 'IMAGING', 'PRESCRIPTIONS', 'DISPENSING', 'RECEIPTS', 'FOLLOW_UPS'];
    const h = harness([G1()]);
    const ans: any = await h.call(OP_SCOPE, { ...SCOPE_BODY, scopes: all }, 'all-8');
    expect(ans.scopes).toEqual(all);
  });

  it('revokeCareFamilyGrant: owner and member may revoke PENDING or ACTIVE grant; narrow answer and REVOKED status', async () => {
    for (const actor of ['sub-owner', 'sub-member']) {
      const h = harness([G1()]);
      const ans: any = await h.call(OP_REVOKE, { sub: actor, grantId: 'kg_01' }, `rev-${actor}`);
      expect(ans).toEqual({ revoked: true, grantId: 'kg_01' });
      expect(Object.keys(ans).sort()).toEqual(['grantId', 'revoked']);
      expect(h.db.grants[0].status).toBe('REVOKED');
      expect(h.db.grants[0].revokedAt).toBeInstanceOf(Date);
      expect(h.db.recordAccessCreate).not.toHaveBeenCalled();
    }
    const hAct = harness([{ ...G1(), status: 'ACTIVE' }]);
    expect(await hAct.call(OP_REVOKE, { sub: 'sub-owner', grantId: 'kg_01' }, 'rev-act')).toEqual({ revoked: true, grantId: 'kg_01' });
  });

  it('revokeCareFamilyGrant: durable-state idempotency on new transport key keeps revokedAt unchanged; same key replays without a second updateMany', async () => {
    const h = harness([G1()]);
    const first: any = await h.call(OP_REVOKE, { sub: 'sub-owner', grantId: 'kg_01' }, 'rev-key-1');
    expect(first.revoked).toBe(true);
    const t0 = h.db.grants[0].revokedAt.getTime();
    const replay: any = await h.call(OP_REVOKE, { sub: 'sub-owner', grantId: 'kg_01' }, 'rev-key-1');
    expect(replay).toEqual(first);
    expect(h.db.delegate.updateMany).toHaveBeenCalledTimes(1);
    const newKey: any = await h.call(OP_REVOKE, { sub: 'sub-owner', grantId: 'kg_01' }, 'rev-key-2');
    expect(newKey).toEqual({ revoked: false, grantId: 'kg_01' });
    expect(h.db.grants[0].revokedAt.getTime()).toBe(t0);
  });

  it('revokeCareFamilyGrant: unknown or another user\'s grant is 404 GRANT_NOT_FOUND; invalid input 400 before any DB call', async () => {
    const h = harness([G1()]);
    const other = await refusal(() => h.call(OP_REVOKE, { sub: 'sub-stranger', grantId: 'kg_01' }, 'rev-other'));
    expect(other).toMatchObject({ status: 404, code: 'GRANT_NOT_FOUND' });
    const missing = await refusal(() => h.call(OP_REVOKE, { sub: 'sub-owner', grantId: 'kg_nope' }, 'rev-missing'));
    expect(missing).toMatchObject({ status: 404, code: 'GRANT_NOT_FOUND' });
    expect(h.db.ops.filter((o) => o.name === 'careFamilyGrant.updateMany')).toHaveLength(2);
    expect(h.db.grants[0].status).toBe('PENDING');

    const hBad = harness([G1()]);
    const bads: unknown[] = [null, { sub: '', grantId: 'kg_01' }, { sub: 'sub-owner', grantId: 'bad id' }, { sub: 'sub-owner', grantId: 'kg_01', status: 'REVOKED' }];
    for (let i = 0; i < bads.length; i++) {
      const r = await refusal(() => hBad.call(OP_REVOKE, bads[i], `bad-r-${i}`));
      expect(r.status).toBe(400);
    }
    expect(hBad.db.ops).toHaveLength(0);
  });

  it('PatientService command methods exist and return narrow typed answers directly (service-level unit)', async () => {
    const p: any = harness([G1()]).patients;
    const a = await p.updateCareFamilyGrantScopesCommand(SCOPE_BODY);
    expect(a).toEqual({ updated: true, grantId: 'kg_01', scopes: ['RESULTS', 'IMAGING'] });
    const b = await p.revokeCareFamilyGrantCommand({ sub: 'sub-owner', grantId: 'kg_01' });
    expect(b).toEqual({ revoked: true, grantId: 'kg_01' });
  });
});
