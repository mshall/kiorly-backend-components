import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AuthUser } from '../common/auth';
import type { PrismaService } from '../prisma/prisma.service';
import { computeMigrationMappingsDigest, SEC04_MIGRATION_POLICY_VERSION } from './control-center-migration';
import {
  CLIENT_AUTHORITY_FIELDS,
  computeStructuredAssignmentsDigest,
  planSeatAssignmentApply,
  rejectClientAuthorityFields,
  seatAssignmentRowFromPlan,
  seatProjectionLastOwnerGate,
  serverDeploymentBinding,
  verifyPassportMaprRecord,
  type PassportMaprRecord,
} from './control-center-seat-assignment-apply';
import { ControlCenterSeatAssignmentApplyService, SEAT_PROJECTION_REVOCATION_EVENT } from './control-center-seat-assignment-apply.service';
import { PassportMaprFetchError, parsePassportMaprBody, type PassportMaprReader } from './control-center-seat-assignment-passport';

const APPROVAL_ID = 'MAPR-01JF0000000000000000000000';
const ISSUER = 'http://localhost:4400';
const BINDING = { environment: 'test', identityRealm: `passport:${ISSUER}` };
const namedSample = { passportSub: 'user_founder', fromRoles: ['super_admin', 'ops_admin'], toRoles: ['platform_owner', 'ops_admin'] };
const digest = computeMigrationMappingsDigest([namedSample]);

const record = (over: Partial<PassportMaprRecord> = {}): PassportMaprRecord => ({
  approvalId: APPROVAL_ID,
  migrationRequestId: 'MREQ-1',
  requestedBy: 'owner_requester',
  approvedBy: 'owner_approver',
  mappings: [namedSample],
  mappingsDigest: digest,
  targetEnvironment: 'test',
  identityRealm: `passport:${ISSUER}`,
  policyVersion: 'cc-mig-approval-v1',
  approvalStatus: 'approved',
  executionStatus: 'executed',
  executedAt: '2026-12-14T09:00:00.000Z',
  executedBy: 'owner_requester',
  ...over,
});

const baseBody = (over: Record<string, unknown> = {}) => ({
  approvalId: APPROVAL_ID,
  mappingsDigest: digest,
  mappings: [namedSample],
  namedPlatformOwnerSubs: ['user_founder'],
  ...over,
});

const structuredDigest = (() => {
  const r = planSeatAssignmentApply(baseBody(), { record: record(), binding: BINDING, env: {}, requireStructuredDigest: false });
  if (!r.ok) throw new Error(`fixture plan failed: ${r.code}`);
  return r.plan.structuredAssignmentsDigest;
})();
const applyBody = (over: Record<string, unknown> = {}) => baseBody({ structuredAssignmentsDigest: structuredDigest, ...over });

describe('CLOSE-001 server deployment binding', () => {
  it('derives env from server config only (Passport parity) and fails closed in production without KX_ENV', () => {
    expect(serverDeploymentBinding({ KX_ENV: 'kx-Pilot' }, `${ISSUER}/`)).toEqual({ ok: true, binding: { environment: 'pilot', identityRealm: `passport:${ISSUER}` } });
    expect(serverDeploymentBinding({ ENV_TAG: 'pro' }, ISSUER)).toMatchObject({ ok: true, binding: { environment: 'prod' } });
    expect(serverDeploymentBinding({}, ISSUER)).toMatchObject({ ok: true, binding: { environment: 'local' } });
    expect(serverDeploymentBinding({ NODE_ENV: 'production' }, ISSUER)).toMatchObject({ ok: false, code: 'DEPLOYMENT_ENV_UNCONFIGURED' });
    expect(serverDeploymentBinding({ KX_ENV: 'prod' }, '')).toMatchObject({ ok: false, code: 'IDENTITY_REALM_UNCONFIGURED' });
  });

  it('refuses every client-authority field (inline approval, deploymentEnv, owner snapshot)', () => {
    for (const field of CLIENT_AUTHORITY_FIELDS) {
      expect(rejectClientAuthorityFields({ ...baseBody(), [field]: field === 'currentPlatformOwners' ? [] : 'x' }))
        .toMatchObject({ ok: false, code: 'CLIENT_AUTHORITY_REJECTED', details: { fields: [field] } });
    }
    expect(rejectClientAuthorityFields(baseBody())).toBeNull();
  });
});

