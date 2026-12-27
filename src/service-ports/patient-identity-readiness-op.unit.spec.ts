import { describe, expect, it, jest } from '@jest/globals';
import type { AssuranceEvidenceKind } from '@kiorly/patient-identity';
import { PORT_DEFS } from '../common/ports/port-definitions';
import { EmpiService } from '../empi/empi.service';
import {
  IDENTITY_DOWNGRADED_MAX_SUB,
  assessWithRead,
  identityDowngradedForSubject,
  identityDowngradedRead,
} from '../patient/identity-readiness-op';
import { MemoryPortStateStore } from './port-state-store';
import { PortClients } from './port-clients';
import { PortRegistry } from './port-registry';
import { PortUnavailableError } from './port-contract';
import { SharedPortHandlers } from './shared-port-handlers';

/**
 * AH-C2 P12-28-E W3 S1 (V22.5 CP-14, ANSWER c31f05b23): the `patient-identity` port op `identityDowngraded`, the derived-boolean surgical-care readiness read.
 * FIXTURE_TESTED: synthetic subjects and opaques ids only (p-synth-*, KUP-SYNTH-*, src-synth-*), an in-memory EMPI table set and no database, network or real person.
 * Equality: the rule is the one the Marketplace surgical-care gate already used through `EmpiService.identityDowngraded(db, subjectSub)`; the expectations below are the
 * legacy answers per evidence state (no master, never verified, suspended, IA3/IA4, weak, revoked, expired, verifier source not ACTIVE, dependant) and the port op is
 * compared with `EmpiService.identityDowngraded` on the same fixtures. The wire contract is pinned to exactly `{ downgraded: boolean }` in and `{ sub }` out.
 */
const NOW = '2026-12-28T10:00:00.000Z';
const VERIFIED = '2026-12-01T00:00:00.000Z';

type SourceStatus = 'ACTIVE' | 'DISABLED';
interface SubjectFixture { subjectSub: string; kupid: string; dependantId: string | null }
interface MasterFixture { kupid: string; status: 'ACTIVE' | 'SUSPENDED' }
interface SourceFixture { sourceRef: string; status: SourceStatus }
interface EvidenceFixture {
  evidenceId: string; kupid: string; kind: AssuranceEvidenceKind; sourceRef: string; method: string; verifierSub: string;
  holderBound: boolean; verifiedAt: string; validUntil: string | null; revokedAt?: string | null;
}

const SOURCES: SourceFixture[] = [
  { sourceRef: 'src-synth-active', status: 'ACTIVE' },
  { sourceRef: 'src-synth-off', status: 'DISABLED' },
];
const ev = (kupid: string, evidenceId: string, kind: AssuranceEvidenceKind, o: Partial<EvidenceFixture> = {}): EvidenceFixture => ({
  evidenceId, kupid, kind, sourceRef: 'src-synth-active', method: 'synthetic_method', verifierSub: 'prac-synth-1',
  holderBound: false, verifiedAt: VERIFIED, validUntil: null, revokedAt: null, ...o,
});
const evidence = (kupid: string, kind: AssuranceEvidenceKind, o: Partial<EvidenceFixture> = {}): EvidenceFixture[] => [ev(kupid, `${kupid}-E1`, kind, o)];

