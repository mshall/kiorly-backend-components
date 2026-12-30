/**
 * Q-718 F3 owner-side revoke-first fail-closed offboarding: `patient-identity.offboardingRevokeAccess` (mutating) and
 * `patient-identity.offboardingReconciliation` (read). Additive on the existing port; the tested `offboardingRevokeRelationships`
 * command, its contract and its store stay unchanged (the new command reuses them verbatim as its first step).
 *
 * Order is part of the contract and is asserted: (1) relationships, (2) auth sessions (every established bearer token is bound to a
 * session row, so revoking it invalidates the token on the next request), (3) issued passport tokens, (4) device tokens,
 * (5) reconciliation. Any residual live access fails closed with 409 OFFBOARDING_RECONCILIATION_FAILED; every step is idempotent, so a
 * failure after an earlier step keeps that revocation and a retry with the same transitionId completes it. One append-only audit row
 * is written per transitionId.
 * Red-first: modules are imported lazily so every test fails before the implementation exists. Synthetic rows only; no DB, no network.
 */
import { PORT_DEFS } from '../common/ports/port-definitions';
import { PortRegistry } from './port-registry';
import { ServicePortsModule } from './service-ports.module';
import { revokeOffboardingRelationships } from './offboarding-relationship-store';
import { validateOffboardingRevokeInput } from './offboarding-revoke-contract';

type Row = Record<string, any>;
const loadOps = () => import('./offboarding-access-ops');
const loadWiring = () => import('./relationship-owner-port-wiring');

const NOW_ISO = '2026-12-30T12:00:00.000Z';
const NOW = new Date(NOW_ISO);
const PRAC = 'prac-q718-1';
const SUB = 'sub-q718-departing';
const OTHER = 'sub-q718-other';
const ORG = 'org-q718-1';
const FAC = 'fac-q718-1';
const CANARY = 'CANARY_OFFBOARD_718';
const REL_OPEN = ['ACTIVE', 'SUSPENDED', 'PENDING_COUNTERPARTY', 'UNDER_VERIFICATION'];
const REL_TYPES = ['EMPLOYED_BY', 'WORKS_AT', 'MEMBER_OF', 'CONTRACTS_WITH', 'DELEGATED_ACCESS'];

const goodInput = (over: Row = {}) => ({ transitionId: 'tr-q718-1', subjectPairs: [{ sourceKind: 'PRACTITIONER', sourceId: PRAC }, { sourceKind: 'ACCOUNT', sourceId: SUB }], targetIds: [ORG, FAC], nowIso: NOW_ISO, ...over });
const goodReconcile = (over: Row = {}) => ({ subjectPairs: [{ sourceKind: 'PRACTITIONER', sourceId: PRAC }, { sourceKind: 'ACCOUNT', sourceId: SUB }], targetIds: [ORG, FAC], nowIso: NOW_ISO, ...over });

interface State { rels: Row[]; sessions: Row[]; tokens: Row[]; devices: Row[]; audits: Row[] }
function seedState(): State {
  return {
    rels: [
      { id: 'r1', type: 'EMPLOYED_BY', sourceKind: 'PRACTITIONER', sourceId: PRAC, targetId: ORG, status: 'ACTIVE', validTo: null, reason: null },
      { id: 'r2', type: 'DELEGATED_ACCESS', sourceKind: 'ACCOUNT', sourceId: SUB, targetId: FAC, status: 'SUSPENDED', validTo: null, reason: null },
      { id: 'r3', type: 'EMPLOYED_BY', sourceKind: 'ACCOUNT', sourceId: OTHER, targetId: ORG, status: 'ACTIVE', validTo: null, reason: null },
      { id: 'r4', type: 'EMPLOYED_BY', sourceKind: 'PRACTITIONER', sourceId: PRAC, targetId: 'org-other', status: 'ACTIVE', validTo: null, reason: null },
      { id: 'r5', type: 'EMPLOYED_BY', sourceKind: 'PRACTITIONER', sourceId: PRAC, targetId: ORG, status: 'TERMINATED', validTo: null, reason: null },
    ],
    sessions: [
      { sid: 'sid-1', sub: SUB, revokedAt: null },
      { sid: 'sid-2', sub: SUB, revokedAt: null },
      { sid: 'sid-other', sub: OTHER, revokedAt: null },
      { sid: 'sid-3', sub: SUB, revokedAt: new Date('2026-12-01T00:00:00.000Z') },
    ],
    tokens: [
      { jti: 'j1', subjectSub: SUB, status: 'ISSUED', revokedAt: null },
      { jti: 'j2', subjectSub: SUB, status: 'ISSUED', revokedAt: null },
      { jti: 'j3', subjectSub: SUB, status: 'REDEEMED', revokedAt: null },
      { jti: 'j4', subjectSub: OTHER, status: 'ISSUED', revokedAt: null },
    ],
    devices: [
      { id: 'd1', sub: SUB, revokedAt: null },
      { id: 'd2', sub: SUB, revokedAt: null },
      { id: 'd3', sub: OTHER, revokedAt: null },
    ],
    audits: [],
  };
}