describe('CLOSE-001 verifyPassportMaprRecord', () => {
  const verify = (rec: PassportMaprRecord | null, over: Partial<Parameters<typeof verifyPassportMaprRecord>[0]> = {}) =>
    verifyPassportMaprRecord({ approvalId: APPROVAL_ID, mappingsDigest: digest, mappings: [namedSample], record: rec, binding: BINDING, ...over });

  it('accepts an approved + executed record bound to this env/realm/policy with maker-checker', () => {
    expect(verify(record())).toMatchObject({ ok: true });
  });

  it.each([
    ['missing record', null, 'APPROVAL_UNKNOWN'],
    ['different approval id', record({ approvalId: 'MAPR-01JF0000000000000000000009' }), 'APPROVAL_UNKNOWN'],
    ['revoked', record({ approvalStatus: 'revoked' }), 'APPROVAL_REVOKED'],
    ['pending', record({ approvalStatus: 'pending' }), 'APPROVAL_NOT_APPROVED'],
    ['approved but not executed in Passport', record({ executionStatus: 'not_executed' }), 'APPROVAL_NOT_EXECUTED'],
    ['self approval', record({ approvedBy: 'owner_requester' }), 'SELF_APPROVAL_FORBIDDEN'],
    ['no approver', record({ approvedBy: null }), 'APPROVER_UNAUTHORIZED'],
    ['wrong env', record({ targetEnvironment: 'prod' }), 'APPROVAL_ENV_MISMATCH'],
    ['wrong realm', record({ identityRealm: 'passport:https://evil.example' }), 'APPROVAL_REALM_MISMATCH'],
    ['stale policy', record({ policyVersion: 'cc-mig-approval-v0' }), 'APPROVAL_POLICY_STALE'],
    ['tampered record digest', record({ mappingsDigest: 'a'.repeat(64) }), 'APPROVAL_RECORD_INTEGRITY'],
    ['tampered record mappings', record({ mappings: [{ ...namedSample, toRoles: ['platform_owner'] }] }), 'APPROVAL_RECORD_INTEGRITY'],
  ])('refuses %s', (_label, rec, code) => {
    expect(verify(rec as PassportMaprRecord | null)).toMatchObject({ ok: false, code });
  });

  it('refuses when the submitted mappings/digest differ from the approved record', () => {
    const other = { passportSub: 'user_other', fromRoles: ['super_admin', 'ops_admin'], toRoles: ['platform_owner', 'ops_admin'] };
    const otherDigest = computeMigrationMappingsDigest([other]);
    expect(verify(record(), { mappingsDigest: otherDigest, mappings: [other] })).toMatchObject({ ok: false, code: 'APPROVAL_DIGEST_MISMATCH' });
  });
});