/** Every fixture with its expected legacy answer ("downgraded"?). The first group is clock-independent and is also driven through the real handler. */
const FIXTURES: Array<{ sub: string; expected: boolean; timeless: boolean; masters: MasterFixture[]; evidence: EvidenceFixture[]; dependantId?: string }> = [
  { sub: 'p-synth-unknown', expected: false, timeless: true, masters: [], evidence: [] },
  { sub: 'p-synth-nomaster', expected: false, timeless: true, masters: [], evidence: [] },
  { sub: 'p-synth-suspended', expected: true, timeless: true, masters: [{ kupid: 'KUP-SYNTH-SUSPENDED', status: 'SUSPENDED' }], evidence: [] },
  { sub: 'p-synth-suspended-verified', expected: true, timeless: true, masters: [{ kupid: 'KUP-SYNTH-SUSPENDED-V', status: 'SUSPENDED' }], evidence: evidence('KUP-SYNTH-SUSPENDED-V', 'document_examined') },
  { sub: 'p-synth-never', expected: false, timeless: true, masters: [{ kupid: 'KUP-SYNTH-NEVER', status: 'ACTIVE' }], evidence: [] },
  { sub: 'p-synth-ia3', expected: false, timeless: true, masters: [{ kupid: 'KUP-SYNTH-IA3', status: 'ACTIVE' }], evidence: evidence('KUP-SYNTH-IA3', 'document_examined') },
  { sub: 'p-synth-ia3-authoritative', expected: false, timeless: true, masters: [{ kupid: 'KUP-SYNTH-IA3-AUTH', status: 'ACTIVE' }], evidence: evidence('KUP-SYNTH-IA3-AUTH', 'authoritative_electronic') },
  {
    sub: 'p-synth-ia4', expected: false, timeless: true, masters: [{ kupid: 'KUP-SYNTH-IA4', status: 'ACTIVE' }],
    evidence: [ev('KUP-SYNTH-IA4', 'KUP-SYNTH-IA4-E1', 'document_examined'), ev('KUP-SYNTH-IA4', 'KUP-SYNTH-IA4-E2', 'holder_verified_in_person', { holderBound: true }), ev('KUP-SYNTH-IA4', 'KUP-SYNTH-IA4-E3', 'fraud_controls_passed')],
  },
  { sub: 'p-synth-weak', expected: true, timeless: true, masters: [{ kupid: 'KUP-SYNTH-WEAK', status: 'ACTIVE' }], evidence: evidence('KUP-SYNTH-WEAK', 'document_captured') },
  { sub: 'p-synth-revoked', expected: true, timeless: true, masters: [{ kupid: 'KUP-SYNTH-REVOKED', status: 'ACTIVE' }], evidence: evidence('KUP-SYNTH-REVOKED', 'document_examined', { revokedAt: '2026-12-20T00:00:00.000Z' }) },
  { sub: 'p-synth-expired', expected: true, timeless: true, masters: [{ kupid: 'KUP-SYNTH-EXPIRED', status: 'ACTIVE' }], evidence: evidence('KUP-SYNTH-EXPIRED', 'document_examined', { verifiedAt: '2020-01-01T00:00:00.000Z', validUntil: '2021-01-01T00:00:00.000Z' }) },
  { sub: 'p-synth-source-off', expected: true, timeless: true, masters: [{ kupid: 'KUP-SYNTH-SOURCE-OFF', status: 'ACTIVE' }], evidence: evidence('KUP-SYNTH-SOURCE-OFF', 'document_examined', { sourceRef: 'src-synth-off' }) },
  { sub: 'p-synth-dependant', expected: false, timeless: true, masters: [{ kupid: 'KUP-SYNTH-DEP', status: 'ACTIVE' }], evidence: evidence('KUP-SYNTH-DEP', 'document_examined'), dependantId: 'dep-synth-1' },
  {
    sub: 'p-synth-mixed', expected: false, timeless: true, masters: [{ kupid: 'KUP-SYNTH-MIXED', status: 'ACTIVE' }],
    evidence: [ev('KUP-SYNTH-MIXED', 'KUP-SYNTH-MIXED-E1', 'document_captured', { validUntil: '2021-01-01T00:00:00.000Z' }), ev('KUP-SYNTH-MIXED', 'KUP-SYNTH-MIXED-E2', 'document_examined')],
  },
  // Clock-bound cases (fixed owner clock NOW): a record can be valid at NOW or expired exactly at NOW; a future verification is not evidence yet.
  { sub: 'p-synth-boundary-valid', expected: false, timeless: false, masters: [{ kupid: 'KUP-SYNTH-BOUND-V', status: 'ACTIVE' }], evidence: evidence('KUP-SYNTH-BOUND-V', 'document_examined', { validUntil: '2026-12-29T00:00:00.000Z' }) },
  { sub: 'p-synth-boundary-expired', expected: true, timeless: false, masters: [{ kupid: 'KUP-SYNTH-BOUND-E', status: 'ACTIVE' }], evidence: evidence('KUP-SYNTH-BOUND-E', 'document_examined', { validUntil: NOW }) },
  { sub: 'p-synth-future', expected: true, timeless: false, masters: [{ kupid: 'KUP-SYNTH-FUTURE', status: 'ACTIVE' }], evidence: evidence('KUP-SYNTH-FUTURE', 'document_examined', { verifiedAt: '2027-06-01T00:00:00.000Z' }) },
];