function matchesRel(r: Row, where: Row): boolean {
  return where.OR.some((p: Row) => p.sourceKind === r.sourceKind && p.sourceId === r.sourceId)
    && where.targetId.in.includes(r.targetId) && where.status.in.includes(r.status) && where.type.in.includes(r.type);
}
const inSubs = (where: Row, field: string, row: Row) => where[field].in.includes(row[field]);

function makeFake(initial: State = seedState()) {
  const state = initial;
  const order: string[] = [];
  const calls: Array<{ model: string; method: string; args: Row }> = [];
  const fail: Record<string, Error | null> = {};
  const hooks: { afterSessionUpdate?: (state: State) => void } = {};

  const rec = (model: string, method: string, args: Row) => { calls.push({ model, method, args }); order.push(`${model}.${method}`); const f = fail[`${model}.${method}`]; if (f) { fail[`${model}.${method}`] = null; throw f; } };
  const identityRelationship = {
    updateMany: jest.fn(async (args: Row) => {
      rec('identityRelationship', 'updateMany', args);
      let count = 0;
      for (const r of state.rels) if (matchesRel(r, args.where)) { Object.assign(r, args.data); count += 1; }
      return { count };
    }),
    count: jest.fn(async (args: Row) => { rec('identityRelationship', 'count', args); return state.rels.filter((r) => matchesRel(r, args.where)).length; }),
  };
  const authSession = {
    updateMany: jest.fn(async (args: Row) => {
      rec('authSession', 'updateMany', args);
      let count = 0;
      for (const s of state.sessions) if (inSubs(args.where, 'sub', s) && s.revokedAt === args.where.revokedAt) { s.revokedAt = args.data.revokedAt; count += 1; }
      hooks.afterSessionUpdate?.(state);
      return { count };
    }),
    count: jest.fn(async (args: Row) => { rec('authSession', 'count', args); return state.sessions.filter((s) => inSubs(args.where, 'sub', s) && s.revokedAt === args.where.revokedAt).length; }),
  };
  const passportTokenIssue = {
    updateMany: jest.fn(async (args: Row) => {
      rec('passportTokenIssue', 'updateMany', args);
      let count = 0;
      for (const t of state.tokens) if (inSubs(args.where, 'subjectSub', t) && t.status === args.where.status && t.revokedAt === args.where.revokedAt) { t.status = args.data.status; t.revokedAt = args.data.revokedAt; count += 1; }
      return { count };
    }),
    count: jest.fn(async (args: Row) => { rec('passportTokenIssue', 'count', args); return state.tokens.filter((t) => inSubs(args.where, 'subjectSub', t) && t.status === args.where.status && t.revokedAt === args.where.revokedAt).length; }),
  };
  const deviceToken = {
    updateMany: jest.fn(async (args: Row) => {
      rec('deviceToken', 'updateMany', args);
      let count = 0;
      for (const d of state.devices) if (inSubs(args.where, 'sub', d) && d.revokedAt === args.where.revokedAt) { d.revokedAt = args.data.revokedAt; count += 1; }
      return { count };
    }),
    count: jest.fn(async (args: Row) => { rec('deviceToken', 'count', args); return state.devices.filter((d) => inSubs(args.where, 'sub', d) && d.revokedAt === args.where.revokedAt).length; }),
  };
  const auditLog = {
    findFirst: jest.fn(async (args: Row) => {
      rec('auditLog', 'findFirst', args);
      const hit = state.audits.find((a) => a.action === args.where.action && a.resource === args.where.resource && a.resourceId === args.where.resourceId);
      return hit ? { id: hit.id } : null;
    }),
    create: jest.fn(async (args: Row) => { rec('auditLog', 'create', args); const row = { id: `audit-${state.audits.length + 1}`, createdAt: NOW, ...args.data }; state.audits.push(row); return row; }),
  };
  return { state, order, calls, fail, hooks, db: { identityRelationship, authSession, passportTokenIssue, deviceToken, auditLog } as never, delegates: { identityRelationship, authSession, passportTokenIssue, deviceToken, auditLog } };
}