describe('CLOSE-001 planSeatAssignmentApply', () => {
  it('plans seats bound to the full structured payload (digest over every dimension, env and policy)', () => {
    const r = planSeatAssignmentApply(applyBody(), { record: record(), binding: BINDING, env: {} });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.plan.policyVersion).toBe(SEC04_MIGRATION_POLICY_VERSION);
    expect(r.plan.deployment).toEqual(BINDING);
    expect(r.plan.provenance).toMatchObject({ source: 'passport', approvedBy: 'owner_approver', requestedBy: 'owner_requester', targetEnvironment: 'test' });
    expect(r.plan.assignments.map((a) => a.binding.role).sort()).toEqual(['ops_admin', 'platform_owner']);
    expect(r.plan.assignments.every((a) => a.binding.env === 'test')).toBe(true);
    const row = seatAssignmentRowFromPlan(r.plan.assignments[0]!, { id: 'kx_csa_1', approvalId: APPROVAL_ID, mappingsDigest: digest, applyRunId: 'kx_csar_1' });
    expect(row).toMatchObject({ source: 'mapr_apply', status: 'ACTIVE', approvalId: APPROVAL_ID, env: 'test' });

    // Any change to one dimension changes the digest (scope widening cannot hide behind the same approval).
    const widened = r.plan.assignments.map((a, i) => (i === 0 ? { ...a, binding: { ...a.binding, tenants: ['tenant_x'] } } : a));
    expect(computeStructuredAssignmentsDigest(widened)).not.toBe(r.plan.structuredAssignmentsDigest);
    const otherEnv = r.plan.assignments.map((a) => ({ ...a, binding: { ...a.binding, env: 'prod' } }));
    expect(computeStructuredAssignmentsDigest(otherEnv)).not.toBe(r.plan.structuredAssignmentsDigest);
  });

  it('ignores nothing from the body: inline maprApproval is refused, not trusted', () => {
    const fabricated = { approvalId: APPROVAL_ID, status: 'approved', mappingsDigest: digest, env: 'test' };
    expect(planSeatAssignmentApply(applyBody({ maprApproval: fabricated }), { record: record(), binding: BINDING, env: {} }))
      .toMatchObject({ ok: false, code: 'CLIENT_AUTHORITY_REJECTED' });
    expect(planSeatAssignmentApply(applyBody({ deploymentEnv: 'test' }), { record: record(), binding: BINDING, env: {} }))
      .toMatchObject({ ok: false, code: 'CLIENT_AUTHORITY_REJECTED' });
  });

  it('requires and checks the structured digest, and honours a Passport-bound structured digest', () => {
    expect(planSeatAssignmentApply(baseBody(), { record: record(), binding: BINDING, env: {} })).toMatchObject({ ok: false, code: 'STRUCTURED_DIGEST_REQUIRED' });
    expect(planSeatAssignmentApply(applyBody({ structuredAssignmentsDigest: 'b'.repeat(64) }), { record: record(), binding: BINDING, env: {} }))
      .toMatchObject({ ok: false, code: 'STRUCTURED_DIGEST_MISMATCH' });
    expect(planSeatAssignmentApply(applyBody(), { record: record({ structuredAssignmentsDigest: 'c'.repeat(64) }), binding: BINDING, env: {} }))
      .toMatchObject({ ok: false, code: 'STRUCTURED_DIGEST_MISMATCH' });
    expect(planSeatAssignmentApply(applyBody(), { record: record({ structuredAssignmentsDigest: structuredDigest }), binding: BINDING, env: {} }).ok).toBe(true);
  });

  it('FINAL-GAP-04: prefers Passport structuredAssignments over flat toRoles synthesis', () => {
    const passportSeats = [
      {
        passportSub: 'user_founder',
        role: 'platform_owner',
        productScope: 'global',
        countries: ['*'],
        verticals: ['*'],
        organizations: ['*'],
        tenants: ['*'],
        resources: ['*'],
        permissions: ['role:platform_owner'],
        assignmentVersion: 3,
        status: 'ACTIVE',
      },
      {
        passportSub: 'user_founder',
        role: 'ops_admin',
        productScope: 'marketplace',
        countries: ['EG'],
        verticals: ['*'],
        organizations: ['org_eg_only'],
        tenants: ['*'],
        resources: ['*'],
        permissions: ['role:ops_admin'],
        assignmentVersion: 2,
        status: 'ACTIVE',
      },
    ];
    const dry = planSeatAssignmentApply(baseBody(), {
      record: record({ structuredAssignments: passportSeats, authority: 'PASSPORT' }),
      binding: BINDING,
      env: {},
      requireStructuredDigest: false,
    });
    expect(dry.ok).toBe(true);
    if (!dry.ok) return;
    const ops = dry.plan.assignments.find((a) => a.binding.role === 'ops_admin');
    expect(ops?.binding.organizations).toEqual(['org_eg_only']);
    expect(ops?.binding.permissions).toEqual(['role:ops_admin']);
    // Expanding subject outside approved mappings is refused:
    expect(
      planSeatAssignmentApply(baseBody(), {
        record: record({
          structuredAssignments: [...passportSeats, { passportSub: 'ghost', role: 'ops_admin', countries: ['EG'] }],
          authority: 'PASSPORT',
        }),
        binding: BINDING,
        env: {},
        requireStructuredDigest: false,
      }),
    ).toMatchObject({ ok: false, code: 'PROJECTION_EXPANDS_PASSPORT' });
  });

  it('the same approval on another deployment env produces a different structured digest (cross-env replay refused)', () => {
    const r = planSeatAssignmentApply(applyBody(), { record: record({ targetEnvironment: 'pilot' }), binding: { ...BINDING, environment: 'pilot' }, env: {} });
    expect(r).toMatchObject({ ok: false, code: 'STRUCTURED_DIGEST_MISMATCH' });
  });

  it('refuses namedPlatformOwnerSubs that the approved record does not move to platform_owner', () => {
    const other = { passportSub: 'user_x', fromRoles: ['super_admin', 'ops_admin'], toRoles: ['platform_owner', 'ops_admin'] };
    const both = [namedSample, other];
    const d = computeMigrationMappingsDigest(both);
    const r = planSeatAssignmentApply(
      { approvalId: APPROVAL_ID, mappingsDigest: d, mappings: both, namedPlatformOwnerSubs: ['user_founder', 'user_x', 'user_ghost'] },
      { record: record({ mappings: both, mappingsDigest: d }), binding: BINDING, env: {}, requireStructuredDigest: false },
    );
    expect(r).toMatchObject({ ok: false, code: 'NAMED_OWNER_NOT_APPROVED', details: { passportSub: 'user_ghost' } });
  });

  it('refuses when the elevation kill-switch is off (FEATURE_DISABLED) and when approvalId is absent', () => {
    expect(planSeatAssignmentApply(applyBody(), { record: record(), binding: BINDING, env: { CONTROL_CENTER_ELEVATION_ENABLED: 'false' } }))
      .toMatchObject({ ok: false, code: 'FEATURE_DISABLED' });
    const { approvalId: _a, ...noRef } = applyBody();
    expect(planSeatAssignmentApply(noRef, { record: record(), binding: BINDING, env: {} })).toMatchObject({ ok: false, code: 'TRUSTED_APPROVAL_REQUIRED' });
  });
});