const SUBJECTS: SubjectFixture[] = FIXTURES.map((f) => ({ subjectSub: f.sub, kupid: f.masters[0]?.kupid ?? `KUP-SYNTH-NOMASTER-${f.sub}`, dependantId: f.dependantId ?? null }));
const MASTERS: MasterFixture[] = FIXTURES.flatMap((f) => f.masters);
const EVIDENCE: EvidenceFixture[] = FIXTURES.flatMap((f) => f.evidence);

/**
 * In-memory stand-in for the owner PrismaService: runs the same three SELECT shapes against the fixture tables. Subject/subjectSub lookups are EXACT (no trim);
 * the evidence count includes every row (revoked/expired/disabled source too), the assurance read joins only ACTIVE verifier sources — as the SQL does.
 */
class FakeEmpiDb {
  readonly calls: Array<{ sql: string; values: unknown[] }> = [];
  failNext: Error | undefined;
  constructor(private readonly data: { subjects: SubjectFixture[]; masters: MasterFixture[]; sources: SourceFixture[]; evidence: EvidenceFixture[] } = { subjects: SUBJECTS, masters: MASTERS, sources: SOURCES, evidence: EVIDENCE }) {}
  async $queryRaw<T>(q: unknown): Promise<T> {
    const sql = q as { sql: string; values: unknown[] };
    this.calls.push({ sql: sql.sql, values: sql.values });
    if (this.failNext) { const e = this.failNext; this.failNext = undefined; throw e; }
    if (sql.sql.includes('JOIN "EmpiMaster"')) {
      const sub = sql.values[0];
      const out: Array<{ kupid: string; status: string }> = [];
      for (const s of this.data.subjects) {
        if (s.subjectSub !== sub || s.dependantId !== null) continue;
        const m = this.data.masters.find((x) => x.kupid === s.kupid);
        if (m) out.push({ kupid: m.kupid, status: m.status });
      }
      return out as T;
    }
    if (sql.sql.includes('SELECT count(*)::int AS n FROM "EmpiEvidence"')) {
      const kupid = sql.values[0];
      return [{ n: this.data.evidence.filter((e) => e.kupid === kupid).length }] as T;
    }
    if (sql.sql.includes('JOIN "EmpiVerifierSource"')) {
      const kupid = sql.values[0];
      const out = this.data.evidence
        .filter((e) => e.kupid === kupid && this.data.sources.some((s) => s.sourceRef === e.sourceRef && s.status === 'ACTIVE'))
        .map((e) => ({ ...e, revokedAt: e.revokedAt ?? null }));
      return out as T;
    }
    throw new Error(`unexpected SQL in fake: ${sql.sql}`);
  }
}

const registryWith = (db: FakeEmpiDb | undefined) => {
  const registry = new PortRegistry();
  new SharedPortHandlers(registry, {} as never, {} as never, {} as never, {} as never, undefined, db as never).onModuleInit();
  return registry;
};
const callOp = (registry: PortRegistry, input: unknown): Promise<unknown> =>
  Promise.resolve((registry.get('patient-identity', 'identityDowngraded' as never) as (i: unknown, c: unknown) => Promise<unknown>)(input, {}));