async function refusal(fn: () => Promise<unknown>): Promise<{ status: number; code: string; msg: string; extra?: Row }> {
  try { await fn(); } catch (e) {
    const x = e as { status?: number; code?: string; message?: string; extra?: Row };
    return { status: x.status ?? 0, code: x.code ?? '', msg: String(x.message ?? ''), extra: x.extra };
  }
  throw new Error('expected refusal');
}

describe('Q-718 F3 declarations and wiring', () => {
  it('declares one mutating command and one read on the existing patient-identity port; the existing offboarding command is unchanged', async () => {
    const ops = (PORT_DEFS['patient-identity'] as any).ops;
    expect(ops.offboardingRevokeAccess).toEqual({ mutating: true, timeoutMs: 15000 });
    expect(ops.offboardingRevokeAccess.durable).toBeUndefined();
    expect(ops.offboardingReconciliation).toEqual({ mutating: false, timeoutMs: 3000 });
    expect(ops.offboardingReconciliation.durable).toBeUndefined();
    expect(ops.offboardingRevokeRelationships).toEqual({ mutating: true, timeoutMs: 10000 });
    expect(PORT_DEFS['patient-identity'].callee).toBe('SHARED');
  });

  it('RelationshipOwnerPortWiring is a ServicePortsModule provider, registers both ops and fails closed 503 without its owner binding', async () => {
    const { RelationshipOwnerPortWiring } = await loadWiring();
    const providers = Reflect.getMetadata('providers', ServicePortsModule) as unknown[];
    expect(providers).toContain(RelationshipOwnerPortWiring);
    const registry = new PortRegistry();
    new RelationshipOwnerPortWiring(registry, undefined).onModuleInit();
    for (const op of ['offboardingRevokeAccess', 'offboardingReconciliation'] as const) {
      expect(registry.has('patient-identity' as never, op)).toBe(true);
      await expect((registry.get('patient-identity' as never, op) as any)(op === 'offboardingRevokeAccess' ? goodInput() : goodReconcile(), { port: 'patient-identity', op, remote: false }))
        .rejects.toMatchObject({ status: 503, code: 'RELATIONSHIP_OWNER_PORT_UNAVAILABLE' });
    }
  });
});