describe('CLOSE-002 server-side last Platform Owner gate', () => {
  it('refuses a projection that would leave no break-glass seat; allows when another owner remains', () => {
    const demote = { passportSub: 'po_only', fromRoles: ['platform_owner'], toRoles: ['ops_admin'] };
    expect(seatProjectionLastOwnerGate({ activeOwnerSeats: [{ passportSub: 'po_only', role: 'platform_owner' }], mappings: [demote] }))
      .toMatchObject({ ok: false, code: 'LAST_PLATFORM_OWNER' });
    expect(seatProjectionLastOwnerGate({ activeOwnerSeats: [], mappings: [demote] })).toMatchObject({ ok: false, code: 'LAST_PLATFORM_OWNER' });
    expect(seatProjectionLastOwnerGate({ activeOwnerSeats: [{ passportSub: 'po_only', role: 'platform_owner' }, { passportSub: 'po_2', role: 'platform_owner' }], mappings: [demote] }))
      .toEqual({ ok: true });
    expect(seatProjectionLastOwnerGate({ activeOwnerSeats: [], mappings: [namedSample] })).toEqual({ ok: true });
  });
});

describe('CLOSE-001 Passport reader body parsing', () => {
  it('accepts the Passport view shape and refuses anything else as MALFORMED', () => {
    expect(parsePassportMaprBody(record())).toMatchObject({ approvalId: APPROVAL_ID, executionStatus: 'executed' });
    for (const bad of [null, 'x', { approvalId: APPROVAL_ID }, { ...record(), mappings: 'nope' }, { ...record(), executionStatus: 1 }]) {
      expect(() => parsePassportMaprBody(bad)).toThrow(PassportMaprFetchError);
    }
  });
});

// ---------------------------------------------------------------- service-level regression (fake Passport + in-memory Prisma)

type Rec = Record<string, any>;
function matches(row: Rec, where: Rec = {}): boolean {
  return Object.entries(where).every(([k, cond]) => {
    const v = row[k];
    if (cond === null) return v === null || v === undefined;
    if (typeof cond !== 'object' || cond instanceof Date) return v === cond;
    if ('in' in cond) return (cond.in as unknown[]).includes(v);
    return false;
  });
}