describe('declared as ONE read-only op on the SHARED patient-identity port, old ops kept', () => {
  it('identityDowngraded is mutating:false, 3000 ms, non-durable; port callee stays SHARED', () => {
    const def = PORT_DEFS['patient-identity'];
    expect(def.callee).toBe('SHARED');
    const ops = def.ops as unknown as Record<string, Record<string, unknown>>;
    expect(ops.identityDowngraded).toEqual({ mutating: false, timeoutMs: 3000 });
    expect(ops.identityDowngraded.durable).toBeUndefined();
    for (const n of ['resolveSubject', 'resolveSubjects', 'consentCheck', 'guardianCheck', 'guardianFacts', 'guardianSummary', 'dependantsLive', 'guardianDependantIds', 'profileFacts', 'surgicalIntakeMissing', 'resolveSubByAccountId', 'maskedAccountCard', 'scanProfiles', 'contactChannelState', 'ensureProfile', 'updateProfile', 'incrementNoShow', 'performDeletion', 'offboardingRevokeRelationships', 'addDependant', 'updateDependant', 'removeDependant']) expect(ops[n]).toBeDefined();
    expect(ops.profileFacts).toEqual({ mutating: false, timeoutMs: 3000 });
  });
});

describe('the rule equals EmpiService.identityDowngraded (legacy surgical-care behaviour) across the evidence matrix', () => {
  it('every fixture answers its expected legacy boolean through the port rule at the fixed owner clock', async () => {
    const db = new FakeEmpiDb();
    for (const f of FIXTURES) expect(await identityDowngradedRead(db, { sub: f.sub }, () => NOW)).toEqual({ downgraded: f.expected });
  });

  it('the in-process EmpiService.identityDowngraded answers the same for every fixture (parity, clock honoured)', async () => {
    const db = new FakeEmpiDb();
    const service = new EmpiService(db as never);
    service.clock = () => NOW;
    for (const f of FIXTURES) expect(await service.identityDowngraded(db as never, f.sub)).toBe(f.expected);
  });

  it('assessWith (delegating to assessWithRead) keeps the derived levels: IA4, IA3, IA2 and IA0', async () => {
    const db = new FakeEmpiDb();
    const service = new EmpiService(db as never);
    service.clock = () => NOW;
    expect((await service.assessWith(db as never, 'KUP-SYNTH-IA4')).level).toBe('IA4');
    expect((await service.assessWith(db as never, 'KUP-SYNTH-IA3')).level).toBe('IA3');
    expect((await service.assessWith(db as never, 'KUP-SYNTH-WEAK')).level).toBe('IA2');
    expect((await service.assessWith(db as never, 'KUP-SYNTH-REVOKED')).level).toBe('IA0');
    expect((await assessWithRead(db, 'KUP-SYNTH-IA3', () => NOW)).level).toBe('IA3');
  });

  it('read shape per state: SUSPENDED short-circuits after one read; no master one; never verified two; evidence three; a dependant is not a master subject', async () => {
    const db = new FakeEmpiDb();
    for (const [sub, reads] of [['p-synth-suspended', 1], ['p-synth-unknown', 1], ['p-synth-nomaster', 1], ['p-synth-dependant', 1], ['p-synth-never', 2], ['p-synth-ia3', 3], ['p-synth-weak', 3]] as const) {
      db.calls.length = 0;
      await identityDowngradedRead(db, { sub }, () => NOW);
      expect(db.calls).toHaveLength(reads);
    }
    db.calls.length = 0;
    await identityDowngradedForSubject(db, 'p-synth-suspended', () => NOW);
    expect(db.calls).toHaveLength(1);
  });

  it('the subject is passed to the owner read EXACTLY as sent, as a bound value (no trim, no interpolation)', async () => {
    const db = new FakeEmpiDb();
    expect(await identityDowngradedRead(db, { sub: ' p-synth-ia3' }, () => NOW)).toEqual({ downgraded: false });
    expect(db.calls[0]?.values).toEqual([' p-synth-ia3']);
    db.calls.length = 0;
    const hostile = "p-synth-x' OR '1'='1";
    expect(await identityDowngradedRead(db, { sub: hostile }, () => NOW)).toEqual({ downgraded: false });
    expect(db.calls[0]?.values).toEqual([hostile]);
    expect(db.calls[0]?.sql).not.toContain('OR');
  });
});

