/**
 * Q-718 F2 + F4 owner-side relationship ops (additive on `patient-identity`):
 *  - `delegationDecision`: purpose- and scope-specific delegation and clinical-scope decision evaluated inside the owner. No row,
 *    permissions, evidence or raw restrictions block crosses; an allowed acting decision returns only the derived
 *    `{ principalSub, scope, validTo }` (validTo only when allowed). CLINICAL is never inferred from PAY/SCHEDULE and is only
 *    decidable for the CARE purpose. No delegation row, list of counterpart accounts or expiry of a denied grant is returned.
 *  - `relationshipReviewerProjection`: scoped relationship-row projection for the legal/reviewer fields (evidenceRef, agreementRef,
 *    reason, requestedBy, requestedSide, decidedBy, decidedAt, suspendedBy, version) only for an active owner-side identity reviewer
 *    (active internal staff with an identity role, or a live active role delegation). Unauthorised and unknown answer identically
 *    BEFORE any relationship read; market/createdAt/updatedAt never cross.
 * Red-first: modules are imported lazily so every test fails before the implementation exists. Synthetic rows only; no DB, no network.
 */
import { PORT_DEFS } from '../common/ports/port-definitions';
import { IDENTITY_ROLES } from '../organization-registry/identity-access';
import { ServicePortsModule } from './service-ports.module';
import { PortRegistry } from './port-registry';

type Row = Record<string, any>;
const loadDecision = () => import('./relationship-owner-decision-ops');
const loadRules = () => import('../relationships/relationship-rules');
const loadWiring = () => import('./relationship-owner-port-wiring');
const PREV_SERVE = process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE;
beforeEach(() => { process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE = 'true'; });
afterEach(() => { if (PREV_SERVE === undefined) delete process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE; else process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE = PREV_SERVE; });
/** Proxy whose declared keys exist to Object.keys but whose property reads all throw: proves the getter really fires. */
const throwingKeys = (keys: string[]) => new Proxy({}, { ownKeys: () => keys, getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true, value: 'x' }), get: () => { throw new Error(CANARY); } });

const NOW = new Date('2026-12-30T12:00:00.000Z');
const SUB = 'sub-q718-delegate';
const PRINCIPAL = 'sub-q718-principal';
const OTHER = 'sub-q718-other';
const REL_ID = 'rel-q718-1';
const VALID = '2027-01-31T00:00:00.000Z';
const CANARY = 'CANARY_DO_NOT_ECHO_718';

function relationRow(over: Row = {}): Row {
  return {
    id: REL_ID, type: 'DELEGATED_ACCESS', sourceKind: 'ACCOUNT', sourceId: SUB, targetKind: 'ACCOUNT', targetId: PRINCIPAL,
    status: 'ACTIVE', validFrom: new Date('2026-12-01T00:00:00.000Z'), validTo: new Date(VALID),
    permissions: ['VIEW_ORG', 'SCHEDULE'], requestedSide: 'TARGET', restrictions: { familyScope: ['PAY', 'SCHEDULE', 'CLINICAL'], purposes: ['ADMIN', 'CARE', 'FINANCE', 'OPERATIONS'] },
    ...over,
  };
}

function makeDb(rows: Row[]) {
  const calls: Array<{ where: Row; select: Row; take?: number; orderBy?: Row }> = [];
  const findMany = jest.fn(async (args: { where: Row; select: Row; take?: number; orderBy?: Row }) => {
    calls.push({ where: args.where, select: args.select, take: args.take, orderBy: args.orderBy });
    const w = args.where;
    return rows
      .filter((r) => ['type', 'sourceKind', 'sourceId', 'targetKind', 'targetId', 'status'].every((k) => w[k] === undefined || w[k] === r[k]))
      .map((r) => Object.fromEntries(Object.keys(args.select).filter((k) => args.select[k]).map((k) => [k, r[k]])));
  });
  return { db: { findMany } as never, findMany, calls };
}

const pair = (over: Row = {}) => ({ sub: SUB, principalSub: PRINCIPAL, scope: 'CLINICAL', purpose: 'CARE', ...over });

async function refusal(fn: () => Promise<unknown>): Promise<{ status: number; code: string; msg: string }> {
  try { await fn(); } catch (e) {
    const x = e as { status?: number; code?: string; message?: string };
    return { status: x.status ?? 0, code: x.code ?? '', msg: String(x.message ?? '') };
  }
  throw new Error('expected refusal');
}

describe('Q-718 F2/F4 declarations and wiring', () => {
  it('declares two additive read ops on the existing patient-identity port; sibling ops and port count unchanged', async () => {
    const ops = (PORT_DEFS['patient-identity'] as any).ops;
    expect(ops.delegationDecision).toEqual({ mutating: false, timeoutMs: 3000 });
    expect(ops.relationshipReviewerProjection).toEqual({ mutating: false, timeoutMs: 3000 });
    for (const n of ['dependantAuthority', 'dependantLabels', 'dependantBookingIdentity', 'offboardingRevokeRelationships', 'guardianDependantIds']) expect(ops[n]).toBeDefined();
    expect(PORT_DEFS['patient-identity'].callee).toBe('SHARED');
    const { PORT_NAMES } = await import('../common/ports/port-definitions');
    expect(PORT_NAMES).toHaveLength(Object.keys(PORT_DEFS).length);
  });

  it('RelationshipOwnerPortWiring is a ServicePortsModule provider, registers both ops and fails closed 503 when its owner binding is absent', async () => {
    const { RelationshipOwnerPortWiring } = await loadWiring();
    const providers = Reflect.getMetadata('providers', ServicePortsModule) as unknown[];
    expect(providers).toContain(RelationshipOwnerPortWiring);
    const registry = new PortRegistry();
    new RelationshipOwnerPortWiring(registry, undefined).onModuleInit();
    for (const op of ['delegationDecision', 'relationshipReviewerProjection'] as const) {
      expect(registry.has('patient-identity' as never, op)).toBe(true);
      await expect((registry.get('patient-identity' as never, op) as any)(op === 'delegationDecision' ? pair() : { sub: SUB, relationshipId: REL_ID }, { port: 'patient-identity', op, remote: false }))
        .rejects.toMatchObject({ status: 503, code: 'RELATIONSHIP_OWNER_PORT_UNAVAILABLE' });
    }
  });
});