function fakePrisma() {
  let state = { runs: [] as Rec[], seats: [] as Rec[], outbox: [] as Rec[] };
  const audit: Rec[] = [];
  const locks: string[] = [];
  let chain: Promise<unknown> = Promise.resolve();
  const p2002 = () => Object.assign(new Error('unique'), { code: 'P2002' });
  const db: Rec = {
    controlCenterSeatAssignmentApplyRun: {
      findUnique: async ({ where }: Rec) => {
        const r = state.runs.find((x) => (where.id ? x.id === where.id : x.approvalId === where.approvalId));
        return r ? { ...r } : null;
      },
      findUniqueOrThrow: async (a: Rec) => { const r = await db.controlCenterSeatAssignmentApplyRun.findUnique(a); if (!r) throw new Error('not found'); return r; },
      create: async ({ data }: Rec) => {
        if (state.runs.some((x) => x.approvalId === data.approvalId)) throw p2002();
        const row = { createdAt: new Date(), revokedAt: null, ...data };
        state.runs.push(row);
        return { ...row };
      },
      updateMany: async ({ where, data }: Rec) => {
        const hit = state.runs.filter((r) => matches(r, where));
        hit.forEach((r) => Object.assign(r, data));
        return { count: hit.length };
      },
    },
    controlCenterSeatAssignment: {
      findMany: async ({ where, select }: Rec) =>
        state.seats.filter((s) => matches(s, where)).map((s) => (select ? Object.fromEntries(Object.keys(select).map((k) => [k, s[k]])) : { ...s })),
      updateMany: async ({ where, data }: Rec) => {
        const hit = state.seats.filter((s) => matches(s, where));
        hit.forEach((s) => Object.assign(s, data));
        return { count: hit.length };
      },
      createMany: async ({ data }: Rec) => { state.seats.push(...data.map((d: Rec) => ({ createdAt: new Date(), ...d }))); return { count: data.length }; },
    },
    outboxEvent: {
      create: async ({ data }: Rec) => {
        if (data.dedupeKey && state.outbox.some((o) => o.dedupeKey === data.dedupeKey)) throw p2002();
        const row = { id: `ob_${state.outbox.length + 1}`, status: 'PENDING', ...data };
        state.outbox.push(row);
        return row;
      },
    },
    auditLog: { create: async ({ data }: Rec) => { audit.push(data); return data; } },
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => { locks.push(String(values[0])); return 1; },
    // Serialised (advisory-lock stand-in) with rollback on throw, like a Postgres transaction.
    $transaction: (fn: (tx: Rec) => Promise<unknown>) => {
      const run = chain.then(async () => {
        const snapshot = structuredClone(state);
        try { return await fn(db); } catch (e) { state = snapshot; throw e; }
      });
      chain = run.catch(() => undefined);
      return run;
    },
  };
  return { db: db as unknown as PrismaService, audit, locks, get runs() { return state.runs; }, get seats() { return state.seats; }, get outbox() { return state.outbox; }, setSeats(s: Rec[]) { state.seats = s; } };
}

class FakePassport implements PassportMaprReader {
  calls: Array<{ approvalId: string; auth: string | null | undefined }> = [];
  constructor(public behaviour: PassportMaprRecord | PassportMaprFetchError) {}
  async fetchApproval(approvalId: string, ctx: { callerAuthorization?: string | null }) {
    this.calls.push({ approvalId, auth: ctx.callerAuthorization });
    if (this.behaviour instanceof PassportMaprFetchError) throw this.behaviour;
    return structuredClone(this.behaviour);
  }
}

class FakeOutbox {
  handlers = new Map<string, (e: Rec) => Promise<void>>();
  register(type: string, h: (e: Rec) => Promise<void>) { this.handlers.set(type, h); }
  async enqueue(tx: Rec, e: Rec) { return tx.outboxEvent.create({ data: { type: e.type, aggregateType: e.aggregateType, aggregateId: e.aggregateId, payload: e.payload, dedupeKey: e.dedupeKey } }); }
}

const owner: AuthUser = { sub: 'owner_exec', roles: ['platform_owner'] };
const AUTH = 'Bearer passport-access-token';

async function refusal(p: Promise<unknown>): Promise<{ status: number; code: string }> {
  try { await p; } catch (e) {
    const err = e as { getStatus?: () => number; getResponse?: () => Rec };
    return { status: err.getStatus?.() ?? 0, code: (err.getResponse?.()?.code as string) ?? String(e) };
  }
  throw new Error('expected a refusal');
}