describe('wire contract: input only { sub }, answer only { downgraded }, no EMPI row ever crosses', () => {
  it('the answer has exactly one own key, a boolean; no kupid, evidence, source, method, status or approval text', async () => {
    const db = new FakeEmpiDb();
    for (const f of FIXTURES) {
      const out = await identityDowngradedRead(db, { sub: f.sub }, () => NOW);
      expect(Object.keys(out)).toEqual(['downgraded']);
      expect(typeof out.downgraded).toBe('boolean');
      const wire = JSON.stringify(out);
      expect(wire).toBe(JSON.stringify({ downgraded: f.expected }));
      for (const secret of ['KUP-SYNTH', 'p-synth', 'src-synth', 'document_', 'authoritative_', 'holder_verified', 'fraud_controls', 'synthetic_method', 'prac-synth', 'SUSPENDED', 'ACTIVE', 'evidenceId']) expect(wire).not.toContain(secret);
    }
  });

  it('only a plain object whose ONLY key is sub is accepted; a malformed or widened input is a 400 INVALID_INPUT without any read', async () => {
    const db = new FakeEmpiDb();
    const valid = 'p-synth-ia3';
    const bad: unknown[] = [
      undefined, null, 'p-synth-ia3', 7, true, [], ['p-synth-ia3'], {}, { sub: '' }, { sub: '   ' }, { sub: null }, { sub: 5 }, { sub: {} }, { sub: ['p-synth-ia3'] },
      { sub: 'x'.repeat(IDENTITY_DOWNGRADED_MAX_SUB + 1) }, { sub: 'x'.repeat(IDENTITY_DOWNGRADED_MAX_SUB + 1), sub2: valid },
      { sub: valid, tx: {} }, { sub: valid, db: {} }, { sub: valid, kupid: 'KUP-SYNTH-IA3' }, { sub: valid, extra: true }, { sub: valid, subjectSub: valid },
    ];
    for (const input of bad) {
      db.calls.length = 0;
      await expect(identityDowngradedRead(db, input, () => NOW)).rejects.toMatchObject({ status: 400, code: 'INVALID_INPUT' });
      expect(db.calls).toHaveLength(0);
    }
    // a well-formed subject of exactly the maximum length is looked up (unknown here -> false), never refused
    const max = 'p-synth-' + 'x'.repeat(IDENTITY_DOWNGRADED_MAX_SUB - 'p-synth-'.length);
    expect(max).toHaveLength(IDENTITY_DOWNGRADED_MAX_SUB);
    expect(await identityDowngradedRead(db, { sub: max }, () => NOW)).toEqual({ downgraded: false });
    expect(db.calls).toHaveLength(1);
  });

  it('an unexpected owner read failure propagates (never { downgraded: false })', async () => {
    const db = new FakeEmpiDb();
    db.failNext = new Error('owner db down');
    await expect(identityDowngradedRead(db, { sub: 'p-synth-ia3' }, () => NOW)).rejects.toThrow('owner db down');
    db.failNext = new Error('owner db down again');
    await expect(identityDowngradedRead(db, { sub: 'p-synth-unknown' }, () => NOW)).rejects.toThrow('owner db down again');
  });
});