describe('Q-718 F2 delegationDecision: purpose- and scope-specific delegation decision at the owner', () => {
  const call = async (rows: Row[], input: unknown, now = NOW) => {
    const { delegationDecision } = await loadDecision();
    return delegationDecision(makeDb(rows).db, input, now) as Promise<Record<string, any>>;
  };

  it('active live delegation grants the requested scope for the purpose and returns ONLY the derived acting decision', async () => {
    const d = makeDb([relationRow()]);
    const { delegationDecision } = await loadDecision();
    const a = await delegationDecision(d.db, pair(), NOW);
    expect(a).toEqual({ allowed: true, principalSub: PRINCIPAL, scope: 'CLINICAL', purpose: 'CARE', reasonCodes: ['DELEGATED_SCOPE'], validTo: VALID });
    expect(Object.keys(a).sort()).toEqual(['allowed', 'principalSub', 'purpose', 'reasonCodes', 'scope', 'validTo']);
    const s = JSON.stringify(a);
    for (const forbidden of [SUB, CANARY, 'familyScope', 'permissions', 'restrictions', 'evidenceRef', 'requestedBy', 'decidedBy', REL_ID]) expect(s).not.toContain(forbidden);
    expect(d.calls).toHaveLength(1);
    expect(d.calls[0].where).toEqual({ type: 'DELEGATED_ACCESS', sourceKind: 'ACCOUNT', sourceId: SUB, targetKind: 'ACCOUNT', targetId: PRINCIPAL });
    expect(Object.keys(d.calls[0].select).sort()).toEqual(['permissions', 'requestedSide', 'restrictions', 'sourceId', 'sourceKind', 'status', 'targetId', 'targetKind', 'type', 'validFrom', 'validTo']);
    expect(d.calls[0].select.id).toBeUndefined();
    expect(d.calls[0].take).toBe(100);
    expect(d.calls[0].orderBy).toEqual([{ status: 'asc' }, { validTo: { sort: 'desc', nulls: 'last' } }]);
  });

  it('IR Q-767: a delegate-requested row never grants; a row needs a delegable permission and a principal-initiated requestedSide', async () => {
    for (const requestedSide of ['SOURCE', 'BOTH', 'OPS']) {
      expect(await call([relationRow({ requestedSide })], pair())).toMatchObject({ allowed: false, reasonCodes: ['DELEGATION_NOT_PRINCIPAL_INITIATED'] });
    }
    expect(await call([relationRow({ requestedSide: undefined })], pair())).toMatchObject({ allowed: false, reasonCodes: ['DELEGATION_INVALID'] });
    expect(await call([relationRow({ requestedSide: 'SOMETHING' })], pair())).toMatchObject({ allowed: false, reasonCodes: ['DELEGATION_INVALID'] });
    // measured IR probe: a delegate-requested row with permissions: [] was allowed for CLINICAL; both defects now fail closed
    expect(await call([relationRow({ requestedSide: 'SOURCE', permissions: [] })], pair())).toMatchObject({ allowed: false, reasonCodes: ['DELEGATION_INVALID'] });
    expect(await call([relationRow({ permissions: [] })], pair())).toMatchObject({ allowed: false, reasonCodes: ['DELEGATION_INVALID'] });
    expect(await call([relationRow({ permissions: ['MANAGE_RELATIONSHIPS'] })], pair())).toMatchObject({ allowed: false, reasonCodes: ['DELEGATION_INVALID'] });
    expect(await call([relationRow({ permissions: 'VIEW_ORG' })], pair())).toMatchObject({ allowed: false, reasonCodes: ['DELEGATION_INVALID'] });
    // not only CLINICAL: PAY and SCHEDULE also need a principal-initiated row
    expect(await call([relationRow({ requestedSide: 'SOURCE' })], pair({ scope: 'PAY', purpose: 'CARE' }))).toMatchObject({ allowed: false, reasonCodes: ['DELEGATION_NOT_PRINCIPAL_INITIATED'] });
    expect(await call([relationRow({ requestedSide: 'SOURCE' })], pair({ scope: 'SCHEDULE', purpose: 'CARE' }))).toMatchObject({ allowed: false, reasonCodes: ['DELEGATION_NOT_PRINCIPAL_INITIATED'] });
    // a live principal-initiated granting row still wins over a delegate-requested row for the same pair
    expect(await call([relationRow({ requestedSide: 'SOURCE' }), relationRow()], pair())).toMatchObject({ allowed: true });
  });

  it('PAY and SCHEDULE are decided separately for a purpose when no purpose restriction narrows the row', async () => {
    const rows = [relationRow({ restrictions: { familyScope: ['PAY', 'SCHEDULE'] } })];
    expect(await call(rows, pair({ scope: 'PAY', purpose: 'CARE' }))).toMatchObject({ allowed: true, scope: 'PAY', purpose: 'CARE', reasonCodes: ['DELEGATED_SCOPE'], validTo: VALID });
    expect(await call(rows, pair({ scope: 'SCHEDULE', purpose: 'ADMIN' }))).toMatchObject({ allowed: true, scope: 'SCHEDULE', purpose: 'ADMIN', reasonCodes: ['DELEGATED_SCOPE'] });
    expect(await call(rows, pair({ scope: 'PAY', purpose: 'FINANCE' }))).toMatchObject({ allowed: true, scope: 'PAY', purpose: 'FINANCE' });
  });

  it('CLINICAL is never inferred from PAY/SCHEDULE and is only decidable for the CARE purpose', async () => {
    const noClinical = [relationRow({ restrictions: { familyScope: ['PAY', 'SCHEDULE'] } })];
    expect(await call(noClinical, pair({ scope: 'CLINICAL', purpose: 'CARE' }))).toMatchObject({ allowed: false, reasonCodes: ['SCOPE_NOT_GRANTED'] });
    for (const purpose of ['ADMIN', 'FINANCE', 'OPERATIONS']) {
      expect(await call([relationRow()], pair({ scope: 'CLINICAL', purpose }))).toMatchObject({ allowed: false, reasonCodes: ['PURPOSE_NOT_PERMITTED'] });
    }
    // a row that grants CLINICAL only under CARE is not a grant for another purpose, even with no purposes restriction
    expect(await call([relationRow({ restrictions: { familyScope: ['CLINICAL'] } })], pair({ scope: 'CLINICAL', purpose: 'CARE' }))).toMatchObject({ allowed: true });
    // PAY-only row never grants CLINICAL even when purpose is CARE
    expect(await call([relationRow({ restrictions: { familyScope: ['PAY'] } })], pair({ scope: 'CLINICAL', purpose: 'CARE' }))).toMatchObject({ allowed: false, reasonCodes: ['SCOPE_NOT_GRANTED'] });
  });

  it('row purpose restriction denies a live row whose purposes exclude the requested purpose; empty/absent purposes does not restrict', async () => {
    expect(await call([relationRow({ restrictions: { familyScope: ['CLINICAL'], purposes: ['ADMIN'] } })], pair())).toMatchObject({ allowed: false, reasonCodes: ['PURPOSE_NOT_PERMITTED'] });
    expect(await call([relationRow({ restrictions: { familyScope: ['CLINICAL'], purposes: ['CARE'] } })], pair())).toMatchObject({ allowed: true });
    expect(await call([relationRow({ restrictions: { familyScope: ['CLINICAL'], purposes: [] } })], pair())).toMatchObject({ allowed: true });
    expect(await call([relationRow({ restrictions: { familyScope: ['CLINICAL'] } })], pair())).toMatchObject({ allowed: true });
  });

  it('expiry, not-yet-valid, revoked, suspended and not-active delegations all fail closed with a distinct reason and no validTo', async () => {
    const cases: Array<[Row, string]> = [
      [{ validTo: new Date(NOW.getTime() - 1) }, 'DELEGATION_EXPIRED'],
      [{ validTo: new Date(NOW.getTime()) }, 'DELEGATION_EXPIRED'],
      [{ validTo: null }, 'DELEGATION_EXPIRY_INVALID'],
      [{ validTo: undefined }, 'DELEGATION_EXPIRY_INVALID'],
      [{ validTo: CANARY }, 'DELEGATION_EXPIRY_INVALID'],
      [{ validFrom: new Date(NOW.getTime() + 1) }, 'DELEGATION_NOT_YET_VALID'],
      [{ status: 'SUSPENDED' }, 'DELEGATION_SUSPENDED'],
      [{ status: 'REVOKED' }, 'DELEGATION_REVOKED'],
      [{ status: 'TERMINATED' }, 'DELEGATION_REVOKED'],
      [{ status: 'PENDING_COUNTERPARTY' }, 'DELEGATION_NOT_ACTIVE'],
      [{ status: 'UNDER_VERIFICATION' }, 'DELEGATION_NOT_ACTIVE'],
      [{ status: 'SOMETHING_NEW' }, 'DELEGATION_INVALID'],
    ];
    for (const [over, code] of cases) {
      const a = await call([relationRow(over)], pair());
      expect(a.allowed).toBe(false);
      expect(a.reasonCodes).toEqual([code]);
      expect(a.validTo).toBeUndefined();
      expect(Object.keys(a).sort()).toEqual(['allowed', 'principalSub', 'purpose', 'reasonCodes', 'scope']);
      expect(JSON.stringify(a)).not.toContain(CANARY);
      expect(JSON.stringify(a)).not.toContain(SUB);
    }
    // boundaries that still grant: validFrom === now, validTo === now + 1ms
    expect(await call([relationRow({ validFrom: NOW })], pair())).toMatchObject({ allowed: true });
    expect(await call([relationRow({ validTo: new Date(NOW.getTime() + 1) })], pair())).toMatchObject({ allowed: true, validTo: new Date(NOW.getTime() + 1).toISOString() });
  });

  it('no row, wrong party or self-delegation answers NOT_DELEGATED; self-delegation never even reads', async () => {
    expect(await call([], pair())).toMatchObject({ allowed: false, reasonCodes: ['NOT_DELEGATED'] });
    const wrong = [relationRow({ targetId: OTHER }), relationRow({ sourceId: OTHER }), relationRow({ targetKind: 'ORGANIZATION' }), relationRow({ type: 'OWNED' })];
    expect(await call(wrong, pair())).toMatchObject({ allowed: false, reasonCodes: ['NOT_DELEGATED'] });
    const d = makeDb([relationRow({ sourceId: SUB, targetId: SUB })]);
    const { delegationDecision } = await loadDecision();
    expect(await delegationDecision(d.db, pair({ principalSub: SUB }), NOW)).toMatchObject({ allowed: false, reasonCodes: ['NOT_DELEGATED'] });
    expect(d.findMany).not.toHaveBeenCalled();
  });

  it('malformed restrictions or familyScope fail closed; an unknown familyScope value invalidates the row (H4 tightening); an unknown purpose never grants', async () => {
    for (const restrictions of [['PAY'], 'PAY', 7, { familyScope: 'CLINICAL' }, { familyScope: ['CLINICAL'], purposes: 'CARE' }, { familyScope: [7, 'CLINICAL'] }]) {
      const a = await call([relationRow({ restrictions })], pair());
      expect(a.allowed).toBe(false);
      // a list with a non-string entry is not a valid grant list; purposes string is malformed; other shapes are invalid
      expect(['DELEGATION_INVALID', 'SCOPE_NOT_GRANTED']).toContain(a.reasonCodes[0]);
    }
    // H4 specialist review: an unknown familyScope value is no longer silently ignored — the row fails closed instead of being narrowed to its known entries.
    expect(await call([relationRow({ restrictions: { familyScope: ['CLINICAL', 'PAY', 'UNKNOWN'] } })], pair())).toMatchObject({ allowed: false, reasonCodes: ['DELEGATION_INVALID'] });
    expect(await call([relationRow({ restrictions: { familyScope: ['CLINICAL'], purposes: ['CARE', 'UNKNOWN'] } })], pair())).toMatchObject({ allowed: true });
    expect(await call([relationRow({ restrictions: null })], pair())).toMatchObject({ allowed: false, reasonCodes: ['SCOPE_NOT_GRANTED'] });
    expect(await call([relationRow({ restrictions: undefined })], pair())).toMatchObject({ allowed: false, reasonCodes: ['SCOPE_NOT_GRANTED'] });
    expect(await call([relationRow({ restrictions: {} })], pair())).toMatchObject({ allowed: false, reasonCodes: ['SCOPE_NOT_GRANTED'] });
  });

  it('multiple rows: any live granting row allows; the reported validTo is the latest grant of the requested scope; a dead row never grants', async () => {
    const deadGrant = relationRow({ status: 'REVOKED', validTo: new Date('2028-01-01T00:00:00.000Z') });
    const live = relationRow({ validTo: new Date('2027-03-01T00:00:00.000Z') });
    expect(await call([deadGrant, live], pair())).toMatchObject({ allowed: true, validTo: '2027-03-01T00:00:00.000Z' });
    const later = relationRow({ validTo: new Date('2027-06-01T00:00:00.000Z') });
    expect(await call([live, later], pair())).toMatchObject({ allowed: true, validTo: '2027-06-01T00:00:00.000Z' });
    // live row without the scope does not become a grant because a revoked row once had it
    expect(await call([relationRow({ restrictions: { familyScope: ['PAY'] } }), deadGrant], pair())).toMatchObject({ allowed: false, reasonCodes: ['SCOPE_NOT_GRANTED'] });
    // live row carries the scope but the purpose is not permitted for it; another live row lacks the scope -> purpose reason wins deterministically
    expect(await call([relationRow({ restrictions: { familyScope: ['CLINICAL'], purposes: ['ADMIN'] } }), relationRow({ restrictions: { familyScope: ['PAY'] } })], pair())).toMatchObject({ allowed: false, reasonCodes: ['PURPOSE_NOT_PERMITTED'] });
  });

  it('owner-side re-checks ignore a delegate that returns rows outside the requested pair', async () => {
    const hostile = { findMany: jest.fn(async () => [relationRow({ sourceId: OTHER }), relationRow({ targetId: OTHER }), relationRow({ type: 'MEMBER_OF' })]) } as never;
    const { delegationDecision } = await loadDecision();
    expect(await delegationDecision(hostile, pair(), NOW)).toMatchObject({ allowed: false, reasonCodes: ['NOT_DELEGATED'] });
  });

  it('closed input: invalid shapes, extra/missing keys, bad scope/purpose/ids and hostile getters/Proxies refuse 400 INVALID_INPUT before any read', async () => {
    const good = pair();
    const bad: unknown[] = [
      null, [], 'x', {}, { sub: SUB, principalSub: PRINCIPAL, scope: 'CLINICAL' }, { ...good, extra: 1 }, { ...good, scope: 'HEALTH' }, { ...good, purpose: 'PERSONAL' },
      { ...good, sub: '' }, { ...good, sub: 7 }, { ...good, sub: CANARY + ' '.repeat(140) }, { ...good, sub: 'bad id' }, { ...good, principalSub: 'bad id' },
      { ...good, scope: 1 }, { ...good, purpose: null }, { ...good, sub: CANARY + 'x'.repeat(200) },
    ];
    const throwing = new Proxy({}, { get() { throw new Error(CANARY); }, ownKeys() { throw new Error(CANARY); } });
    bad.push(throwing);
    // IR Q-767: the getter must really fire (Object.keys succeeds, reading the declared field throws)
    bad.push(throwingKeys(['sub', 'principalSub', 'scope', 'purpose']));
    bad.push({ get sub() { throw new Error(CANARY); }, principalSub: PRINCIPAL, scope: 'CLINICAL', purpose: 'CARE' } as unknown);
    for (const b of bad) {
      const d = makeDb([relationRow()]);
      const { delegationDecision } = await loadDecision();
      const r = await refusal(() => delegationDecision(d.db, b as never, NOW));
      expect(r.status).toBe(400);
      expect(r.code).toBe('INVALID_INPUT');
      expect(r.msg).not.toContain(CANARY);
      expect(d.findMany).not.toHaveBeenCalled();
    }
  });

  it('source or hostile-row failures become the fixed 503 RELATIONSHIP_OWNER_READ_UNAVAILABLE with no cause or value', async () => {
    const { delegationDecision } = await loadDecision();
    const failing = { findMany: jest.fn(async () => { throw new Error(`db down ${CANARY}`); }) } as never;
    const r1 = await refusal(() => delegationDecision(failing, pair(), NOW));
    expect(r1.status).toBe(503);
    expect(r1.code).toBe('RELATIONSHIP_OWNER_READ_UNAVAILABLE');
    expect(r1.msg).not.toContain(CANARY);
    const hostileRow = { get type() { throw new Error(CANARY); } } as unknown as Row;
    const r2 = await refusal(() => delegationDecision({ findMany: jest.fn(async () => [hostileRow]) } as never, pair(), NOW));
    expect(r2.status).toBe(503);
    expect(r2.code).toBe('RELATIONSHIP_OWNER_READ_UNAVAILABLE');
    expect(r2.msg).not.toContain(CANARY);
    // a revoked Proxy thrown by the source is not a raw error either
    const rev = Proxy.revocable({}, {}); rev.revoke();
    const r3 = await refusal(() => delegationDecision({ findMany: jest.fn(async () => [rev.proxy]) } as never, pair(), NOW));
    expect(r3.status).toBe(503);
  });
});

