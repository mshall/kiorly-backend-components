/**
 * Q-314 (C10 S3b) `patient-identity` owner read op `effectiveConsent`: registration on the existing port, `(createdAt desc, id desc)`
 * latest-row parity with real `PatientService.hasConsent` (backed by real `ConsentService`), narrow `{ known, granted, version, asOf }`
 * answer, closed input, and fail-closed source/consumer behaviour. Synthetic rows and in-memory delegates only; no DB, network, flag value
 * change, schema change or migration. `RecordAccessEvent` is never touched.
 */
import { PORT_DEFS, PORT_NAMES } from '../common/ports/port-definitions';
import { ConsentService } from '../patient/consent/consent.service';
import { PatientService } from '../patient/patient.service';
import { CONSENT_PORT, CONSENT_ERROR_CODES, CONSENT_ANSWER_FIELDS, ConsentPortError, decideConsentFailClosed, parseEffectiveConsentAnswer, type EffectiveConsentAnswer } from '../patient/consent/consent-port';
import { PortClients } from './port-clients';
import { PortRegistry } from './port-registry';
import { MemoryPortStateStore } from './port-state-store';
import { SharedPortHandlers } from './shared-port-handlers';

type Row = Record<string, any>;
const OP = 'effectiveConsent';
const SUB = 'sub-synth-q314-a';
const PURPOSE = 'MARKETING_EMAIL';
const CANARY = 'CANARY-PII-DO-NOT-ECHO-9911';

const clone = <T>(v: T): T => (v instanceof Date ? new Date(v.getTime()) as unknown as T : v);

function cmpRows(a: Row, b: Row): number {
  const ta = a.createdAt.getTime(), tb = b.createdAt.getTime();
  if (ta !== tb) return tb - ta; // createdAt desc
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0; // id desc
}

function makeDb(profiles: Row[], consentRows: Row[]) {
  const dbRows: Row[] = consentRows.map((r) => ({ ...r, createdAt: r.createdAt instanceof Date ? r.createdAt : new Date(r.createdAt) }));
  const findManyArgs: Row[] = [];
  const profileFind = jest.fn(async ({ where, select }: Row) => {
    const f = profiles.find((p) => p.sub === where.sub);
    if (!f) return null;
    if (!select) return clone(f);
    return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, f[k]]));
  });
  const cmFindMany = jest.fn(async ({ where, select }: Row) => {
    findManyArgs.push({ where: { ...where }, select: { ...select } });
    return dbRows
      .filter((r) => r.sub === where.sub && r.purpose === where.purpose)
      .map((r) => Object.fromEntries(Object.keys(select || {}).filter((k) => select[k]).map((k) => [k, clone(r[k])])));
  });
  const cmFindFirst = jest.fn(async ({ where }: Row) => {
    const m = dbRows.filter((r) => r.sub === where.sub && r.purpose === where.purpose).sort(cmpRows);
    return m[0] ? clone(m[0]) : null;
  });
  const prisma = { patientProfile: { findUnique: profileFind }, consentRecord: { findMany: cmFindMany, findFirst: cmFindFirst } };
  return { prisma, profileFind, cmFindMany, cmFindFirst, findManyArgs, dbRows };
}

function makeConsentRows(specs: Array<[string, string, boolean, string?]>): Row[] {
  return specs.map(([id, iso, granted, version], idx) => ({
    id, sub: SUB, purpose: PURPOSE, granted, createdAt: new Date(iso), version: version ?? 'v1',
    // sensitive/non-contract columns that must never be selected or leak into answers:
    ipHash: `iphash-${idx}`, evidence: `evidence-${idx}`, source: 'app', channel: 'EMAIL', subRef: `ref-${idx}`,
  }));
}

const PROFILE = { sub: SUB, preferredLocale: 'en', nameEn: 'Synthetic Name', phone: '+200000000000' };

function harness(profiles: Row[] = [PROFILE], rows: Row[] = []) {
  const db = makeDb(profiles, rows);
  const outbox = { register: jest.fn(), enqueue: jest.fn() };
  const consentSvc = new ConsentService(db.prisma as never, outbox as never);
  const patients = new PatientService(db.prisma as never, {} as never, {} as never, outbox as never, {} as never, consentSvc as never, undefined);
  const registry = new PortRegistry();
  new SharedPortHandlers(registry, patients, {} as never, {} as never, {} as never, undefined, db.prisma as never).onModuleInit();
  const transport = { call: jest.fn(async () => { throw new Error('remote transport must not be called in local mode'); }) };
  const clients = new PortClients(registry, new MemoryPortStateStore(), transport as never, undefined, undefined);
  const call = (input: unknown) => clients.call('patient-identity' as never, OP as never, input as never) as Promise<EffectiveConsentAnswer>;
  const consumer = { effectiveConsent: (i: { sub: string; purpose: string }) => call(i) };
  return { db, patients, registry, clients, transport, outbox, call, consumer };
}