describe('Q-718 F3 offboardingRevokeAccess: ordered, idempotent, reconciled revocation', () => {
  const run = async (f: ReturnType<typeof makeFake>, input: unknown = goodInput()) => {
    const { revokeOffboardingAccess } = await loadOps();
    return revokeOffboardingAccess(f.db, input as never) as Promise<Record<string, any>>;
  };

  it('happy path: revokes relationships FIRST (verbatim existing predicate), then sessions, tokens and device tokens; returns counts and reconciled, with one audit row', async () => {
    const f = makeFake();
    const a = await run(f);
    expect(a).toEqual({
      transitionId: 'tr-q718-1', relationshipsRevoked: 2, sessionsRevoked: 2, tokensRevoked: 2, deviceTokensRevoked: 2, reconciled: true, reasonCodes: ['RECONCILED'],
    });
    expect(f.order).toEqual([
      'identityRelationship.updateMany', 'authSession.updateMany', 'passportTokenIssue.updateMany', 'deviceToken.updateMany',
      'identityRelationship.count', 'authSession.count', 'passportTokenIssue.count', 'deviceToken.count', 'auditLog.findFirst', 'auditLog.create',
    ]);
    // state: exactly the two open relationships of the departing pairs/targets became REVOKED at now for OFFBOARDED; unrelated rows untouched
    for (const id of ['r1', 'r2']) { const r = f.state.rels.find((x) => x.id === id)!; expect(r.status).toBe('REVOKED'); expect(r.validTo).toEqual(NOW); expect(r.reason).toBe('OFFBOARDED'); }
    for (const id of ['r3', 'r4', 'r5']) { const r = f.state.rels.find((x) => x.id === id)!; expect(r.status).toBe(id === 'r5' ? 'TERMINATED' : 'ACTIVE'); expect(r.reason).toBeNull(); }
    for (const s of f.state.sessions.filter((x) => x.sub === SUB)) expect(s.revokedAt).not.toBeNull();
    expect(f.state.sessions.find((x) => x.sub === OTHER)!.revokedAt).toBeNull();
    for (const jti of ['j1', 'j2']) expect(f.state.tokens.find((x) => x.jti === jti)!.revokedAt).not.toBeNull();
    // j3 was already REDEEMED (not an active token) and j4 belongs to another account: untouched
    expect(f.state.tokens.find((x) => x.jti === 'j3')!.revokedAt).toBeNull();
    expect(f.state.tokens.find((x) => x.jti === 'j4')!.revokedAt).toBeNull();
    for (const d of f.state.devices.filter((x) => x.sub === SUB)) expect(d.revokedAt).not.toBeNull();
    expect(f.state.devices.find((x) => x.sub === OTHER)!.revokedAt).toBeNull();
    // answer carries no raw account/practitioner value or canary
    const s = JSON.stringify(a);
    for (const forbidden of [SUB, PRAC, OTHER, ORG, FAC, CANARY]) expect(s).not.toContain(forbidden);
  });

  it('the first step is byte-for-byte the existing offboardingRevokeRelationships updateMany predicate and data', async () => {
    const existing = makeFake();
    await revokeOffboardingRelationships(existing.db as never, validateOffboardingRevokeInput(goodInput()));
    const existingRelCall = existing.calls.find((c) => c.model === 'identityRelationship' && c.method === 'updateMany')!;
    const f = makeFake();
    await run(f);
    const newRelCall = f.calls.find((c) => c.model === 'identityRelationship' && c.method === 'updateMany')!;
    expect(newRelCall.args).toEqual(existingRelCall.args);
    expect(newRelCall.args.bind).toBeUndefined();
    // reconciliation counts use the same relationship predicate
    const relCount = f.calls.find((c) => c.model === 'identityRelationship' && c.method === 'count')!;
    expect(relCount.args.where).toEqual(existingRelCall.args.where);
    expect(existing.order).toEqual(['identityRelationship.updateMany']);
  });

  it('exact predicates: sessions by account sub, tokens only ISSUED unredeemed, device tokens by sub, all set to NOW', async () => {
    const f = makeFake();
    await run(f);
    const by = (m: string) => f.calls.find((c) => `${c.model}.${c.method}` === m)!;
    expect(by('authSession.updateMany').args).toEqual({ where: { sub: { in: [SUB] }, revokedAt: null }, data: { revokedAt: NOW } });
    expect(by('passportTokenIssue.updateMany').args).toEqual({ where: { subjectSub: { in: [SUB] }, status: 'ISSUED', revokedAt: null }, data: { status: 'REVOKED', revokedAt: NOW } });
    expect(by('deviceToken.updateMany').args).toEqual({ where: { sub: { in: [SUB] }, revokedAt: null }, data: { revokedAt: NOW } });
    expect(by('authSession.count').args).toEqual({ where: { sub: { in: [SUB] }, revokedAt: null } });
    expect(by('passportTokenIssue.count').args).toEqual({ where: { subjectSub: { in: [SUB] }, status: 'ISSUED', revokedAt: null } });
    expect(by('deviceToken.count').args).toEqual({ where: { sub: { in: [SUB] }, revokedAt: null } });
    expect(by('auditLog.create').args.data).toEqual({
      actor: 'system:offboarding', action: 'identity.offboarding_access_revoked', resource: 'IdentityOffboarding', resourceId: 'tr-q718-1',
      metadata: { relationshipsRevoked: 2, sessionsRevoked: 2, tokensRevoked: 2, deviceTokensRevoked: 2 },
    });
    expect(by('auditLog.findFirst').args).toEqual({ where: { action: 'identity.offboarding_access_revoked', resource: 'IdentityOffboarding', resourceId: 'tr-q718-1' }, select: { id: true } });
    expect(JSON.stringify(f.state.audits)).not.toContain(SUB);
  });

  it('practitioner without an account: only relationships are revoked; session/token/device steps are skipped and count zero', async () => {
    const f = makeFake();
    const a = await run(f, goodInput({ subjectPairs: [{ sourceKind: 'PRACTITIONER', sourceId: PRAC }] }));
    expect(a).toEqual({ transitionId: 'tr-q718-1', relationshipsRevoked: 1, sessionsRevoked: 0, tokensRevoked: 0, deviceTokensRevoked: 0, reconciled: true, reasonCodes: ['RECONCILED'] });
    expect(f.order).toEqual(['identityRelationship.updateMany', 'identityRelationship.count', 'auditLog.findFirst', 'auditLog.create']);
    expect(f.state.sessions.every((s) => s.sid === 'sid-3' || s.revokedAt === null)).toBe(true);
    expect(f.state.tokens.every((t) => t.revokedAt === null)).toBe(true);
    expect(f.state.devices.every((d) => d.revokedAt === null)).toBe(true);
  });

  it('idempotent retry with the same transitionId returns zero counts, stays reconciled and never writes a second audit row', async () => {
    const f = makeFake();
    const first = await run(f);
    expect(first.reconciled).toBe(true);
    const second = await run(f);
    expect(second).toEqual({ transitionId: 'tr-q718-1', relationshipsRevoked: 0, sessionsRevoked: 0, tokensRevoked: 0, deviceTokensRevoked: 0, reconciled: true, reasonCodes: ['RECONCILED'] });
    expect(f.state.audits).toHaveLength(1);
    expect(f.order.filter((x) => x === 'auditLog.create')).toHaveLength(1);
    // a different transitionId for the same already-revoked departure is an idempotent no-op too and records its own audit row
    const third = await run(f, goodInput({ transitionId: 'tr-q718-2' }));
    expect(third.relationshipsRevoked).toBe(0);
    expect(f.state.audits).toHaveLength(2);
  });

  it('failure recovery: a failure after the relationship step keeps the revocation (revoke-first), returns typed 503 with no cause, and the retry completes', async () => {
    const f = makeFake();
    f.fail['authSession.updateMany'] = new Error(`db down ${CANARY}`);
    const r = await refusal(() => run(f));
    expect(r.status).toBe(503);
    expect(r.code).toBe('OFFBOARDING_ACCESS_UNAVAILABLE');
    expect(r.msg).not.toContain(CANARY);
    // relationships were already revoked before the failure; sessions were not
    expect(f.state.rels.filter((x) => ['r1', 'r2'].includes(x.id)).every((x) => x.status === 'REVOKED')).toBe(true);
    expect(f.state.sessions.filter((x) => x.sub === SUB && x.sid !== 'sid-3').every((x) => x.revokedAt === null)).toBe(true);
    expect(f.state.audits).toHaveLength(0);
    // retry with the same key completes; the earlier relationship revocation is not double counted and access ends up revoked
    const a = await run(f);
    expect(a).toEqual({ transitionId: 'tr-q718-1', relationshipsRevoked: 0, sessionsRevoked: 2, tokensRevoked: 2, deviceTokensRevoked: 2, reconciled: true, reasonCodes: ['RECONCILED'] });
    expect(f.state.audits).toHaveLength(1);
  });

  it('residual access after revocation (a session created in between) fails closed 409 with remaining counts and no audit; a retry reconciles it', async () => {
    const f = makeFake();
    let injected = false;
    f.hooks.afterSessionUpdate = (s) => { if (!injected) { injected = true; s.sessions.push({ sid: 'sid-late', sub: SUB, revokedAt: null }); } };
    const r = await refusal(() => run(f));
    expect(r.status).toBe(409);
    expect(r.code).toBe('OFFBOARDING_RECONCILIATION_FAILED');
    expect(r.extra).toEqual({ remaining: { relationships: 0, sessions: 1, tokens: 0, deviceTokens: 0 } });
    expect(r.msg).not.toContain(SUB);
    expect(f.state.audits).toHaveLength(0);
    // retry revokes the late session and reconciles; one audit row with the retry's counts
    const a = await run(f);
    expect(a).toEqual({ transitionId: 'tr-q718-1', relationshipsRevoked: 0, sessionsRevoked: 1, tokensRevoked: 0, deviceTokensRevoked: 0, reconciled: true, reasonCodes: ['RECONCILED'] });
    expect(f.state.audits).toHaveLength(1);
  });

  it('each ordered step is fail-closed on a source failure: token, device and count failures surface typed 503 and the retry completes', async () => {
    for (const [key, firstCount] of [['passportTokenIssue.updateMany', 2], ['deviceToken.updateMany', 2], ['authSession.count', 2], ['auditLog.create', 0]] as const) {
      const f = makeFake();
      f.fail[key] = new Error(`boom ${CANARY}`);
      const r = await refusal(() => run(f));
      expect(r.status).toBe(503);
      expect(r.code).toBe('OFFBOARDING_ACCESS_UNAVAILABLE');
      expect(r.msg).not.toContain(CANARY);
      const a = await run(f);
      expect(a.reconciled).toBe(true);
      expect(a.sessionsRevoked).toBeLessThanOrEqual(firstCount);
      expect(f.state.audits.length).toBeGreaterThanOrEqual(1);
      expect(f.state.sessions.filter((x) => x.sub === SUB && x.sid !== 'sid-3').every((x) => x.revokedAt !== null)).toBe(true);
    }
  });

  it('closed input: the existing strict contract refuses extra keys, empty or oversized lists, bad kinds, bad ISO time and bad transitionId with 400 before any DB call', async () => {
    const base = goodInput();
    const bad: unknown[] = [
      null, [], {}, { ...base, where: { id: 'x' } }, { ...base, data: {} },
      { ...base, subjectPairs: [] }, { ...base, subjectPairs: Array.from({ length: 5 }, () => base.subjectPairs[0]) },
      { ...base, subjectPairs: [{ sourceKind: 'ORGANIZATION', sourceId: 'o1' }] },
      { ...base, targetIds: [] }, { ...base, targetIds: Array.from({ length: 201 }, (_, i) => `t${i}`) },
      { ...base, nowIso: CANARY }, { ...base, nowIso: '2026-02-31T00:00:00.000Z' }, { ...base, transitionId: '' }, { ...base, transitionId: 'bad id' },
      new Proxy({}, { get() { throw new Error(CANARY); } }),
    ];
    for (const b of bad) {
      const f = makeFake();
      const r = await refusal(() => run(f, b));
      expect(r.status).toBe(400);
      expect(r.code).toBe('INVALID_INPUT');
      expect(r.msg).not.toContain(CANARY);
      expect(f.calls).toHaveLength(0);
    }
  });
});