describe('Q-718 F4 relationshipReviewerProjection: scoped reviewer/legal fields, permissions checked at the owner', () => {
  const fullRow = (over: Row = {}): Row => ({
    id: REL_ID, type: 'DELEGATED_ACCESS', sourceKind: 'ACCOUNT', sourceId: SUB, targetKind: 'ACCOUNT', targetId: PRINCIPAL,
    branchId: null, allBranches: false, permissions: ['VIEW_ORG', 'SCHEDULE'], restrictions: { familyScope: ['CLINICAL'], purposes: ['CARE'] },
    status: 'ACTIVE', validFrom: new Date('2026-12-01T00:00:00.000Z'), validTo: new Date(VALID), evidenceRef: 'evref-1',
    agreementRef: 'agref-1', reason: 'reviewed reason', requestedBy: 'sub-requester', requestedSide: 'SOURCE', decidedBy: 'sub-decider',
    decidedAt: new Date('2026-12-02T00:00:00.000Z'), suspendedBy: null, version: 3,
    market: CANARY, createdAt: new Date('2026-12-01T00:00:00.000Z'), updatedAt: new Date('2026-12-02T00:00:00.000Z'), unknownSecret: CANARY,
    ...over,
  });
  const PROJECTION_KEYS = ['agreementRef', 'allBranches', 'branchId', 'decidedAt', 'decidedBy', 'evidenceRef', 'id', 'permissions', 'reason', 'requestedBy', 'requestedSide', 'restrictions', 'sourceId', 'sourceKind', 'status', 'suspendedBy', 'targetId', 'targetKind', 'type', 'validFrom', 'validTo', 'version'];
  const REVIEWER_LOOKUP = { passportSub: SUB };

  function makeReviewerDb(opts: { staff?: Row | null; delegation?: Row | null; relationship?: Row | null; delegationRows?: Row[]; staffThrows?: boolean; relThrows?: boolean } = {}) {
    const staff = opts.staff === undefined ? { roles: ['identity_org_steward'], status: 'ACTIVE', offboardedAt: null } : opts.staff;
    const delegation = opts.delegation ?? null;
    const relationship = opts.relationship === undefined ? fullRow() : opts.relationship;
    const order: string[] = [];
    const identityRelationship = {
      findMany: jest.fn(async (args: { where: Row; select: Row; take?: number }) => {
        order.push('relationshipMany');
        const rows = opts.delegationRows ?? [];
        return rows
          .filter((r) => ['type', 'sourceKind', 'sourceId', 'targetKind', 'targetId'].every((k) => args.where[k] === undefined || args.where[k] === r[k]))
          .map((r) => Object.fromEntries(Object.keys(args.select).filter((k) => args.select[k]).map((k) => [k, r[k]])));
      }),
      findUnique: jest.fn(async (args: { where: Row; select: Row }) => {
        order.push('relationship');
        if (opts.relThrows) throw new Error(`rel down ${CANARY}`);
        if (!relationship || relationship.id !== args.where.id) return null;
        return Object.fromEntries(Object.keys(args.select).filter((k) => args.select[k]).map((k) => [k, relationship[k]]));
      }),
    };
    const internalStaffMember = {
      findFirst: jest.fn(async (args: { where: Row; select: Row }) => {
        order.push('staff');
        if (opts.staffThrows) throw new Error(`staff down ${CANARY}`);
        return staff;
      }),
    };
    const controlCenterRoleDelegation = {
      findFirst: jest.fn(async (args: { where: Row; select: Row }) => { order.push('delegation'); return delegation; }),
    };
    return { db: { identityRelationship, internalStaffMember, controlCenterRoleDelegation } as never, order, identityRelationship, internalStaffMember, controlCenterRoleDelegation };
  }
  const call = async (db: unknown, input: unknown = { sub: SUB, relationshipId: REL_ID }) => {
    const { relationshipReviewerProjection } = await loadDecision();
    return relationshipReviewerProjection(db as never, input, NOW) as Promise<Record<string, any>>;
  };

  it('active identity steward staff gets the scoped 22-field projection with ISO dates; never market/createdAt/updatedAt/unknown columns', async () => {
    const h = makeReviewerDb();
    const a = await call(h.db);
    expect(a.found).toBe(true);
    expect(a.reasonCodes).toEqual(['REVIEWER_PROJECTION']);
    expect(Object.keys(a).sort()).toEqual(['found', 'projection', 'reasonCodes']);
    const p = a.projection;
    expect(Object.keys(p).sort()).toEqual([...PROJECTION_KEYS].sort());
    expect(p).toEqual({
      id: REL_ID, type: 'DELEGATED_ACCESS', sourceKind: 'ACCOUNT', sourceId: SUB, targetKind: 'ACCOUNT', targetId: PRINCIPAL,
      branchId: null, allBranches: false, permissions: ['VIEW_ORG', 'SCHEDULE'], restrictions: { familyScope: ['CLINICAL'], purposes: ['CARE'] },
      status: 'ACTIVE', validFrom: '2026-12-01T00:00:00.000Z', validTo: VALID, evidenceRef: 'evref-1', agreementRef: 'agref-1', reason: 'reviewed reason',
      requestedBy: 'sub-requester', requestedSide: 'SOURCE', decidedBy: 'sub-decider', decidedAt: '2026-12-02T00:00:00.000Z', suspendedBy: null, version: 3,
    });
    const s = JSON.stringify(a);
    for (const forbidden of ['market', 'createdAt', 'updatedAt', 'unknownSecret', CANARY]) expect(s).not.toContain(forbidden);
    expect(h.identityRelationship.findUnique).toHaveBeenCalledTimes(1);
    expect(Object.keys(h.identityRelationship.findUnique.mock.calls[0][0].select).sort()).toEqual([...PROJECTION_KEYS].sort());
    expect(h.order[0]).toBe('staff');
    expect(h.order.indexOf('relationship')).toBeGreaterThan(h.order.indexOf('staff'));
    expect(h.internalStaffMember.findFirst.mock.calls[0][0].where).toEqual(REVIEWER_LOOKUP);
    expect(h.internalStaffMember.findFirst.mock.calls[0][0].select).toEqual({ roles: true, status: true, offboardedAt: true });
    expect(h.controlCenterRoleDelegation.findFirst).not.toHaveBeenCalled();
  });

  it('a non-reviewer staff member or an offboarded/inactive one answers NOT_AVAILABLE and never reads the relationship (no existence oracle)', async () => {
    for (const staff of [{ roles: ['support'], status: 'ACTIVE', offboardedAt: null }, { roles: [], status: 'ACTIVE', offboardedAt: null }, { roles: null, status: 'ACTIVE', offboardedAt: null }, { roles: ['kiorly_legal'], status: 'ACTIVE', offboardedAt: null }]) {
      const h = makeReviewerDb({ staff });
      expect(await call(h.db)).toEqual({ found: false, reasonCodes: ['RELATIONSHIP_NOT_AVAILABLE'] });
      expect(h.identityRelationship.findUnique).not.toHaveBeenCalled();
      expect(h.controlCenterRoleDelegation.findFirst).toHaveBeenCalledTimes(1);
    }
  });

  it('a live active global identity role delegation authorises the reviewer; role-delegation lookup requires ACTIVE, unrevoked, inside its window and global', async () => {
    const liveDelegation = { id: 'kx_ccrd_1', productScope: 'global', countries: [], verticals: [], organizations: [], tenants: [] };
    const h = makeReviewerDb({ staff: null, delegation: liveDelegation });
    const a = await call(h.db);
    expect(a.found).toBe(true);
    const where = h.controlCenterRoleDelegation.findFirst.mock.calls[0][0].where;
    expect(where).toEqual({
      delegateSub: SUB, role: { in: ['identity_provider_steward', 'identity_org_steward', 'identity_workforce_steward'] },
      status: 'ACTIVE', revokedAt: null, effectiveFrom: { lte: NOW }, effectiveUntil: { gt: NOW }, productScope: 'global',
    });
    expect(h.controlCenterRoleDelegation.findFirst.mock.calls[0][0].select).toEqual({ id: true, productScope: true, countries: true, verticals: true, organizations: true, tenants: true });
    // expired/revoked delegation = no row returned by the owner query -> unavailable, no relationship read
    const h2 = makeReviewerDb({ staff: null, delegation: null });
    expect(await call(h2.db)).toEqual({ found: false, reasonCodes: ['RELATIONSHIP_NOT_AVAILABLE'] });
    expect(h2.identityRelationship.findUnique).not.toHaveBeenCalled();
  });

  it('IR Q-767: an offboarded or inactive staff record is refused outright and never revived by a live role delegation', async () => {
    const liveDelegation = { id: 'kx_ccrd_1', productScope: 'global', countries: [], verticals: [], organizations: [], tenants: [] };
    for (const staff of [
      { roles: ['identity_org_steward'], status: 'OFFBOARDED', offboardedAt: new Date('2026-12-20T00:00:00.000Z') },
      { roles: ['identity_org_steward'], status: 'INACTIVE', offboardedAt: null },
      { roles: ['identity_org_steward'], status: 'ACTIVE', offboardedAt: new Date('2026-12-20T00:00:00.000Z') },
      { roles: ['identity_org_steward'], status: 'ACTIVE' },
    ]) {
      const h = makeReviewerDb({ staff, delegation: liveDelegation });
      expect(await call(h.db)).toEqual({ found: false, reasonCodes: ['RELATIONSHIP_NOT_AVAILABLE'] });
      expect(h.identityRelationship.findUnique).not.toHaveBeenCalled();
      expect(h.controlCenterRoleDelegation.findFirst).not.toHaveBeenCalled();
    }
  });

  it('IR Q-767: a scoped or country-limited role delegation does not authorise the global relationship registry; an active non-reviewer staff member may still hold a live global steward delegation', async () => {
    const scoped = [
      { id: 'kx_ccrd_1', productScope: 'global', countries: ['EG'], verticals: [], organizations: [], tenants: [] },
      { id: 'kx_ccrd_1', productScope: 'global', countries: [], verticals: ['DENTAL'], organizations: [], tenants: [] },
      { id: 'kx_ccrd_1', productScope: 'global', countries: [], verticals: [], organizations: ['org-1'], tenants: [] },
      { id: 'kx_ccrd_1', productScope: 'global', countries: [], verticals: [], organizations: [], tenants: ['tenant-1'] },
      { id: 'kx_ccrd_1', productScope: 'marketplace', countries: [], verticals: [], organizations: [], tenants: [] },
    ];
    for (const delegation of scoped) {
      const h = makeReviewerDb({ staff: null, delegation });
      expect(await call(h.db)).toEqual({ found: false, reasonCodes: ['RELATIONSHIP_NOT_AVAILABLE'] });
      expect(h.identityRelationship.findUnique).not.toHaveBeenCalled();
    }
    const activeSupport = makeReviewerDb({ staff: { roles: ['support'], status: 'ACTIVE', offboardedAt: null }, delegation: { id: 'kx_ccrd_1', productScope: 'global', countries: [], verticals: [], organizations: [], tenants: [] } });
    expect((await call(activeSupport.db)).found).toBe(true);
  });

  it('reviewer with an unknown relationship answers the same not-available shape; missing relationship never leaks a difference', async () => {
    const h = makeReviewerDb({ relationship: null });
    expect(await call(h.db, { sub: SUB, relationshipId: 'rel-missing' })).toEqual({ found: false, reasonCodes: ['RELATIONSHIP_NOT_AVAILABLE'] });
  });

  it('H4/P2 specialist review: projected restrictions carry the two known keys only; unknown keys and unknown/non-string values are dropped; purposes are allow-listed (Q-810)', async () => {
    const row = fullRow({ restrictions: { familyScope: ['CLINICAL', 'UNKNOWN', 7, 'PAY', 'CLINICAL'], purposes: ['CARE', 'UNKNOWN', 5, 'CARE'], injected: 'canary-extra', nested: { deep: CANARY } } });
    const h = makeReviewerDb({ relationship: row });
    const p = (await call(h.db)).projection;
    expect(p.restrictions).toEqual({ familyScope: ['CLINICAL', 'PAY'], purposes: ['CARE'] });
    const s = JSON.stringify(p);
    expect(s).not.toContain('injected');
    expect(s).not.toContain('canary-extra');
    expect(s).not.toContain('nested');
    expect(s).not.toContain(CANARY);
    // a non-object restrictions value, or an object with no known key, projects as null without inventing values
    for (const restrictions of [['CLINICAL'], 'CLINICAL', 7, { unknown: ['CLINICAL'] }, { familyScope: ['UNKNOWN'] }, { purposes: 'CARE' }]) {
      const h2 = makeReviewerDb({ relationship: fullRow({ restrictions }) });
      expect((await call(h2.db)).projection.restrictions).toBeNull();
    }
  });

  it('Q-810: purposes in the F4 projection are a closed allow-list (ADMIN|CARE|FINANCE|OPERATIONS), max 16 chars each, max 4 values; free text and oversized values never cross', async () => {
    // free text, wrong case, non-strings, unknown words and >16-char values are dropped; valid values are de-duplicated and kept in row order
    const messy = ['CARE', 'the patient is my estranged husband and lives at 12 Main St', 'X'.repeat(17), 'care', 'CARE', 5, null, { v: 'CARE' }, 'ADMIN', 'FINANCE', 'OPERATIONS', 'EXTRA'];
    const h = makeReviewerDb({ relationship: fullRow({ restrictions: { purposes: messy } }) });
    const p = (await call(h.db)).projection;
    expect(p.restrictions).toEqual({ purposes: ['CARE', 'ADMIN', 'FINANCE', 'OPERATIONS'] });
    const s = JSON.stringify(p);
    for (const leak of ['estranged', 'Main St', 'X'.repeat(17), 'EXTRA', 'care']) expect(s).not.toContain(leak);

    // max count 4: a huge array (or more than four valid entries) never yields more than four values
    const many = Array.from({ length: 1000 }, (_, i) => ['CARE', 'ADMIN', 'FINANCE', 'OPERATIONS'][i % 4]);
    const hCap = makeReviewerDb({ relationship: fullRow({ restrictions: { purposes: many } }) });
    expect((await call(hCap.db)).projection.restrictions).toEqual({ purposes: ['CARE', 'ADMIN', 'FINANCE', 'OPERATIONS'] });
    const hFive = makeReviewerDb({ relationship: fullRow({ restrictions: { purposes: ['CARE', 'ADMIN', 'FINANCE', 'OPERATIONS', 'CARE', 'ADMIN'] } }) });
    expect((await call(hFive.db)).projection.restrictions).toEqual({ purposes: ['CARE', 'ADMIN', 'FINANCE', 'OPERATIONS'] });

    // a value padded to 16 chars or a 16-char unknown is still not a member of the closed set; an all-invalid list projects as null
    for (const purposes of [['OPERATIONS'.padEnd(16, ' ')], ['A'.repeat(16)], ['UNKNOWN'], [5, null, { x: 1 }], []]) {
      const hBad = makeReviewerDb({ relationship: fullRow({ restrictions: { purposes } }) });
      expect((await call(hBad.db)).projection.restrictions).toBeNull();
    }
    for (const purposes of ['CARE', 7, { CARE: true }, null]) {
      const hShape = makeReviewerDb({ relationship: fullRow({ restrictions: { purposes } }) });
      expect((await call(hShape.db)).projection.restrictions).toBeNull();
    }
    // familyScope survives untouched alongside a filtered purposes list
    const hBoth = makeReviewerDb({ relationship: fullRow({ restrictions: { familyScope: ['PAY', 'UNKNOWN'], purposes: ['CARE', 'free text'] } }) });
    expect((await call(hBoth.db)).projection.restrictions).toEqual({ familyScope: ['PAY'], purposes: ['CARE'] });
  });

  it('null restrictions/validTo and absent legal fields project as nulls without inventing values', async () => {
    const row = fullRow({ restrictions: null, validTo: null, agreementRef: null, reason: null, requestedBy: null, requestedSide: null, decidedBy: null, decidedAt: null, suspendedBy: null, version: 1 });
    const h = makeReviewerDb({ relationship: row });
    const p = (await call(h.db)).projection;
    expect(p.restrictions).toBeNull();
    expect(p.validTo).toBeNull();
    expect(p.agreementRef).toBeNull();
    expect(p.decidedAt).toBeNull();
    expect(p.version).toBe(1);
  });

  it('malformed or hostile rows fail closed: wrong id, unusable required fields and throwing getters never answer a projection', async () => {
    for (const row of [{ id: 'other' }, { id: REL_ID }, { id: REL_ID, type: 'OWNS' }, null]) {
      const h = makeReviewerDb({ relationship: row as Row });
      const a = await call(h.db);
      expect(a).toEqual({ found: false, reasonCodes: ['RELATIONSHIP_NOT_AVAILABLE'] });
    }
    const hostile = { get id() { return REL_ID; }, get type() { throw new Error(CANARY); } } as unknown as Row;
    const h = makeReviewerDb({ relationship: hostile });
    const r = await refusal(() => call(h.db));
    expect(r.status).toBe(503);
    expect(r.code).toBe('RELATIONSHIP_OWNER_READ_UNAVAILABLE');
    expect(r.msg).not.toContain(CANARY);
  });

  it('staff lookup failure is a typed 503 and never falls through to the relationship read or an allow answer', async () => {
    const h = makeReviewerDb({ staffThrows: true });
    const r = await refusal(() => call(h.db));
    expect(r.status).toBe(503);
    expect(r.code).toBe('RELATIONSHIP_OWNER_READ_UNAVAILABLE');
    expect(r.msg).not.toContain(CANARY);
    expect(h.identityRelationship.findUnique).not.toHaveBeenCalled();
  });

  it('closed input: invalid shapes, extra/missing keys and hostile getters refuse 400 INVALID_INPUT before any lookup', async () => {
    const bad: unknown[] = [null, [], 'x', {}, { sub: SUB }, { relationshipId: REL_ID }, { sub: SUB, relationshipId: REL_ID, extra: 1 }, { sub: '', relationshipId: REL_ID }, { sub: 1, relationshipId: REL_ID }, { sub: SUB, relationshipId: 'bad id' }, { sub: SUB, relationshipId: CANARY + ' '.repeat(140) }];
    bad.push(new Proxy({}, { get() { throw new Error(CANARY); }, ownKeys() { throw new Error(CANARY); } }));
    bad.push(throwingKeys(['sub', 'relationshipId']));
    bad.push({ get sub() { throw new Error(CANARY); }, relationshipId: REL_ID } as unknown);
    for (const b of bad) {
      const h = makeReviewerDb();
      const r = await refusal(() => call(h.db, b));
      expect(r.status).toBe(400);
      expect(r.code).toBe('INVALID_INPUT');
      expect(r.msg).not.toContain(CANARY);
      expect(h.internalStaffMember.findFirst).not.toHaveBeenCalled();
      expect(h.identityRelationship.findUnique).not.toHaveBeenCalled();
    }
  });

  it('purpose vocabulary is the relationship PURPOSES set; reviewer role sets are pinned to the owner identity roles and exclude break-glass roles from delegation', async () => {
    const { DELEGATION_PURPOSES, DELEGATION_PERMISSIONS } = await loadDecision();
    const { PURPOSES, RELATIONSHIP_TYPES } = await loadRules();
    expect([...DELEGATION_PURPOSES].sort()).toEqual([...PURPOSES].sort());
    expect([...DELEGATION_PERMISSIONS].sort()).toEqual([...RELATIONSHIP_TYPES.DELEGATED_ACCESS.permissions].sort());
    const { RELATIONSHIP_REVIEWER_ROLES, RELATIONSHIP_REVIEWER_DELEGABLE_ROLES } = await loadDecision();
    expect([...RELATIONSHIP_REVIEWER_ROLES].sort()).toEqual([...IDENTITY_ROLES].sort());
    expect([...RELATIONSHIP_REVIEWER_DELEGABLE_ROLES].sort()).toEqual([...IDENTITY_ROLES].filter((r) => r !== 'super_admin').sort());
  });

  it('wiring serves both ops through the registry with a PrismaService-shaped binding', async () => {
    const { RelationshipOwnerPortWiring } = await loadWiring();
    const h = makeReviewerDb({ relationship: fullRow({ restrictions: { familyScope: ['CLINICAL'], purposes: ['CARE'] } }), staff: { roles: ['super_admin'], status: 'ACTIVE', offboardedAt: null }, delegationRows: [relationRow({ restrictions: { familyScope: ['CLINICAL'], purposes: ['CARE'] } })] });
    const prisma = { ...(h.db as Row), auditLog: { create: jest.fn() } };
    const registry = new PortRegistry();
    new RelationshipOwnerPortWiring(registry, prisma as never).onModuleInit();
    const dec = await (registry.get('patient-identity' as never, 'delegationDecision') as any)(pair(), { port: 'patient-identity', op: 'delegationDecision', remote: false });
    expect(dec).toMatchObject({ allowed: true, scope: 'CLINICAL', purpose: 'CARE' });
    const proj = await (registry.get('patient-identity' as never, 'relationshipReviewerProjection') as any)({ sub: SUB, relationshipId: REL_ID }, { port: 'patient-identity', op: 'relationshipReviewerProjection', remote: false });
    expect(proj.found).toBe(true);
    expect(proj.projection.id).toBe(REL_ID);
  });

  it('IR Q-767: a non-serving composition registers none of the four ops, and a flipped serve flag is re-checked by the handler', async () => {
    const { RelationshipOwnerPortWiring } = await loadWiring();
    const h = makeReviewerDb();
    const prisma = { ...(h.db as Row), auditLog: { create: jest.fn() } };
    const prev = process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE;
    try {
      delete process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE;
      const r0 = new PortRegistry();
      new RelationshipOwnerPortWiring(r0, prisma as never).onModuleInit();
      for (const op of ['delegationDecision', 'relationshipReviewerProjection', 'offboardingRevokeAccess', 'offboardingReconciliation']) expect(r0.has('patient-identity' as never, op)).toBe(false);
      process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE = 'true';
      const r1 = new PortRegistry();
      new RelationshipOwnerPortWiring(r1, prisma as never).onModuleInit();
      for (const op of ['delegationDecision', 'relationshipReviewerProjection', 'offboardingRevokeAccess', 'offboardingReconciliation']) expect(r1.has('patient-identity' as never, op)).toBe(true);
      delete process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE;
      await expect((r1.get('patient-identity' as never, 'delegationDecision') as any)(pair(), { port: 'patient-identity', op: 'delegationDecision', remote: false })).rejects.toMatchObject({ status: 404, code: 'PORT_NOT_SERVED' });
      await expect((r1.get('patient-identity' as never, 'relationshipReviewerProjection') as any)({ sub: SUB, relationshipId: REL_ID }, { port: 'patient-identity', op: 'relationshipReviewerProjection', remote: false })).rejects.toMatchObject({ status: 404, code: 'PORT_NOT_SERVED' });
    } finally {
      if (prev === undefined) delete process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE; else process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE = prev;
    }
  });

  describe('Q-811 audit rows at the port boundary', () => {
    const setup = async (opts: Parameters<typeof makeReviewerDb>[0] = {}, auditThrows = false) => {
      const { RelationshipOwnerPortWiring } = await loadWiring();
      const h = makeReviewerDb(opts);
      const audits: Array<Record<string, any>> = [];
      const create = jest.fn(async (args: { data: Record<string, any> }) => { if (auditThrows) throw new Error(`audit down ${CANARY}`); audits.push(args.data); return {}; });
      const prisma = { ...(h.db as Row), auditLog: { create } };
      const registry = new PortRegistry();
      new RelationshipOwnerPortWiring(registry, prisma as never).onModuleInit();
      return { h, audits, create, get: (op: string) => registry.get('patient-identity' as never, op) as any };
    };
    const ctx = (op: string, caller: string) => ({ port: 'patient-identity', op, remote: true, caller });
    const D = async () => (await loadDecision()).relationshipAuditDigest;
    const expectNoRaw = (row: Record<string, any>, ids: string[]) => {
      const s = JSON.stringify(row);
      for (const id of ids) expect(s).not.toContain(id);
      expect(s).not.toContain(CANARY);
    };

    it('F2 allowed decision writes exactly ONE append-only row: actor svc:<caller>, digests, ALLOWED + reasonCode; no raw id or free text', async () => {
      const s = await setup({ delegationRows: [relationRow({ reason: CANARY, evidenceRef: CANARY })] });
      const ans = await s.get('delegationDecision')(pair(), ctx('delegationDecision', 'marketplace'));
      expect(ans).toMatchObject({ allowed: true, reasonCodes: ['DELEGATED_SCOPE'] });
      expect(s.audits).toHaveLength(1);
      const d = await D();
      expect(s.audits[0].actor).toBe('svc:marketplace');
      expect(s.audits[0].action).toBe('identity.delegation_decision');
      expect(s.audits[0].resource).toBe('IdentityRelationship');
      expect(s.audits[0].metadata).toEqual({ actor: 'svc:marketplace', op: 'F2', outcome: 'ALLOWED', reasonCode: 'DELEGATED_SCOPE', subjectDigest: d('subject', SUB), initiatorDigest: d('initiator', PRINCIPAL) });
      expectNoRaw(s.audits[0], [SUB, PRINCIPAL, REL_ID]);
    });

    it('F2 denied decision (self-delegation) writes one row DENIED + reasonCode without a read; no caller records svc:local', async () => {
      const s = await setup();
      const ans = await s.get('delegationDecision')(pair({ principalSub: SUB }), { port: 'patient-identity', op: 'delegationDecision', remote: false });
      expect(ans).toMatchObject({ allowed: false, reasonCodes: ['NOT_DELEGATED'] });
      expect(s.audits).toHaveLength(1);
      expect(s.audits[0].actor).toBe('svc:local');
      expect(s.audits[0].metadata).toMatchObject({ actor: 'svc:local', op: 'F2', outcome: 'DENIED', reasonCode: 'NOT_DELEGATED' });
      expect(s.h.identityRelationship.findMany).not.toHaveBeenCalled();
    });

    it('F2 invalid input is refused 400 INVALID_INPUT before any audit row is written', async () => {
      const s = await setup();
      await expect(s.get('delegationDecision')({ ...pair(), extra: 1 }, ctx('delegationDecision', 'marketplace'))).rejects.toMatchObject({ status: 400, code: 'INVALID_INPUT' });
      expect(s.create).not.toHaveBeenCalled();
    });

    it('surviving-mutant tests (IR-68 F2): a hostile caller label is sanitised to [A-Za-z0-9_.:-] and capped at 64 chars in actor + metadata; no raw label text or control chars', async () => {
      const hostile = 'a b\n"x<script>' + 'z'.repeat(5000);
      const s = await setup({ delegationRows: [relationRow()] });
      const ans = await s.get('delegationDecision')(pair(), ctx('delegationDecision', hostile));
      expect(ans).toMatchObject({ allowed: true, reasonCodes: ['DELEGATED_SCOPE'] });
      expect(s.audits).toHaveLength(1);
      const expected = 'svc:' + 'a_b__x_script_'.concat('z'.repeat(50)); // sanitised then capped at 64 label chars
      expect(s.audits[0].actor).toBe(expected);
      expect(s.audits[0].actor).toBe('svc:' + hostile.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 64));
      expect(s.audits[0].actor).toHaveLength('svc:'.length + 64);
      expect(s.audits[0].actor).not.toMatch(/[^A-Za-z0-9_.:-]/);
      expect(s.audits[0].metadata.actor).toBe(expected);
      const row = JSON.stringify(s.audits[0]);
      expect(row).not.toContain('<script>');
      expect(row).not.toContain('z'.repeat(100));
      expect(row).not.toContain('\n');
      // fallback: a blank/whitespace-only caller is svc:local, never an empty/invalid actor; non-ASCII becomes '_'
      const blank = await setup();
      await blank.get('delegationDecision')(pair(), ctx('delegationDecision', '  \t\n '));
      expect(blank.audits[0].actor).toBe('svc:local');
      const unicode = await setup();
      await unicode.get('delegationDecision')(pair(), ctx('delegationDecision', 'márkétpláce'));
      expect(unicode.audits[0].actor).toBe('svc:m_rk_tpl_ce');
    });

    it('F4 found read writes one row FOUND with the subject digest; the response is unchanged; legal free text and raw ids never enter the audit row', async () => {
      const s = await setup({ relationship: fullRow({ reason: CANARY, evidenceRef: CANARY, agreementRef: CANARY, requestedBy: CANARY, decidedBy: CANARY, suspendedBy: CANARY }) });
      const ans = await s.get('relationshipReviewerProjection')({ sub: SUB, relationshipId: REL_ID }, ctx('relationshipReviewerProjection', 'provider'));
      expect(ans.found).toBe(true);
      expect(ans.projection.reason).toBe(CANARY); // free text still crosses to the authorised reviewer (Q-810 scope)
      expect(s.audits).toHaveLength(1);
      const d = await D();
      expect(s.audits[0].actor).toBe('svc:provider');
      expect(s.audits[0].action).toBe('identity.relationship_reviewer_read');
      expect(s.audits[0].resource).toBe('IdentityRelationship');
      expect(s.audits[0].metadata).toEqual({ actor: 'svc:provider', op: 'F4', outcome: 'FOUND', initiatorDigest: d('initiator', SUB), relationshipDigest: d('relationship', REL_ID), subjectDigest: d('subject', SUB) });
      expectNoRaw(s.audits[0], [SUB, PRINCIPAL, REL_ID]);
    });

    it('F4 not-found and unauthorised each write one row and answer identically {found:false}; unauthorised never reads the relationship', async () => {
      const notFound = await setup({ relationship: null });
      const nf = await notFound.get('relationshipReviewerProjection')({ sub: SUB, relationshipId: REL_ID }, ctx('relationshipReviewerProjection', 'provider'));
      expect(nf).toEqual({ found: false, reasonCodes: ['RELATIONSHIP_NOT_AVAILABLE'] });
      expect(notFound.audits).toHaveLength(1);
      expect(notFound.audits[0].metadata).toMatchObject({ op: 'F4', outcome: 'NOT_FOUND' });
      expect(notFound.audits[0].metadata.subjectDigest).toBeUndefined();
      const unauth = await setup({ staff: null, delegation: null });
      const ua = await unauth.get('relationshipReviewerProjection')({ sub: SUB, relationshipId: REL_ID }, ctx('relationshipReviewerProjection', 'provider'));
      expect(ua).toEqual(nf);
      expect(unauth.audits).toHaveLength(1);
      expect(unauth.audits[0].metadata).toMatchObject({ op: 'F4', outcome: 'UNAUTHORISED' });
      expect(unauth.h.identityRelationship.findUnique).not.toHaveBeenCalled();
    });

    it('unavailable paths write UNAVAILABLE and keep the fixed 503 with no cause/value (F2 and F4)', async () => {
      const f2 = await setup();
      f2.h.identityRelationship.findMany.mockRejectedValueOnce(new Error(`db down ${CANARY}`));
      await expect(f2.get('delegationDecision')(pair(), ctx('delegationDecision', 'marketplace'))).rejects.toMatchObject({ status: 503, code: 'RELATIONSHIP_OWNER_READ_UNAVAILABLE' });
      expect(f2.audits).toHaveLength(1);
      expect(f2.audits[0].metadata).toMatchObject({ op: 'F2', outcome: 'UNAVAILABLE' });
      const f4 = await setup({ relThrows: true });
      await expect(f4.get('relationshipReviewerProjection')({ sub: SUB, relationshipId: REL_ID }, ctx('relationshipReviewerProjection', 'provider'))).rejects.toMatchObject({ status: 503, code: 'RELATIONSHIP_OWNER_READ_UNAVAILABLE' });
      expect(f4.audits).toHaveLength(1);
      expect(f4.audits[0].metadata).toMatchObject({ op: 'F4', outcome: 'UNAVAILABLE' });
    });

    it('an audit write failure fails closed with 503 RELATIONSHIP_OWNER_PORT_UNAVAILABLE and returns no answer (F2 and F4)', async () => {
      const f2 = await setup({ delegationRows: [relationRow()] }, true);
      await expect(f2.get('delegationDecision')(pair(), ctx('delegationDecision', 'marketplace'))).rejects.toMatchObject({ status: 503, code: 'RELATIONSHIP_OWNER_PORT_UNAVAILABLE' });
      const f4 = await setup({}, true);
      await expect(f4.get('relationshipReviewerProjection')({ sub: SUB, relationshipId: REL_ID }, ctx('relationshipReviewerProjection', 'provider'))).rejects.toMatchObject({ status: 503, code: 'RELATIONSHIP_OWNER_PORT_UNAVAILABLE' });
    });
  });
});