describe('CLOSE-001 / CLOSE-002 seat projection service', () => {
  const prevEnv = { KX_ENV: process.env.KX_ENV, ELEV: process.env.CONTROL_CENTER_ELEVATION_ENABLED };
  beforeAll(() => { process.env.KX_ENV = 'test'; delete process.env.CONTROL_CENTER_ELEVATION_ENABLED; });
  afterAll(() => {
    if (prevEnv.KX_ENV === undefined) delete process.env.KX_ENV; else process.env.KX_ENV = prevEnv.KX_ENV;
    if (prevEnv.ELEV === undefined) delete process.env.CONTROL_CENTER_ELEVATION_ENABLED; else process.env.CONTROL_CENTER_ELEVATION_ENABLED = prevEnv.ELEV;
  });

  let db: ReturnType<typeof fakePrisma>;
  let passport: FakePassport;
  let outbox: FakeOutbox;
  let revoked: string[];
  let failRevocation: boolean;
  let svc: ControlCenterSeatAssignmentApplyService;
  beforeEach(() => {
    db = fakePrisma();
    passport = new FakePassport(record());
    outbox = new FakeOutbox();
    revoked = [];
    failRevocation = false;
    const sessions = { revokeAllForSub: async (sub: string) => { if (failRevocation) throw new Error('session store down'); revoked.push(sub); return { count: 1 }; } };
    svc = new ControlCenterSeatAssignmentApplyService(db.db, sessions as never, undefined, outbox as never, passport);
    svc.onModuleInit();
  });

  it('applies under a Passport-fetched executed MAPR, forwards the caller bearer, writes provenance and enqueues durable revocation', async () => {
    const r = await svc.apply(owner, applyBody(), { authorization: AUTH });
    expect(r).toMatchObject({ status: 'APPLIED', approvalId: APPROVAL_ID, structuredAssignmentsDigest: structuredDigest, revocationStatus: 'DONE', legacyBroadUnchanged: true });
    expect(passport.calls).toEqual([{ approvalId: APPROVAL_ID, auth: AUTH }]);
    expect(db.runs).toHaveLength(1);
    expect(db.runs[0]).toMatchObject({ deploymentEnv: 'test', identityRealm: `passport:${ISSUER}`, structuredDigest, revocationStatus: 'DONE', provenance: { approvedBy: 'owner_approver' } });
    expect(db.seats.filter((s) => s.status === 'ACTIVE').map((s) => s.role).sort()).toEqual(['ops_admin', 'platform_owner']);
    expect(db.outbox).toEqual([expect.objectContaining({ type: SEAT_PROJECTION_REVOCATION_EVENT, dedupeKey: `cc-seat-revoke:${db.runs[0]!.id}` })]);
    expect(db.locks).toEqual(['cc_seat_projection:user_founder']);
    expect(revoked).toEqual(['user_founder']);
  });

  it('fabricated inline approval is refused before Passport is called; nothing written', async () => {
    const fabricated = { approvalId: APPROVAL_ID, status: 'approved', mappingsDigest: digest, env: 'test' };
    expect(await refusal(svc.apply(owner, applyBody({ maprApproval: fabricated }), { authorization: AUTH }))).toEqual({ status: 400, code: 'CLIENT_AUTHORITY_REJECTED' });
    expect(await refusal(svc.apply(owner, applyBody({ deploymentEnv: 'prod' }), { authorization: AUTH }))).toEqual({ status: 400, code: 'CLIENT_AUTHORITY_REJECTED' });
    expect(await refusal(svc.apply(owner, applyBody({ currentPlatformOwners: [] }), { authorization: AUTH }))).toEqual({ status: 400, code: 'CLIENT_AUTHORITY_REJECTED' });
    expect(passport.calls).toHaveLength(0);
    expect(db.runs).toHaveLength(0);
    expect(db.audit.filter((a) => a.action === 'internal.control_center_seat_assignment_apply_denied')).toHaveLength(3);
  });

  it('Passport unavailable / refused / unknown all fail closed with no writes', async () => {
    passport.behaviour = new PassportMaprFetchError('UNREACHABLE', 502);
    expect(await refusal(svc.apply(owner, applyBody(), { authorization: AUTH }))).toEqual({ status: 503, code: 'PASSPORT_UNAVAILABLE' });
    passport.behaviour = new PassportMaprFetchError('NOT_CONFIGURED');
    expect(await refusal(svc.apply(owner, applyBody(), { authorization: AUTH }))).toEqual({ status: 503, code: 'PASSPORT_UNAVAILABLE' });
    passport.behaviour = new PassportMaprFetchError('MALFORMED', 200);
    expect(await refusal(svc.apply(owner, applyBody(), { authorization: AUTH }))).toEqual({ status: 503, code: 'PASSPORT_UNAVAILABLE' });
    passport.behaviour = new PassportMaprFetchError('REFUSED', 401);
    expect(await refusal(svc.apply(owner, applyBody(), { authorization: AUTH }))).toEqual({ status: 403, code: 'PASSPORT_APPROVAL_REFUSED' });
    passport.behaviour = new PassportMaprFetchError('NOT_FOUND', 404);
    expect(await refusal(svc.apply(owner, applyBody(), { authorization: AUTH }))).toEqual({ status: 400, code: 'APPROVAL_UNKNOWN' });
    expect(db.runs).toHaveLength(0);
    expect(db.seats).toHaveLength(0);
  });

  it('a reader that is not wired refuses (fail closed)', async () => {
    const bare = new ControlCenterSeatAssignmentApplyService(db.db);
    expect(await refusal(bare.apply(owner, applyBody(), { authorization: AUTH }))).toEqual({ status: 503, code: 'PASSPORT_UNAVAILABLE' });
  });

  it('wrong env / wrong realm / not executed / revoked records are refused', async () => {
    passport.behaviour = record({ targetEnvironment: 'prod' });
    expect(await refusal(svc.apply(owner, applyBody(), { authorization: AUTH }))).toEqual({ status: 403, code: 'APPROVAL_ENV_MISMATCH' });
    passport.behaviour = record({ identityRealm: 'passport:https://other-issuer' });
    expect(await refusal(svc.apply(owner, applyBody(), { authorization: AUTH }))).toEqual({ status: 403, code: 'APPROVAL_REALM_MISMATCH' });
    passport.behaviour = record({ executionStatus: 'not_executed' });
    expect(await refusal(svc.apply(owner, applyBody(), { authorization: AUTH }))).toEqual({ status: 409, code: 'APPROVAL_NOT_EXECUTED' });
    passport.behaviour = record({ approvalStatus: 'revoked' });
    expect(await refusal(svc.apply(owner, applyBody(), { authorization: AUTH }))).toEqual({ status: 409, code: 'APPROVAL_REVOKED' });
    expect(db.runs).toHaveLength(0);
  });

  it('production deployment without KX_ENV refuses before contacting Passport', async () => {
    const prev = { KX_ENV: process.env.KX_ENV, NODE_ENV: process.env.NODE_ENV };
    delete process.env.KX_ENV;
    process.env.NODE_ENV = 'production';
    try {
      expect(await refusal(svc.apply(owner, applyBody(), { authorization: AUTH }))).toEqual({ status: 503, code: 'DEPLOYMENT_ENV_UNCONFIGURED' });
      expect(passport.calls).toHaveLength(0);
    } finally {
      process.env.KX_ENV = prev.KX_ENV;
      process.env.NODE_ENV = prev.NODE_ENV;
    }
  });

  it('non platform_owner actors (product supers, ops) are refused', async () => {
    for (const roles of [['marketplace_super_admin'], ['business_super_admin'], ['ops_admin']]) {
      expect(await refusal(svc.apply({ sub: 'x', roles }, applyBody(), { authorization: AUTH }))).toEqual({ status: 403, code: 'PLATFORM_OWNER_REQUIRED' });
    }
    expect(passport.calls).toHaveLength(0);
  });

  it('dry run returns the structured digest and seats without writing', async () => {
    const r = await svc.apply(owner, baseBody({ dryRun: true }), { authorization: AUTH });
    expect(r).toMatchObject({ status: 'DRY_RUN', structuredAssignmentsDigest: structuredDigest });
    expect(db.runs).toHaveLength(0);
    expect(db.seats).toHaveLength(0);
    expect(db.outbox).toHaveLength(0);
  });

  it('idempotent retry returns ALREADY_APPLIED; replay with a different payload is APPROVAL_CONSUMED', async () => {
    await svc.apply(owner, applyBody(), { authorization: AUTH });
    const again = await svc.apply(owner, applyBody(), { authorization: AUTH });
    expect(again).toMatchObject({ status: 'ALREADY_APPLIED', applyRunId: db.runs[0]!.id });
    expect(db.runs).toHaveLength(1);
    // Same approvalId, forged run record with another requestKey ⇒ consumed (simulates a different payload reaching apply).
    db.runs[0]!.requestKey = 'f'.repeat(64);
    expect(await refusal(svc.apply(owner, applyBody(), { authorization: AUTH }))).toEqual({ status: 409, code: 'APPROVAL_CONSUMED' });
    expect(db.audit.some((a) => a.action === 'internal.control_center_seat_assignment_apply_replay_refused')).toBe(true);
  });

  it('concurrent applies of one approval consume it exactly once', async () => {
    const results = await Promise.all([1, 2, 3].map(() => svc.apply(owner, applyBody(), { authorization: AUTH })));
    expect(results.map((r) => r.status).sort()).toEqual(['ALREADY_APPLIED', 'ALREADY_APPLIED', 'APPLIED']);
    expect(db.runs).toHaveLength(1);
    expect(db.outbox).toHaveLength(1);
    expect(db.seats.filter((s) => s.status === 'ACTIVE')).toHaveLength(2);
  });

  it('server-side last Platform Owner gate rolls back the whole transaction', async () => {
    // A projection demoting the only projected owner (mapping shape validated by the pure gate test; here we prove rollback).
    db.setSeats([{ id: 'seat_po', passportSub: 'user_founder', role: 'platform_owner', status: 'ACTIVE' }]);
    const gateSpy = jest.spyOn(await import('./control-center-seat-assignment-apply'), 'seatProjectionLastOwnerGate');
    gateSpy.mockReturnValueOnce({ ok: false, code: 'LAST_PLATFORM_OWNER', message: 'would remove last owner' });
    try {
      expect(await refusal(svc.apply(owner, applyBody(), { authorization: AUTH }))).toEqual({ status: 409, code: 'LAST_PLATFORM_OWNER' });
    } finally { gateSpy.mockRestore(); }
    expect(db.runs).toHaveLength(0);
    expect(db.outbox).toHaveLength(0);
    expect(db.seats).toEqual([{ id: 'seat_po', passportSub: 'user_founder', role: 'platform_owner', status: 'ACTIVE' }]);
  });

  it('revocation failure after commit stays PENDING and the outbox handler completes it exactly once', async () => {
    failRevocation = true;
    const r = await svc.apply(owner, applyBody(), { authorization: AUTH });
    expect(r).toMatchObject({ status: 'APPLIED', revocationStatus: 'PENDING' });
    expect(db.runs[0]!.revocationStatus).toBe('PENDING');
    failRevocation = false;
    const handler = outbox.handlers.get(SEAT_PROJECTION_REVOCATION_EVENT)!;
    await handler({ payload: { applyRunId: db.runs[0]!.id } });
    await handler({ payload: { applyRunId: db.runs[0]!.id } });
    expect(db.runs[0]!.revocationStatus).toBe('DONE');
    expect(revoked).toEqual(['user_founder']);
    expect(db.audit.filter((a) => a.action === 'internal.control_center_seat_assignment_revoked')).toHaveLength(1);
  });
});

describe('CLOSE-001 production path carries no harness attestation', () => {
  it('service and pure module never read body.maprApproval / body.deploymentEnv as authority', () => {
    for (const f of ['control-center-seat-assignment-apply.service.ts', 'control-center-seat-assignment-apply.ts']) {
      const src = readFileSync(join(__dirname, f), 'utf8');
      expect(src).not.toMatch(/body\??\.maprApproval/);
      expect(src).not.toMatch(/body\??\.deploymentEnv/);
      expect(src).not.toMatch(/TrustedMaprApproval/);
    }
  });
});