describe('SharedPortHandlers wiring (owner side)', () => {
  it('registers identityDowngraded on the patient-identity registry unconditionally (a read, like the other narrow reads)', () => {
    const registry = registryWith(new FakeEmpiDb());
    expect(registry.has('patient-identity', 'identityDowngraded' as never)).toBe(true);
    expect(registry.has('patient-identity', 'guardianDependantIds')).toBe(true);
    expect(registry.has('patient-identity', 'resolveSubject')).toBe(true);
  });

  it('through the real handler every clock-independent fixture answers the derived boolean, and the answer is wire-clean', async () => {
    const registry = registryWith(new FakeEmpiDb());
    for (const f of FIXTURES.filter((x) => x.timeless)) {
      const out = await callOp(registry, { sub: f.sub });
      expect(out).toEqual({ downgraded: f.expected });
      expect(Object.keys(out as object)).toEqual(['downgraded']);
    }
  });

  it('through the real handler a widened or malformed input is 400 INVALID_INPUT (no tx, no extra field accepted) and the DB is not read', async () => {
    const db = new FakeEmpiDb();
    const registry = registryWith(db);
    for (const input of [{ sub: 'p-synth-ia3', tx: {} }, { sub: 'p-synth-ia3', kupid: 'x' }, {}, { sub: '' }, null] as unknown[]) {
      db.calls.length = 0;
      await expect(callOp(registry, input)).rejects.toMatchObject({ status: 400, code: 'INVALID_INPUT' });
      expect(db.calls).toHaveLength(0);
    }
  });

  it('no owner Prisma binding -> typed 503 OWNER_BINDING_UNAVAILABLE (never false, never a silent skip)', async () => {
    const registry = registryWith(undefined);
    await expect(callOp(registry, { sub: 'p-synth-ia3' })).rejects.toMatchObject({ status: 503, code: 'OWNER_BINDING_UNAVAILABLE' });
  });

  it('an owner read error surfaces as a rejection through the handler (never false)', async () => {
    const db = new FakeEmpiDb();
    const registry = registryWith(db);
    db.failNext = new Error('owner db down');
    await expect(callOp(registry, { sub: 'p-synth-ia3' })).rejects.toThrow('owner db down');
  });

  it('LOCAL PortClients.call round-trips the JSON wire shape: input { sub } -> answer { downgraded } only', async () => {
    const registry = registryWith(new FakeEmpiDb());
    const clients = new PortClients(registry, new MemoryPortStateStore(), {} as never, { enqueue: jest.fn(), register: jest.fn() } as never, {} as never);
    (clients as any).env = {};
    const out = await clients.call('patient-identity', 'identityDowngraded' as never, { sub: 'p-synth-ia3' });
    expect(out).toEqual({ downgraded: false });
    expect(Object.keys(out)).toEqual(['downgraded']);
    expect(await clients.call('patient-identity', 'identityDowngraded' as never, { sub: 'p-synth-suspended' })).toEqual({ downgraded: true });
  });

  it('REMOTE owner unreachable -> PortUnavailableError (typed 503) on the read, never queued and never false', async () => {
    const enqueue = jest.fn(async () => undefined);
    const transport = { call: async () => { throw new PortUnavailableError('PORT_NETWORK', 'owner down'); } };
    const clients = new PortClients(new PortRegistry(), new MemoryPortStateStore(), transport as never, { enqueue, register: jest.fn() } as never, {} as never);
    (clients as any).env = { SEPARATION_PORT_PATIENT_IDENTITY_REMOTE: 'true' };
    await expect(clients.call('patient-identity', 'identityDowngraded' as never, { sub: 'p-synth-ia3' })).rejects.toMatchObject({ status: 503, code: 'PORT_NETWORK' });
    await expect(clients.call('patient-identity', 'identityDowngraded' as never, { sub: 'p-synth-ia3' })).rejects.toBeInstanceOf(PortUnavailableError);
    expect(enqueue).not.toHaveBeenCalled();
  });
});