describe('Q-718 F3 offboardingReconciliation: read-only residual-access check', () => {
  const rec = async (f: ReturnType<typeof makeFake>, input: unknown = goodReconcile()) => {
    const { reconcileOffboardingAccess } = await loadOps();
    return reconcileOffboardingAccess(f.db, input as never) as Promise<Record<string, any>>;
  };

  it('reports residual live access without writing anything, and clean state as reconciled', async () => {
    const dirty = makeFake();
    const a = await rec(dirty);
    expect(a).toEqual({
      reconciled: false, remaining: { relationships: 2, sessions: 2, tokens: 2, deviceTokens: 2 }, reasonCodes: ['RESIDUAL_ACCESS_REMAINS'],
    });
    expect(Object.keys(a).sort()).toEqual(['reasonCodes', 'reconciled', 'remaining']);
    expect(dirty.order.every((x) => x.endsWith('.count'))).toBe(true);
    expect(dirty.state.audits).toHaveLength(0);
    expect(JSON.stringify(a)).not.toContain(SUB);

    const clean = makeFake();
    await (await loadOps()).revokeOffboardingAccess(clean.db, goodInput());
    clean.order.length = 0;
    const b = await rec(clean);
    expect(b).toEqual({ reconciled: true, remaining: { relationships: 0, sessions: 0, tokens: 0, deviceTokens: 0 }, reasonCodes: ['RECONCILED'] });
    expect(clean.order).toEqual(['identityRelationship.count', 'authSession.count', 'passportTokenIssue.count', 'deviceToken.count']);
  });

  it('a practitioner-only scope reconciles relationships only and reports zeros for the account-scoped tables', async () => {
    const f = makeFake();
    const onlyPrac = { subjectPairs: [{ sourceKind: 'PRACTITIONER', sourceId: PRAC }] };
    // fresh state: only r1 (PRACTITIONER -> ORG) is in scope; session/token/device tables are not even queried
    const before = await rec(f, goodReconcile(onlyPrac));
    expect(before).toEqual({ reconciled: false, remaining: { relationships: 1, sessions: 0, tokens: 0, deviceTokens: 0 }, reasonCodes: ['RESIDUAL_ACCESS_REMAINS'] });
    expect(f.order).toEqual(['identityRelationship.count']);
    f.order.length = 0;
    await (await loadOps()).revokeOffboardingAccess(f.db, goodInput(onlyPrac));
    expect(f.state.rels.find((x) => x.id === 'r1')!.status).toBe('REVOKED');
    f.order.length = 0;
    const a = await rec(f, goodReconcile(onlyPrac));
    expect(a).toEqual({ reconciled: true, remaining: { relationships: 0, sessions: 0, tokens: 0, deviceTokens: 0 }, reasonCodes: ['RECONCILED'] });
    expect(f.order).toEqual(['identityRelationship.count']);
  });

  it('closed input: exact keys only, hostile getters and invalid values refuse 400 before any read', async () => {
    const base = goodReconcile();
    const bad: unknown[] = [null, [], {}, { ...base, transitionId: 'tr-1' }, { ...base, where: {} }, { ...base, subjectPairs: [] }, { ...base, targetIds: [] }, { ...base, nowIso: CANARY }, { ...base, subjectPairs: [{ sourceKind: 'PROVIDER', sourceId: 'x' }] }, new Proxy({}, { get() { throw new Error(CANARY); } })];
    for (const b of bad) {
      const f = makeFake();
      const r = await refusal(() => rec(f, b));
      expect(r.status).toBe(400);
      expect(r.code).toBe('INVALID_INPUT');
      expect(r.msg).not.toContain(CANARY);
      expect(f.calls).toHaveLength(0);
    }
  });

  it('source failure on a count is a typed 503 with no cause', async () => {
    const f = makeFake();
    f.fail['authSession.count'] = new Error(`db down ${CANARY}`);
    const r = await refusal(() => rec(f));
    expect(r.status).toBe(503);
    expect(r.code).toBe('OFFBOARDING_ACCESS_UNAVAILABLE');
    expect(r.msg).not.toContain(CANARY);
  });
});

describe('Q-718 F3 wiring through the port registry', () => {
  it('serves both commands with a PrismaService-shaped binding; composition and audit stay owner-side', async () => {
    const { RelationshipOwnerPortWiring } = await loadWiring();
    const f = makeFake();
    const registry = new PortRegistry();
    new RelationshipOwnerPortWiring(registry, f.db as never).onModuleInit();
    const a = await (registry.get('patient-identity' as never, 'offboardingRevokeAccess') as any)(goodInput(), { port: 'patient-identity', op: 'offboardingRevokeAccess', remote: false, idempotencyKey: 'offb-k1' });
    expect(a).toMatchObject({ transitionId: 'tr-q718-1', relationshipsRevoked: 2, sessionsRevoked: 2, tokensRevoked: 2, deviceTokensRevoked: 2, reconciled: true });
    const b = await (registry.get('patient-identity' as never, 'offboardingReconciliation') as any)(goodReconcile(), { port: 'patient-identity', op: 'offboardingReconciliation', remote: false });
    expect(b).toEqual({ reconciled: true, remaining: { relationships: 0, sessions: 0, tokens: 0, deviceTokens: 0 }, reasonCodes: ['RECONCILED'] });
    expect(f.state.audits).toHaveLength(1);
  });
});