const refusal = async (fn: () => Promise<unknown>) => {
  try { await fn(); } catch (e) {
    const x = e as any;
    return { status: x.status ?? x.getStatus?.(), code: x.code ?? x.getResponse?.()?.code, msg: String(x.message ?? '') };
  }
  throw new Error('expected refusal, call resolved');
};

describe('Q-314: effectiveConsent op on patient-identity', () => {
  const R = 'SEPARATION_PORT_PATIENT_IDENTITY_REMOTE';
  const prevRemote = process.env[R];
  beforeEach(() => { delete process.env[R]; });
  afterAll(() => { if (prevRemote === undefined) delete process.env[R]; else process.env[R] = prevRemote; });

  it('registers effectiveConsent as a read-only non-durable op matching CONSENT_PORT; sibling ops and port count unchanged', () => {
    const ops: Row = (PORT_DEFS['patient-identity'] as any).ops;
    expect(ops[OP]).toEqual({ mutating: false, timeoutMs: CONSENT_PORT.timeoutMs });
    expect(ops[OP].durable).toBeFalsy();
    expect(ops.consentCheck).toMatchObject({ mutating: false, timeoutMs: 3000 });
    expect(PORT_NAMES).toHaveLength(Object.keys(PORT_DEFS).length);
  });

  it('callable through PortClients locally without an idempotency key and with zero remote transport or outbox calls', async () => {
    const h = harness([PROFILE], makeConsentRows([['r1', '2026-12-28T10:00:00.000Z', true]]));
    const ans = await h.call({ sub: SUB, purpose: PURPOSE });
    expect(ans.granted).toBe(true);
    expect(h.transport.call).not.toHaveBeenCalled();
    expect(h.outbox.enqueue).not.toHaveBeenCalled();
  });

  it('returns EXACTLY the four contract fields (known, granted, version, asOf) and never row metadata or identifiers', async () => {
    const h = harness([PROFILE], makeConsentRows([['r1', '2026-12-28T10:00:00.000Z', true, 'txt-v2']]));
    const ans = await h.call({ sub: SUB, purpose: PURPOSE });
    expect(Object.keys(ans).sort()).toEqual([...CONSENT_ANSWER_FIELDS].sort());
    expect(parseEffectiveConsentAnswer(ans)).toEqual(ans);
    expect(ans.version).toBe('txt-v2');
    expect(JSON.stringify(ans)).not.toContain(CANARY);
    for (const k of ['sub', 'purpose', 'id', 'createdAt', 'ipHash', 'evidence', 'source', 'channel']) expect(ans).not.toHaveProperty(k);
    // DB query must use narrow select only (never ipHash, evidence, source or channel)
    for (const callArg of h.db.findManyArgs) {
      expect(Object.keys(callArg.select).sort()).toEqual(['createdAt', 'granted', 'id', 'version']);
    }
  });

  it('(createdAt, id) tie-break agrees with real PatientService.hasConsent across shuffled insertion orders (Q-309 parity)', async () => {
    const rows = makeConsentRows([
      ['c-a', '2026-12-28T12:00:00.000Z', true, 'old-a'],
      ['c-z', '2026-12-28T12:00:00.000Z', false, 'win-z'],
      ['c-y', '2026-12-28T13:00:00.000Z', true, 'newest-y'], // newer createdAt beats larger? here newer wins over c-z tie
      ['c-b', '2026-12-28T09:00:00.000Z', true],
    ]);
    const perms = [
      rows,
      [...rows].reverse(),
      [rows[2], rows[0], rows[3], rows[1]],
      [rows[1], rows[3], rows[0], rows[2]],
    ];
    for (const p of perms) {
      const h = harness([PROFILE], p);
      for (const purpose of [PURPOSE]) {
        const ans = await h.call({ sub: SUB, purpose });
        const legacy = await h.patients.hasConsent(SUB, purpose as never);
        expect(ans.granted).toBe(legacy);
        // equal createdAt pair c-a(granted) vs c-z(denied): id desc picks c-z when newer c-y removed -> test both isolated below too
      }
    }
    // Isolate equal-createdAt pair: id 'c-z' must beat 'c-a' regardless of order, and newer createdAt with SMALLER id must beat older larger id
    for (const p of [[makeConsentRows([['c-a', '2026-12-28T12:00:00.000Z', true]])[0], makeConsentRows([['c-z', '2026-12-28T12:00:00.000Z', false, 'win-z']])[0]], [makeConsentRows([['c-z', '2026-12-28T12:00:00.000Z', false, 'win-z']])[0], makeConsentRows([['c-a', '2026-12-28T12:00:00.000Z', true]])[0]]]) {
      const h = harness([PROFILE], p);
      const ans = await h.call({ sub: SUB, purpose: PURPOSE });
      expect(ans.granted).toBe(false);
      expect(await h.patients.hasConsent(SUB, PURPOSE as never)).toBe(false);
      expect(ans.version).toBe('win-z');
    }
    // Newer createdAt with smaller id beats older larger id
    const h2 = harness([PROFILE], [
      makeConsentRows([['zz-top', '2026-12-27T00:00:00.000Z', true]])[0],
      makeConsentRows([['aa-new', '2026-12-28T00:00:00.000Z', false]])[0],
    ]);
    expect((await h2.call({ sub: SUB, purpose: PURPOSE })).granted).toBe(false);
    expect(await h2.patients.hasConsent(SUB, PURPOSE as never)).toBe(false);
  });

  it('known subject with no consent row for the purpose answers known:true granted:false and consumer denies NO_GRANT', async () => {
    const h = harness([PROFILE], []);
    const ans = await h.call({ sub: SUB, purpose: PURPOSE });
    expect(ans).toMatchObject({ known: true, granted: false, version: null });
    expect(typeof ans.asOf).toBe('string');
    const d = await decideConsentFailClosed(h.consumer, { sub: SUB, purpose: PURPOSE });
    expect(d).toMatchObject({ allowed: false, reason: 'NO_GRANT' });
  });

  it('unknown subject answers known:false granted:false WITHOUT reading consent rows even when orphan rows exist', async () => {
    const orphan = makeConsentRows([['r-orphan', '2026-12-28T10:00:00.000Z', true]])[0];
    const h = harness([], [orphan]);
    const ans = await h.call({ sub: SUB, purpose: PURPOSE });
    expect(ans).toMatchObject({ known: false, granted: false, version: null });
    expect(h.db.cmFindMany).not.toHaveBeenCalled();
    const d = await decideConsentFailClosed(h.consumer, { sub: SUB, purpose: PURPOSE });
    expect(d).toMatchObject({ allowed: false, reason: 'UNKNOWN_SUBJECT' });
  });

  it('closed input refuses missing, blank, malformed, extra-key and throwing-getter inputs with 400 and zero DB reads and no value echo', async () => {
    const h = harness([PROFILE], makeConsentRows([['r1', '2026-12-28T10:00:00.000Z', true]]));
    const badInputs: unknown[] = [
      undefined, null, [], {}, { sub: SUB }, { sub: '', purpose: PURPOSE }, { sub: 123, purpose: PURPOSE },
      { sub: SUB, purpose: 'lowercase-bad' }, { sub: 'x'.repeat(129), purpose: PURPOSE },
      { sub: SUB, purpose: PURPOSE, where: {} }, { sub: SUB, purpose: PURPOSE, extra: 1 },
    ];
    for (const bad of badInputs) {
      const r = await refusal(() => h.call(bad));
      expect(r.status).toBe(400);
      expect(r.code).toBe(CONSENT_ERROR_CODES.INPUT_INVALID);
      expect(r.msg).not.toContain(CANARY);
      expect(r.msg).not.toContain(SUB);
    }
    // Hostile non-serializable objects tested at the owner handler boundary (post-body-parse on owner, or direct local caller):
    // refuse with fixed 400 code/message, never echo canary or subject, and never touch DB.
    const hostile: unknown[] = [
      new Proxy({}, { get() { throw new Error(CANARY); } }),
      new Proxy({ sub: SUB, purpose: PURPOSE }, { ownKeys() { throw new Error(CANARY); } }),
      new Proxy({ sub: SUB, purpose: PURPOSE }, { get() { return undefined; }, ownKeys() { throw new Error(CANARY); } }),
    ];
    const handler = h.registry.get('patient-identity' as never, OP as never);
    for (const bad of hostile) {
      const r = await refusal(() => Promise.resolve(handler(bad as never, { port: 'patient-identity' as never, op: OP as never, remote: false } as never)));
      expect(r.status).toBe(400);
      expect(r.code).toBe(CONSENT_ERROR_CODES.INPUT_INVALID);
      expect(r.msg).not.toContain(CANARY);
      expect(r.msg).not.toContain(SUB);
      // consumer wrapper around an adapter that surfaces a raw throwing Proxy transport failure still denies without throwing
      const d = await decideConsentFailClosed({ effectiveConsent: () => h.call(bad) }, { sub: SUB, purpose: PURPOSE });
      expect(d.allowed).toBe(false);
      expect(JSON.stringify(d)).not.toContain(CANARY);
    }
    expect(h.db.profileFind).not.toHaveBeenCalled();
    expect(h.db.cmFindMany).not.toHaveBeenCalled();
    const d = await decideConsentFailClosed(h.consumer, { sub: '', purpose: PURPOSE });
    expect(d).toMatchObject({ allowed: false, reason: 'INVALID_INPUT' });
    // shared validator measures sub by length; whitespace-only sub is not a known profile so still fails closed (never grants)
    const ws = await h.call({ sub: '   ', purpose: PURPOSE });
    expect(ws.granted).toBe(false);
    expect((await decideConsentFailClosed(h.consumer, { sub: '   ', purpose: PURPOSE })).allowed).toBe(false);
  });

  it('an unlisted purpose matching name shape on a known subject denies (never grants)', async () => {
    const h = harness([PROFILE], []);
    const ans = await h.call({ sub: SUB, purpose: 'UNLISTED_PURPOSE_Q314' });
    expect(ans).toMatchObject({ known: true, granted: false });
    const d = await decideConsentFailClosed(h.consumer, { sub: SUB, purpose: 'UNLISTED_PURPOSE_Q314' });
    expect(d.allowed).toBe(false);
  });

  it('owner source failure throws fixed-code ConsentPortError(SOURCE_UNAVAILABLE) without leaking cause/canary and consumer denies PORT_ERROR', async () => {
    const h = harness([PROFILE], []);
    h.db.cmFindMany.mockRejectedValueOnce(new Error(`${CANARY} database detail`));
    const r = await refusal(() => h.call({ sub: SUB, purpose: PURPOSE }));
    expect(r.status).toBe(503);
    expect(r.code).toBe(CONSENT_ERROR_CODES.SOURCE_UNAVAILABLE);
    expect(r.msg).not.toContain(CANARY);
    expect(r.msg).not.toContain(SUB);

    // consumer fail-closed over a port that throws (including untyped error)
    const d = await decideConsentFailClosed({ effectiveConsent: async () => { throw new Error(CANARY); } }, { sub: SUB, purpose: PURPOSE });
    expect(d).toMatchObject({ allowed: false, reason: 'PORT_ERROR' });
    const d2 = await decideConsentFailClosed(h.consumer, { sub: SUB, purpose: PURPOSE });
    expect(d2.allowed).toBe(false);
  });

  it('consumer fail-closed contract holds end-to-end for timeout and malformed answer with zero consent granted on error', async () => {
    const timeoutD = await decideConsentFailClosed({ effectiveConsent: () => new Promise(() => {}) }, { sub: SUB, purpose: PURPOSE }, { timeoutMs: 20 });
    expect(timeoutD).toMatchObject({ allowed: false, reason: 'TIMEOUT', version: null });
    const malformedD = await decideConsentFailClosed({ effectiveConsent: async () => ({ known: true, granted: true, version: null, asOf: '2026-12-28T00:00:00.000Z', extra: true } as unknown as EffectiveConsentAnswer) }, { sub: SUB, purpose: PURPOSE });
    expect(malformedD).toMatchObject({ allowed: false, reason: 'MALFORMED_ANSWER', version: null });
  });

  it('sibling consentCheck and hasConsent behaviour unchanged; no RecordAccessEvent writes on reads', async () => {
    const dbExtra = { recordAccessEvent: { create: jest.fn() } };
    const h = harness([PROFILE], makeConsentRows([['r1', '2026-12-28T10:00:00.000Z', true]]));
    (h.db.prisma as any).recordAccessEvent = dbExtra.recordAccessEvent;
    const cc: any = await h.clients.call('patient-identity' as never, 'consentCheck' as never, { sub: SUB, purpose: PURPOSE } as never);
    expect(cc).toEqual({ allowed: true });
    expect(await h.patients.hasConsent(SUB, PURPOSE as never)).toBe(true);
    expect(dbExtra.recordAccessEvent.create).not.toHaveBeenCalled();
  });
});
