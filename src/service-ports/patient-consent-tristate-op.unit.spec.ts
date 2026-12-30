/**
 * Q-693 0.100.0 `withdrawnAt` cutoff parity (IR option 1): tests withdrawal-row `createdAt` in `consentState` answer.
 * Q-693 Option A (follow-up after 0.98.0 Option B merged before ruling was read): `patient-identity.consentState` tri-state read op where
 * `NO_ROW` = zero ConsentRecord rows for `(sub, purpose)` with NO `PatientProfile` gate. Pure leaf contract (`createConsentTriStateReadPort`,
 * `parseConsentTriStateAnswer`, `CONSENT_TRI_STATE_VALUES`, `CONSENT_TRISTATE_PORT`), owner `PatientService.consentStateRead` over mock
 * Prisma delegates, `SharedPortHandlers` LOCAL dispatch and signed HTTP REMOTE roundtrip over `PortServerController`. Synthetic rows only;
 * no DB, no real network, no flag value change, no schema/migration change. `effectiveConsent` and `CONSENT_ANSWER_FIELDS` stay untouched.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PORT_DEFS, PORT_NAMES } from '../common/ports/port-definitions';
import { ConsentService } from '../patient/consent/consent.service';
import { PatientService } from '../patient/patient.service';
import * as patientPublic from '../patient/patient-public';
import {
  CONSENT_ANSWER_FIELDS, CONSENT_ERROR_CODES, ConsentPortError, parseEffectiveConsentAnswer,
  type ConsentReadInput, type ConsentRowInput, type ConsentRowSource,
} from '../patient/consent/consent-port';
import {
  CONSENT_TRI_STATE_VALUES, CONSENT_TRISTATE_PORT, createConsentTriStateReadPort, parseConsentTriStateAnswer,
  type ConsentTriStateAnswer,
} from '../patient/consent/consent-tristate';
import { HttpPortTransport } from './http-port-transport';
import { PortClients } from './port-clients';
import { PortError, type PortName } from './port-contract';
import { PortRegistry } from './port-registry';
import { PortServerController } from './port-server';
import { MemoryPortStateStore } from './port-state-store';
import { SharedPortHandlers } from './shared-port-handlers';

type Row = Record<string, any>;
const OP = 'consentState';
const SUB = 'sub-synth-q693-a';
const PURPOSE = 'MARKETING_EMAIL';
const CANARY = 'CANARY-PII-Q693-DO-NOT-ECHO-7731';
const ISO = '2026-12-30T10:00:00.000Z';
const NOW = new Date('2026-12-30T11:00:00.000Z');
const NOW_ISO = NOW.toISOString();

const clone = <T,>(v: T): T => (v instanceof Date ? new Date(v.getTime()) as unknown as T : v);

function cmpRows(a: Row, b: Row): number {
  const ta = new Date(a.createdAt).getTime(), tb = new Date(b.createdAt).getTime();
  if (ta !== tb) return tb - ta;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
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

function makeConsentRows(specs: Array<[string, string, boolean, string?]>, sub = SUB, purpose = PURPOSE): Row[] {
  return specs.map(([id, iso, granted, version], idx) => ({
    id, sub, purpose, granted, createdAt: new Date(iso), version: version === undefined ? 'v1' : version,
    ipHash: `iphash-${idx}`, evidence: `evidence-${CANARY}-${idx}`, source: 'app', channel: 'EMAIL', subRef: `ref-${idx}`,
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
  const call = (input: unknown) => clients.call('patient-identity', OP, input) as Promise<ConsentTriStateAnswer>;
  return { db, patients, registry, clients, transport, outbox, call };
}

function sourceOf(opts: { exists?: boolean; rows?: unknown; onSubject?: () => Promise<boolean> } = {}): ConsentRowSource & { subjectExists: jest.Mock; listRows: jest.Mock } {
  const subjectExists = jest.fn(opts.onSubject ?? (async (_s: string) => opts.exists ?? true));
  const listRows = jest.fn(async (_s: string, _p: string) => (opts.rows ?? []) as readonly ConsentRowInput[]);
  return { subjectExists, listRows } as unknown as ConsentRowSource & { subjectExists: jest.Mock; listRows: jest.Mock };
}

const refusal = async (fn: () => Promise<unknown> | unknown) => {
  try { await fn(); } catch (e) {
    const x = e as any;
    return { e: x, status: x.status ?? x.getStatus?.(), code: x.consentCode ?? x.code ?? x.getResponse?.()?.code, msg: String(x?.message ?? '') };
  }
  throw new Error('expected refusal, call resolved');
};

const row = (id: string, iso: string, granted: boolean, version?: string | null): ConsentRowInput =>
  ({ id, createdAt: new Date(iso), granted, version: version === undefined ? 'v1' : version });

describe('Q-693 consentState: leaf registration and public barrel', () => {
  it('declares tri-state values, port registration const and additive PORT_DEFS entry matching CONSENT_TRISTATE_PORT', () => {
    expect(CONSENT_TRI_STATE_VALUES).toEqual(['NO_ROW', 'NO_GRANT', 'GRANTED']);
    expect(CONSENT_TRISTATE_PORT).toEqual({ port: 'patient-identity', op: 'consentState', mutating: false, timeoutMs: 3000 });
    const ops: Row = (PORT_DEFS['patient-identity'] as any).ops;
    expect(ops[OP]).toEqual({ mutating: false, timeoutMs: CONSENT_TRISTATE_PORT.timeoutMs });
    expect(ops[OP].durable).toBeFalsy();
    expect(ops.effectiveConsent).toEqual({ mutating: false, timeoutMs: 3000 });
    expect(PORT_NAMES).toHaveLength(Object.keys(PORT_DEFS).length);
    expect(PORT_DEFS['patient-identity'].callee).toBe('SHARED');
  });

  it('keeps CONSENT_ANSWER_FIELDS 4-key contract and EffectiveConsentAnswer untouched, and registers own files', () => {
    expect([...CONSENT_ANSWER_FIELDS]).toEqual(['known', 'granted', 'version', 'asOf']);
    const own = JSON.parse(readFileSync(join(process.cwd(), 'own.json'), 'utf8'));
    expect(own.files).toContain('patient/consent/consent-tristate.ts');
    expect(own.files).toContain('service-ports/patient-consent-tristate-op.unit.spec.ts');
  });

  it('exports the tri-state contract from patient-public barrel for consumers', () => {
    const pub = patientPublic as unknown as Row;
    expect(pub.CONSENT_TRI_STATE_VALUES).toBe(CONSENT_TRI_STATE_VALUES);
    expect(pub.CONSENT_TRISTATE_PORT).toBe(CONSENT_TRISTATE_PORT);
    expect(pub.parseConsentTriStateAnswer).toBe(parseConsentTriStateAnswer);
    expect(pub.createConsentTriStateReadPort).toBe(createConsentTriStateReadPort);
  });
});

describe('Q-693 consentState: pure owner-side tri-state read port', () => {
  const portWith = (source: Pick<ConsentRowSource, 'listRows'>) => createConsentTriStateReadPort(source, { now: () => new Date(NOW.getTime()) });

  it('known subject with no row for the purpose answers NO_ROW with version null and exact 4 keys', async () => {
    const s = sourceOf({ exists: true, rows: [] });
    const ans = await portWith(s).consentState({ sub: SUB, purpose: PURPOSE });
    expect(ans).toEqual({ state: 'NO_ROW', version: null, asOf: NOW_ISO, withdrawnAt: null });
    expect(Object.keys(ans).sort()).toEqual(['asOf', 'state', 'version', 'withdrawnAt']);
    expect(parseConsentTriStateAnswer(ans)).toEqual(ans);
    expect(s.listRows).toHaveBeenCalledWith(SUB, PURPOSE);
  });

  it('latest row granted true -> GRANTED with withdrawnAt null, granted false -> NO_GRANT with withdrawnAt; missing row version -> null', async () => {
    const s1 = sourceOf({ rows: [row('r1', '2026-12-28T10:00:00.000Z', true), row('r2', '2026-12-29T10:00:00.000Z', false, 'withdraw-v2')] });
    expect(await portWith(s1).consentState({ sub: SUB, purpose: PURPOSE })).toEqual({ state: 'NO_GRANT', version: 'withdraw-v2', asOf: NOW_ISO, withdrawnAt: '2026-12-29T10:00:00.000Z' });
    const s2 = sourceOf({ rows: [row('r2', '2026-12-29T10:00:00.000Z', false), row('r3', '2026-12-30T10:00:00.000Z', true, null)] });
    expect(await portWith(s2).consentState({ sub: SUB, purpose: PURPOSE })).toEqual({ state: 'GRANTED', version: null, asOf: NOW_ISO, withdrawnAt: null });
  });

  it('subject without PatientProfile and zero rows answers NO_ROW with version null and never calls subjectExists (Option A ruling)', async () => {
    // Ruling Option A explicitly updates the old unknown-subject = NO_GRANT expectation: NO_ROW is zero rows for (sub, purpose), never gated on PatientProfile.
    const s = sourceOf({ exists: false, rows: [] });
    const ans = await portWith(s).consentState({ sub: SUB, purpose: PURPOSE });
    expect(ans).toEqual({ state: 'NO_ROW', version: null, asOf: NOW_ISO, withdrawnAt: null });
    expect(ans.state).toBe('NO_ROW');
    expect(s.subjectExists).not.toHaveBeenCalled();
    expect(s.listRows).toHaveBeenCalledTimes(1);
    expect(s.listRows).toHaveBeenCalledWith(SUB, PURPOSE);
  });

  it('subjectExists non-boolean returns are never consulted; non-granted latest row answers NO_GRANT with version null', async () => {
    for (const val of [undefined, null, 0, 1, 'false']) {
      const s = sourceOf({ rows: [row('r1', ISO, false, null)] });
      s.subjectExists.mockResolvedValueOnce(val as never);
      const ans = await portWith(s).consentState({ sub: SUB, purpose: PURPOSE });
      expect(ans.state).toBe('NO_GRANT');
      expect(ans.version).toBeNull();
      expect(s.subjectExists).not.toHaveBeenCalled();
    }
  });

  it('equal-createdAt tie-break: higher id wins BOTH directions regardless of row order, flipping GRANTED and NO_GRANT', async () => {
    const denyHigh = row('tie-z', ISO, false, 'v-deny-z');
    const grantLow = row('tie-a', ISO, true, 'v-grant-a');
    for (const perm of [[denyHigh, grantLow], [grantLow, denyHigh]]) {
      const ans = await portWith(sourceOf({ rows: perm })).consentState({ sub: SUB, purpose: PURPOSE });
      expect(ans).toEqual({ state: 'NO_GRANT', version: 'v-deny-z', asOf: NOW_ISO, withdrawnAt: ISO });
    }
    const grantHigh = row('tie-z', ISO, true, 'v-grant-z');
    const denyLow = row('tie-a', ISO, false, 'v-deny-a');
    for (const perm of [[grantHigh, denyLow], [denyLow, grantHigh]]) {
      const ans = await portWith(sourceOf({ rows: perm })).consentState({ sub: SUB, purpose: PURPOSE });
      expect(ans).toEqual({ state: 'GRANTED', version: 'v-grant-z', asOf: NOW_ISO, withdrawnAt: null });
    }
    // newer createdAt with smaller id beats older createdAt with larger id
    const olderBig = row('zz-top', '2026-12-29T00:00:00.000Z', true, 'old');
    const newerSmall = row('aa-new', '2026-12-30T00:00:00.000Z', false, 'new-deny');
    expect((await portWith(sourceOf({ rows: [olderBig, newerSmall] })).consentState({ sub: SUB, purpose: PURPOSE })).state).toBe('NO_GRANT');
  });

  it('accepts boundary version strings (empty and 64 chars) and numeric/string createdAt on rows', async () => {
    for (const v of ['', 'v'.repeat(64)]) {
      const s = sourceOf({ rows: [{ id: 'r1', createdAt: 0, granted: true, version: v }, { id: 'r0', createdAt: new Date(-1000), granted: false }] });
      const ans = await portWith(s).consentState({ sub: SUB, purpose: PURPOSE });
      expect(ans).toEqual({ state: 'GRANTED', version: v, asOf: NOW_ISO, withdrawnAt: null });
      expect(parseConsentTriStateAnswer(ans)).toEqual(ans);
    }
  });

  describe('four failure reasons and timeout contract', () => {
    it('1) CONSENT_INPUT_INVALID 400 before any source call for invalid or hostile input', async () => {
      const src = sourceOf({ rows: [row('r1', ISO, true)] });
      const p = portWith(src);
      const bad: unknown[] = [
        undefined, null, [], {}, { sub: SUB }, { sub: '', purpose: PURPOSE }, { sub: 123, purpose: PURPOSE },
        { sub: `${CANARY}-${'x'.repeat(200)}`, purpose: PURPOSE }, { sub: 'x'.repeat(129), purpose: PURPOSE },
        { sub: SUB, purpose: 'lowercase-bad' }, { sub: SUB, purpose: '' },
        new Proxy({}, { get() { throw new Error(CANARY); } }),
      ];
      for (const b of bad) {
        const r = await refusal(() => p.consentState(b as ConsentReadInput));
        expect(r.e).toBeInstanceOf(ConsentPortError);
        expect(r.status).toBe(400);
        expect(r.code).toBe(CONSENT_ERROR_CODES.INPUT_INVALID);
        expect(r.msg).not.toContain(CANARY);
        expect(r.msg).not.toContain(SUB);
      }
      expect(src.subjectExists).not.toHaveBeenCalled();
      expect(src.listRows).not.toHaveBeenCalled();
    });

    it('2) CONSENT_ROW_MALFORMED 502 for single-element malformed rows (first-row short-circuit guard), later bad rows and non-array listRows', async () => {
      const malformedSingles: unknown[] = [
        { id: '', createdAt: new Date(ISO), granted: true },
        { id: 123, createdAt: new Date(ISO), granted: true },
        { id: 'r1', createdAt: new Date(ISO), granted: 'yes' },
        { id: 'r1', createdAt: 'not-a-date', granted: true },
        { id: 'r1', createdAt: new Date(NaN), granted: true },
        { id: 'r1', createdAt: undefined, granted: true },
        { id: 'r1', createdAt: new Date(ISO), granted: true, version: 42 },
        null,
        'not-a-row',
      ];
      for (const m of malformedSingles) {
        const r = await refusal(() => portWith(sourceOf({ rows: [m] })).consentState({ sub: SUB, purpose: PURPOSE }));
        expect(r.e).toBeInstanceOf(ConsentPortError);
        expect(r.status).toBe(502);
        expect(r.code).toBe(CONSENT_ERROR_CODES.ROW_MALFORMED);
        expect(r.msg).not.toContain(CANARY);
      }
      // malformed row that is NOT selected (never compared into best on last position) still refuses
      const badTail = { id: '', createdAt: 'garbage', granted: true };
      const rTail = await refusal(() => portWith(sourceOf({ rows: [row('r1', ISO, true), badTail as ConsentRowInput] })).consentState({ sub: SUB, purpose: PURPOSE }));
      expect(rTail.code).toBe(CONSENT_ERROR_CODES.ROW_MALFORMED);
      // non-array listRows results
      for (const nonArr of [null, undefined, {}, 'rows', 5]) {
        const src = sourceOf({});
        src.listRows.mockResolvedValueOnce(nonArr as never);
        const r = await refusal(() => portWith(src).consentState({ sub: SUB, purpose: PURPOSE }));
        expect(r.status).toBe(502);
        expect(r.code).toBe(CONSENT_ERROR_CODES.ROW_MALFORMED);
      }
    });

    it('3) CONSENT_SOURCE_UNAVAILABLE 503 on listRows async/sync source failure, dropping the cause (never echoing CANARY/subject)', async () => {
      const canaryErr = new Error(`${CANARY} sub=${SUB} purpose=${PURPOSE}`);
      // Fixture-only adjustment for Option A: port no longer calls subjectExists, so all source-failure fixtures reject/throw on listRows. Status/code assertions unchanged.
      const sListReject = sourceOf({ rows: [] });
      sListReject.listRows.mockRejectedValueOnce(canaryErr);
      const r1 = await refusal(() => portWith(sListReject).consentState({ sub: SUB, purpose: PURPOSE }));
      expect(r1.e).toBeInstanceOf(ConsentPortError);
      expect(r1.status).toBe(503);
      expect(r1.code).toBe(CONSENT_ERROR_CODES.SOURCE_UNAVAILABLE);
      expect(r1.msg).not.toContain(CANARY);
      expect(r1.msg).not.toContain(SUB);

      const sSyncThrow = sourceOf({});
      sSyncThrow.listRows.mockImplementationOnce(() => { throw canaryErr; });
      const r2 = await refusal(() => portWith(sSyncThrow).consentState({ sub: SUB, purpose: PURPOSE }));
      expect(r2.status).toBe(503);
      expect(r2.code).toBe(CONSENT_ERROR_CODES.SOURCE_UNAVAILABLE);

      const sList = sourceOf({ exists: true });
      sList.listRows.mockRejectedValueOnce(canaryErr);
      const r3 = await refusal(() => portWith(sList).consentState({ sub: SUB, purpose: PURPOSE }));
      expect(r3.status).toBe(503);
      expect(r3.code).toBe(CONSENT_ERROR_CODES.SOURCE_UNAVAILABLE);
      expect(r3.msg).not.toContain(CANARY);
      expect(r3.msg).not.toContain(PURPOSE);

      // typed ConsentPortError from source passes through unchanged (mirrors createConsentReadPort)
      const typed = sourceOf({});
      typed.listRows.mockRejectedValueOnce(new ConsentPortError(CONSENT_ERROR_CODES.TIMEOUT));
      const r4 = await refusal(() => portWith(typed).consentState({ sub: SUB, purpose: PURPOSE }));
      expect(r4.code).toBe(CONSENT_ERROR_CODES.TIMEOUT);
      expect(r4.status).toBe(504);
    });

    it('4) CONSENT_ANSWER_MALFORMED 502 on consumer parse of malformed port answers, never echoing values', async () => {
      const badAnswers: unknown[] = [
        { state: 'NO_ROW', version: 'v1', asOf: NOW_ISO },
        { state: 'GRANTED', version: null, asOf: 'not-a-date' },
        { state: 'GRANTED', version: null, asOf: NOW_ISO, sub: CANARY },
        { state: 'UNKNOWN', version: null, asOf: NOW_ISO },
      ];
      for (const a of badAnswers) {
        const r = await refusal(() => parseConsentTriStateAnswer(a));
        expect(r.e).toBeInstanceOf(ConsentPortError);
        expect(r.status).toBe(502);
        expect(r.code).toBe(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
        expect(r.msg).not.toContain(CANARY);
      }
      const rawThrow = await refusal(() => Promise.resolve().then(() => { throw new Error(CANARY); }));
      expect(rawThrow.code).not.toBe(CONSENT_ERROR_CODES.ANSWER_MALFORMED); // sanity of refusal helper itself
      const p: Row = { consentState: async () => { throw new ConsentPortError(CONSENT_ERROR_CODES.SOURCE_UNAVAILABLE); } };
      const r = await refusal(() => p.consentState({ sub: SUB, purpose: PURPOSE }));
      expect(r.code).toBe(CONSENT_ERROR_CODES.SOURCE_UNAVAILABLE);
    });

    it('timeout: registration timeoutMs is 3000 and drives HTTP transport deadline + PORT_TIMEOUT on an unresponsive peer', async () => {
      expect(CONSENT_TRISTATE_PORT.timeoutMs).toBe(3000);
      expect(PORT_DEFS['patient-identity'].ops.consentState.timeoutMs).toBe(3000);
      // createConsentReadPort itself delegates timeout to transport/consumer race (no internal timer); verify transport aborts -> PORT_TIMEOUT
      const env = { SEPARATION_PEER_SHARED_URL: 'http://synthetic-owner.invalid', SEPARATION_PORT_SECRET: '0'.repeat(48), SEPARATION_PORT_CALLER: 'marketplace' };
      const deadlines: string[] = [];
      const fetchImpl = (async (_url: string, init: any) => {
        deadlines.push(init.headers['x-kiorly-deadline-ms']);
        return new Promise((_res, rej) => {
          init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'TimeoutError' })));
        });
      }) as unknown as typeof fetch;
      const fastDef = { ...PORT_DEFS['patient-identity'], ops: { ...PORT_DEFS['patient-identity'].ops, consentState: { mutating: false, timeoutMs: 25 } } };
      const t = new HttpPortTransport({ env, fetchImpl, retries: 0, retryBudget: false, deadlineMs: 200 });
      const r = await refusal(() => t.call(fastDef as never, OP, { sub: SUB, purpose: PURPOSE }));
      expect(r.code).toBe('PORT_TIMEOUT');
      expect(deadlines[0]).toBe('25');
    });
  });
});

describe('Q-693 parseConsentTriStateAnswer: strict 3-key/4-key parser and read-once safety', () => {
  it('accepts NO_ROW (version null), valid NO_GRANT (4-key withdrawnAt) and GRANTED and returns a fresh normalized 4-key object', () => {
    for (const state of CONSENT_TRI_STATE_VALUES) {
      const src = state === 'NO_GRANT'
        ? { state, version: 'v1', asOf: ISO, withdrawnAt: ISO }
        : { state, version: state === 'NO_ROW' ? null : 'v1', asOf: ISO };
      const out = parseConsentTriStateAnswer(src);
      expect(out).toEqual({ state, version: src.version, asOf: ISO, withdrawnAt: state === 'NO_GRANT' ? ISO : null });
      expect(out).not.toBe(src);
      expect(Object.keys(out).sort()).toEqual(['asOf', 'state', 'version', 'withdrawnAt']);
    }
  });

  it('rejects missing keys, extra keys, bad enum, non-ISO asOf, NO_ROW with non-null version, bad version and non-objects', () => {
    const bad: unknown[] = [
      null, undefined, 42, 'GRANTED', true, [], ['NO_ROW'],
      { state: 'NO_ROW', version: null },
      { state: 'NO_ROW', asOf: ISO },
      { version: null, asOf: ISO },
      { state: 'NO_ROW', version: null, asOf: ISO, extra: true },
      { state: 'NO_ROW', version: null, asOf: ISO, known: true },
      { state: 'UNKNOWN', version: null, asOf: ISO },
      { state: 'no_row', version: null, asOf: ISO },
      { state: '', version: null, asOf: ISO },
      { state: true, version: null, asOf: ISO },
      { state: 'NO_ROW', version: undefined, asOf: ISO },
      { state: 'NO_ROW', version: 'v1', asOf: ISO },
      { state: 'NO_GRANT', version: '', asOf: ISO, x: 1 },
      { state: 'GRANTED', version: 'v'.repeat(65), asOf: ISO },
      { state: 'GRANTED', version: 1, asOf: ISO },
      { state: 'GRANTED', version: undefined, asOf: ISO },
      { state: 'GRANTED', version: null, asOf: 'not-a-date' },
      { state: 'GRANTED', version: null, asOf: '12/28/2026' },
      { state: 'GRANTED', version: null, asOf: '2026-12-28' },
      { state: 'GRANTED', version: null, asOf: new Date(ISO) },
      { state: 'GRANTED', version: null, asOf: NaN },
    ];
    for (const b of bad) {
      const r = refusalSync(() => parseConsentTriStateAnswer(b));
      expect(r.e).toBeInstanceOf(ConsentPortError);
      expect(r.status).toBe(502);
      expect(r.code).toBe(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
    }
  });

  it('maps throwing getters, throwing Proxy traps and revoked Proxy to typed 502 ANSWER_MALFORMED (never raw Error)', () => {
    const canaryThrow = () => { throw new Error(CANARY); };
    const badGetters = [
      { version: null, asOf: ISO, get state() { return canaryThrow(); } },
      { state: 'NO_ROW', asOf: ISO, get version() { return canaryThrow(); } },
      { state: 'NO_ROW', version: null, get asOf() { return canaryThrow(); } },
    ];
    for (const o of badGetters) {
      const r = refusalSync(() => parseConsentTriStateAnswer(o));
      expect(r.e).toBeInstanceOf(ConsentPortError);
      expect(r.status).toBe(502);
      expect(r.code).toBe(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
      expect(r.msg).not.toContain(CANARY);
    }
    const ownKeysThrow = new Proxy({ state: 'NO_ROW', version: null, asOf: ISO }, { ownKeys: canaryThrow });
    expect(refusalSync(() => parseConsentTriStateAnswer(ownKeysThrow)).code).toBe(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
    const revoked = Proxy.revocable({ state: 'NO_ROW', version: null, asOf: ISO }, {});
    revoked.revoke();
    const rr = refusalSync(() => parseConsentTriStateAnswer(revoked.proxy));
    expect(rr.e).toBeInstanceOf(ConsentPortError);
    expect(rr.code).toBe(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
  });

  it('reads state, version, asOf and withdrawnAt EXACTLY ONCE: flip-flopping getters/Proxy cannot bypass invariants', () => {
    const reads: Record<string, number> = { state: 0, version: 0, asOf: 0 };
    const flipper = {
      get state() { reads.state += 1; return reads.state === 1 ? 'GRANTED' : 'NO_ROW'; },
      get version() { reads.version += 1; return reads.version === 1 ? 'v1' : null; },
      get asOf() { reads.asOf += 1; return ISO; },
    };
    const out = parseConsentTriStateAnswer(flipper);
    expect(reads).toEqual({ state: 1, version: 1, asOf: 1 });
    expect(out).toEqual({ state: 'GRANTED', version: 'v1', asOf: ISO, withdrawnAt: null });
    // a NO_ROW answer whose version getter would flip from null to 'v1' cannot produce NO_ROW + non-null version
    let vReads = 0;
    const flipVersion = {
      state: 'NO_ROW',
      get version() { vReads += 1; return vReads === 1 ? null : 'v1'; },
      asOf: ISO,
    };
    const out2 = parseConsentTriStateAnswer(flipVersion);
    expect(vReads).toBe(1);
    expect(out2).toEqual({ state: 'NO_ROW', version: null, asOf: ISO, withdrawnAt: null });

    // NO_GRANT parser fixture needs non-null withdrawnAt under strict cutoff rule; Proxy proves all 4 fields read once
    const proxyReads: Record<string, number> = {};
    const px = new Proxy({ state: 'NO_GRANT', version: null, asOf: ISO, withdrawnAt: ISO }, {
      get(t, k) { if (typeof k === 'string') proxyReads[k] = (proxyReads[k] ?? 0) + 1; return (t as Row)[k as string]; },
    });
    expect(parseConsentTriStateAnswer(px)).toEqual({ state: 'NO_GRANT', version: null, asOf: ISO, withdrawnAt: ISO });
    expect(proxyReads).toEqual({ state: 1, version: 1, asOf: 1, withdrawnAt: 1 });
  });
});

function refusalSync(fn: () => unknown) {
  try { fn(); } catch (e) {
    const x = e as any;
    return { e: x, status: x.status ?? x.getStatus?.(), code: x.consentCode ?? x.code, msg: String(x?.message ?? '') };
  }
  throw new Error('expected refusal, call resolved');
}

describe('Q-693 consentState: PatientService owner integration and SharedPortHandlers LOCAL dispatch', () => {
  const R = 'SEPARATION_PORT_PATIENT_IDENTITY_REMOTE';
  const S = 'SEPARATION_PORT_PATIENT_IDENTITY_SERVE';
  const prevR = process.env[R], prevS = process.env[S];
  beforeEach(() => { delete process.env[R]; delete process.env[S]; });
  afterAll(() => {
    if (prevR === undefined) delete process.env[R]; else process.env[R] = prevR;
    if (prevS === undefined) delete process.env[S]; else process.env[S] = prevS;
  });

  it('LOCAL PortClients dispatch needs no idempotency key, makes zero remote/outbox calls, and answers exact 4 keys', async () => {
    const h = harness([PROFILE], makeConsentRows([['r1', '2026-12-28T10:00:00.000Z', true, 'txt-v2']]));
    const ans = await h.call({ sub: SUB, purpose: PURPOSE });
    expect(ans).toMatchObject({ state: 'GRANTED', version: 'txt-v2', withdrawnAt: null });
    expect(Object.keys(ans).sort()).toEqual(['asOf', 'state', 'version', 'withdrawnAt']);
    expect(parseConsentTriStateAnswer(ans)).toEqual(ans);
    expect(JSON.stringify(ans)).not.toContain(CANARY);
    for (const k of ['sub', 'purpose', 'id', 'createdAt', 'ipHash', 'evidence', 'source', 'channel', 'known', 'granted']) expect(ans).not.toHaveProperty(k);
    expect(h.transport.call).not.toHaveBeenCalled();
    expect(h.outbox.enqueue).not.toHaveBeenCalled();
    for (const arg of h.db.findManyArgs) expect(Object.keys(arg.select).sort()).toEqual(['createdAt', 'granted', 'id', 'version']);
  });

  it('tri-state transitions over ConsentRecord rows: NO_ROW -> GRANTED -> NO_GRANT (withdrawal) and parity with hasConsent/effectiveConsent', async () => {
    const h = harness([PROFILE], []);
    expect((await h.call({ sub: SUB, purpose: PURPOSE })).state).toBe('NO_ROW');

    const rows = makeConsentRows([
      ['r1', '2026-12-28T10:00:00.000Z', true, 'v-grant'],
      ['r2', '2026-12-29T10:00:00.000Z', false, 'v-withdraw'],
    ]);
    const h2 = harness([PROFILE], rows);
    const ansWithdraw = await h2.call({ sub: SUB, purpose: PURPOSE });
    expect(ansWithdraw).toMatchObject({ state: 'NO_GRANT', version: 'v-withdraw' });
    expect(await h2.patients.hasConsent(SUB, PURPOSE as never)).toBe(false);
    const ec = await h2.clients.call('patient-identity', 'effectiveConsent', { sub: SUB, purpose: PURPOSE });
    expect(parseEffectiveConsentForTest(ec)).toMatchObject({ known: true, granted: false, version: 'v-withdraw' });
    expect(Object.keys(ec).sort()).toEqual([...CONSENT_ANSWER_FIELDS].sort());

    const h3 = harness([PROFILE], [...rows, ...makeConsentRows([['r3', '2026-12-30T10:00:00.000Z', true, 'v-regrant']])]);
    const ansGrant = await h3.call({ sub: SUB, purpose: PURPOSE });
    expect(ansGrant).toMatchObject({ state: 'GRANTED', version: 'v-regrant' });
    expect(await h3.patients.hasConsent(SUB, PURPOSE as never)).toBe(true);
  });

  it('subject without PatientProfile answers NO_ROW on zero rows, and orphan rows follow latest granted (never reads PatientProfile)', async () => {
    // Option A: owner no longer queries PatientProfile for consentState; an absent profile with zero rows answers NO_ROW, orphan rows follow the latest row.
    const hEmpty = harness([], []);
    const emptyAns = await hEmpty.call({ sub: SUB, purpose: PURPOSE });
    expect(emptyAns).toMatchObject({ state: 'NO_ROW', version: null });
    expect(hEmpty.db.profileFind).not.toHaveBeenCalled();
    expect(hEmpty.db.cmFindMany).toHaveBeenCalledTimes(1);

    const orphan = makeConsentRows([['r-orphan', '2026-12-28T10:00:00.000Z', true, 'v-orphan']])[0];
    const h = harness([], [orphan]);
    const ans = await h.call({ sub: SUB, purpose: PURPOSE });
    expect(ans).toMatchObject({ state: 'GRANTED', version: 'v-orphan' });
    expect(ans.state).not.toBe('NO_ROW');
    expect(h.db.profileFind).not.toHaveBeenCalled();
    expect(h.db.cmFindMany).toHaveBeenCalledTimes(1);
    const direct = await h.patients.consentStateRead({ sub: SUB, purpose: PURPOSE });
    // owner calls use wall clock, so two sequential calls may cross a millisecond: compare state/version strictly and parse asOf via contract parser
    expect(parseConsentTriStateAnswer(direct)).toMatchObject({ state: ans.state, version: ans.version });
    expect(Number.isFinite(Date.parse(direct.asOf))).toBe(true);
    expect(h.db.profileFind).not.toHaveBeenCalled();
  });

  it('closed owner input refuses extra keys, missing keys and hostile Proxies with 400 INPUT_INVALID and zero DB reads', async () => {
    const h = harness([PROFILE], makeConsentRows([['r1', ISO, true]]));
    const badPlain: unknown[] = [
      undefined, null, [], {}, { sub: SUB }, { purpose: PURPOSE }, { sub: SUB, purpose: 'lowercase' },
      { sub: SUB, purpose: PURPOSE, extra: 1 }, { sub: SUB, purpose: PURPOSE, where: {} },
      { sub: `x-${CANARY}-${'y'.repeat(130)}`, purpose: PURPOSE },
    ];
    for (const b of badPlain) {
      const r = await refusal(() => h.call(b));
      expect(r.status).toBe(400);
      expect(r.code).toBe(CONSENT_ERROR_CODES.INPUT_INVALID);
      expect(r.msg).not.toContain(CANARY);
      expect(r.msg).not.toContain(SUB);
    }
    const handler = h.registry.get('patient-identity' as PortName, OP);
    const hostile: unknown[] = [
      new Proxy({}, { get() { throw new Error(CANARY); } }),
      new Proxy({ sub: SUB, purpose: PURPOSE }, { ownKeys() { throw new Error(CANARY); } }),
      { sub: SUB, purpose: PURPOSE, get extra() { return 1; } },
    ];
    for (const bad of hostile) {
      const r = await refusal(() => handler(bad, { port: 'patient-identity' as PortName, op: OP, remote: false }));
      expect(r.status).toBe(400);
      expect(r.code).toBe(CONSENT_ERROR_CODES.INPUT_INVALID);
      expect(r.msg).not.toContain(CANARY);
    }
    expect(h.db.profileFind).not.toHaveBeenCalled();
    expect(h.db.cmFindMany).not.toHaveBeenCalled();
  });

  it('owner maps DB failures to 503 SOURCE_UNAVAILABLE and malformed rows/oversize answers to 502 without leaking CANARY', async () => {
    const h1 = harness([PROFILE], makeConsentRows([['r1', ISO, true]]));
    h1.db.cmFindMany.mockRejectedValueOnce(new Error(`${CANARY} pg down`));
    const r1 = await refusal(() => h1.call({ sub: SUB, purpose: PURPOSE }));
    expect(r1.status).toBe(503);
    expect(r1.code).toBe(CONSENT_ERROR_CODES.SOURCE_UNAVAILABLE);
    expect(r1.msg).not.toContain(CANARY);

    const h2 = harness([PROFILE], makeConsentRows([['r1', ISO, true]]));
    // Fixture-only adjustment for Option A: consentState never queries profileFind, so DB source failure is injected on cmFindMany. 503 expectation unchanged.
    h2.db.cmFindMany.mockRejectedValueOnce(new Error(`${CANARY} db source down`));
    const r2 = await refusal(() => h2.call({ sub: SUB, purpose: PURPOSE }));
    expect(r2.status).toBe(503);
    expect(r2.code).toBe(CONSENT_ERROR_CODES.SOURCE_UNAVAILABLE);
    expect(r2.msg).not.toContain(CANARY);

    // single-row malformed id from DB must refuse (not short-circuit through latestConsentRow)
    const h3 = harness([PROFILE], makeConsentRows([['', ISO, true]]));
    const r3 = await refusal(() => h3.call({ sub: SUB, purpose: PURPOSE }));
    expect(r3.status).toBe(502);
    expect(r3.code).toBe(CONSENT_ERROR_CODES.ROW_MALFORMED);

    // row version longer than 64 chars fails owner answer narrowing with ANSWER_MALFORMED, not raw pass-through
    const h4 = harness([PROFILE], makeConsentRows([['r1', ISO, true, 'v'.repeat(65)]]));
    const r4 = await refusal(() => h4.call({ sub: SUB, purpose: PURPOSE }));
    expect(r4.status).toBe(502);
    expect(r4.code).toBe(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
  });

  it('unlisted but shape-valid purpose on a known subject answers NO_ROW (zero rows for that purpose)', async () => {
    const h = harness([PROFILE], []);
    const ans = await h.call({ sub: SUB, purpose: 'UNLISTED_PURPOSE_Q693' });
    expect(ans).toMatchObject({ state: 'NO_ROW', version: null });
  });
});

function parseEffectiveConsentForTest(x: unknown) {
  return parseEffectiveConsentAnswer(x);
}

describe('Q-693 consentState: signed HTTP REMOTE roundtrip over PortServerController + HttpPortTransport', () => {
  const SECRET = randomBytes(32).toString('hex');
  const ENV_KEYS = [
    'SEPARATION_PORT_SECRET', 'SEPARATION_PORT_PATIENT_IDENTITY_SERVE', 'SEPARATION_PORT_PATIENT_IDENTITY_REMOTE',
    'SEPARATION_PEER_SHARED_URL', 'SEPARATION_PORT_CALLER', 'KIORLY_PORT_TRANSPORT',
  ];
  let saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    process.env.SEPARATION_PORT_SECRET = SECRET;
    process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE = 'true';
    process.env.SEPARATION_PORT_PATIENT_IDENTITY_REMOTE = 'true';
    process.env.SEPARATION_PEER_SHARED_URL = 'http://owner.synthetic.test';
    process.env.SEPARATION_PORT_CALLER = 'marketplace';
    delete process.env.KIORLY_PORT_TRANSPORT;
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  });

  function remoteRig(profiles: Row[] = [PROFILE], rows: Row[] = []) {
    const h = harness(profiles, rows);
    const ctl = new PortServerController(h.registry, new MemoryPortStateStore());
    const seenPaths: string[] = [];
    const deadlines: string[] = [];
    const fetchImpl = (async (url: string, init: any) => {
      const parts = new URL(String(url)).pathname.split('/');
      const [, port, op] = parts.slice(4);
      seenPaths.push(`${port}.${op}`);
      deadlines.push(init.headers['x-kiorly-deadline-ms']);
      const raw = String(init.body ?? '');
      let status = 0; let out: unknown; const resHeaders: Record<string, string> = {};
      const res: any = {
        status(n: number) { status = n; return res; },
        json(b: unknown) { out = b; return res; },
        setHeader(k: string, v: string) { resHeaders[k.toLowerCase()] = v; },
      };
      const headers = Object.fromEntries(Object.entries(init.headers as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
      await ctl.handle(port, op, { rawBody: Buffer.from(raw), headers, body: JSON.parse(raw || '{}') }, res);
      return { status, text: async () => JSON.stringify(out ?? null), headers: { get: (k: string) => resHeaders[k.toLowerCase()] ?? null } };
    }) as unknown as typeof fetch;
    const env = { ...process.env };
    const transport = new HttpPortTransport({ env, fetchImpl, retries: 0, retryBudget: false });
    const clients = new PortClients(h.registry, new MemoryPortStateStore(), transport);
    clients.env = env;
    return { ...h, clients, transport, fetchSpy: { seenPaths, deadlines }, ctl };
  }

  it('REMOTE PortClients call over signed HTTP roundtrips all three states and refuses 400 with owner code and 404 when serve flag off', async () => {
    const r = remoteRig([PROFILE], makeConsentRows([
      ['r1', '2026-12-28T10:00:00.000Z', true, 'v-grant'],
      ['r2', '2026-12-29T10:00:00.000Z', false, 'v-withdraw'],
    ]));
    const call = (input: unknown) => r.clients.call('patient-identity', OP, input);

    expect(parseConsentTriStateAnswer(await call({ sub: SUB, purpose: PURPOSE }))).toMatchObject({ state: 'NO_GRANT', version: 'v-withdraw' });
    const rEmpty = remoteRig([PROFILE], []);
    expect(parseConsentTriStateAnswer(await rEmpty.clients.call('patient-identity', OP, { sub: SUB, purpose: PURPOSE }))).toMatchObject({ state: 'NO_ROW', version: null });
    const rUnknown = remoteRig([], makeConsentRows([['orphan1', ISO, true]]));
    expect(parseConsentTriStateAnswer(await rUnknown.clients.call('patient-identity', OP, { sub: SUB, purpose: PURPOSE }))).toMatchObject({ state: 'GRANTED', version: 'v1' });
    expect(rUnknown.db.cmFindMany).toHaveBeenCalledTimes(1);
    expect(rUnknown.db.profileFind).not.toHaveBeenCalled();
    const rNoProfileNoRows = remoteRig([], []);
    expect(parseConsentTriStateAnswer(await rNoProfileNoRows.clients.call('patient-identity', OP, { sub: SUB, purpose: PURPOSE }))).toMatchObject({ state: 'NO_ROW', version: null });
    expect(rNoProfileNoRows.db.profileFind).not.toHaveBeenCalled();

    expect(r.fetchSpy.seenPaths).toEqual(['patient-identity.consentState']);
    expect(r.fetchSpy.deadlines).toEqual(['3000']);
    expect(r.transport.call).toBeDefined();

    const bad = await refusal(() => call({ sub: SUB, purpose: 'bad-lowercase' }));
    expect(bad.e).toBeInstanceOf(PortError);
    expect(bad.status).toBe(400);
    expect(bad.code).toBe(CONSENT_ERROR_CODES.INPUT_INVALID);
    expect(bad.msg).not.toContain(CANARY);

    process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE = 'false';
    const unserved = await refusal(() => call({ sub: SUB, purpose: PURPOSE }));
    expect(unserved.status).toBe(404);
    expect(unserved.code).toBe('PORT_NOT_SERVED');
  });
});

describe('Q-693 Option A parity: NO_ROW = zero rows for (sub, purpose), never gated on PatientProfile', () => {
  const throwingSubjectExists = () => jest.fn(() => { throw new Error(`${CANARY} subjectExists must never be called`); });

  it('listRows-only source (no subjectExists property at all) with zero rows resolves NO_ROW version null and calls listRows once', async () => {
    const listRows = jest.fn(async () => [] as ConsentRowInput[]);
    const port = createConsentTriStateReadPort({ listRows }, { now: () => new Date(NOW.getTime()) });
    const ans = await port.consentState({ sub: SUB, purpose: PURPOSE });
    expect(ans).toEqual({ state: 'NO_ROW', version: null, asOf: NOW_ISO, withdrawnAt: null });
    expect(parseConsentTriStateAnswer(ans)).toEqual(ans);
    expect(listRows).toHaveBeenCalledTimes(1);
    expect(listRows).toHaveBeenCalledWith(SUB, PURPOSE);
  });

  it('throwing subjectExists spy is never invoked; zero rows -> NO_ROW; non-array rows still CONSENT_ROW_MALFORMED 502 (never NO_ROW)', async () => {
    const subjectExists = throwingSubjectExists();
    const listRows = jest.fn(async () => [] as ConsentRowInput[]);
    const port = createConsentTriStateReadPort({ subjectExists, listRows } as never, { now: () => new Date(NOW.getTime()) });
    const ans = await port.consentState({ sub: SUB, purpose: PURPOSE });
    expect(ans).toEqual({ state: 'NO_ROW', version: null, asOf: NOW_ISO, withdrawnAt: null });
    expect(subjectExists).not.toHaveBeenCalled();
    expect(listRows).toHaveBeenCalledTimes(1);

    const listNonArray = jest.fn(async () => null);
    const badPort = createConsentTriStateReadPort({ subjectExists, listRows: listNonArray } as never);
    const r = await refusal(() => badPort.consentState({ sub: SUB, purpose: PURPOSE }));
    expect(r.code).toBe(CONSENT_ERROR_CODES.ROW_MALFORMED);
    expect(r.status).toBe(502);
    expect(subjectExists).not.toHaveBeenCalled();
  });

  it('orphan rows for sub without PatientProfile follow latest row (NO_GRANT then GRANTED) on pure port and owner without reading PatientProfile', async () => {
    // Pure port: two orders of (older grant, newer withdraw) vs (older withdraw, newer grant)
    const subjectExists = throwingSubjectExists();
    const olderGrantNewerDeny = [row('o1', '2026-12-28T10:00:00.000Z', true, 'old-grant'), row('o2', '2026-12-29T10:00:00.000Z', false, 'new-deny')];
    const olderDenyNewerGrant = [row('o1', '2026-12-28T10:00:00.000Z', false, 'old-deny'), row('o2', '2026-12-29T10:00:00.000Z', true, 'new-grant')];
    const p1 = createConsentTriStateReadPort({ subjectExists, listRows: async () => olderGrantNewerDeny } as never, { now: () => new Date(NOW.getTime()) });
    expect(await p1.consentState({ sub: SUB, purpose: PURPOSE })).toEqual({ state: 'NO_GRANT', version: 'new-deny', asOf: NOW_ISO, withdrawnAt: '2026-12-29T10:00:00.000Z' });
    const p2 = createConsentTriStateReadPort({ subjectExists, listRows: async () => olderDenyNewerGrant } as never, { now: () => new Date(NOW.getTime()) });
    expect(await p2.consentState({ sub: SUB, purpose: PURPOSE })).toEqual({ state: 'GRANTED', version: 'new-grant', asOf: NOW_ISO, withdrawnAt: null });
    expect(subjectExists).not.toHaveBeenCalled();

    // Owner PatientService over mock Prisma with NO PatientProfile at all
    const dbRows = makeConsentRows([['o1', '2026-12-28T10:00:00.000Z', true, 'old-grant'], ['o2', '2026-12-29T10:00:00.000Z', false, 'new-deny']]);
    const h1 = harness([], dbRows);
    expect(await h1.call({ sub: SUB, purpose: PURPOSE })).toMatchObject({ state: 'NO_GRANT', version: 'new-deny' });
    expect(h1.db.profileFind).not.toHaveBeenCalled();

    const h2 = harness([], makeConsentRows([['o1', '2026-12-28T10:00:00.000Z', false, 'old-deny'], ['o2', '2026-12-29T10:00:00.000Z', true, 'new-grant']]));
    expect(await h2.call({ sub: SUB, purpose: PURPOSE })).toMatchObject({ state: 'GRANTED', version: 'new-grant' });
    expect(h2.db.profileFind).not.toHaveBeenCalled();
  });

  it('equal-createdAt tie-break under Option A without profile: higher id wins both directions and subjectExists/PatientProfile never read', async () => {
    const subjectExists = throwingSubjectExists();
    const denyHigh = row('tie-z', ISO, false, 'v-deny-z'), grantLow = row('tie-a', ISO, true, 'v-grant-a');
    for (const rows of [[denyHigh, grantLow], [grantLow, denyHigh]]) {
      const p = createConsentTriStateReadPort({ subjectExists, listRows: async () => rows } as never, { now: () => new Date(NOW.getTime()) });
      expect(await p.consentState({ sub: SUB, purpose: PURPOSE })).toEqual({ state: 'NO_GRANT', version: 'v-deny-z', asOf: NOW_ISO, withdrawnAt: ISO });
    }
    const grantHigh = row('tie-z', ISO, true, 'v-grant-z'), denyLow = row('tie-a', ISO, false, 'v-deny-a');
    for (const rows of [[grantHigh, denyLow], [denyLow, grantHigh]]) {
      const p = createConsentTriStateReadPort({ subjectExists, listRows: async () => rows } as never, { now: () => new Date(NOW.getTime()) });
      expect(await p.consentState({ sub: SUB, purpose: PURPOSE })).toEqual({ state: 'GRANTED', version: 'v-grant-z', asOf: NOW_ISO, withdrawnAt: null });
    }
    expect(subjectExists).not.toHaveBeenCalled();

    const h = harness([], makeConsentRows([['tie-a', ISO, true, 'v-a'], ['tie-z', ISO, false, 'v-z']]));
    expect(await h.call({ sub: SUB, purpose: PURPOSE })).toMatchObject({ state: 'NO_GRANT', version: 'v-z' });
    expect(h.db.profileFind).not.toHaveBeenCalled();
  });

  it('four failure reasons and timeout under Option A NEVER produce NO_ROW (and listRows is never called for invalid input)', async () => {
    const subjectExists = throwingSubjectExists();
    // 1. invalid input 400 before listRows
    const srcInvalid = { subjectExists, listRows: jest.fn(async () => []) };
    const pInv = createConsentTriStateReadPort(srcInvalid);
    for (const bad of [null, {}, { sub: '', purpose: PURPOSE }, { sub: SUB, purpose: 'bad' }]) {
      const r = await refusal(() => pInv.consentState(bad as never));
      expect(r.status).toBe(400);
      expect(r.code).toBe(CONSENT_ERROR_CODES.INPUT_INVALID);
      expect((r.e as Row)?.state).not.toBe('NO_ROW');
    }
    expect(srcInvalid.listRows).not.toHaveBeenCalled();

    // 2. malformed single-element row 502 ROW_MALFORMED
    const pBadRow = createConsentTriStateReadPort({ listRows: async () => [{ id: '', createdAt: 'garbage', granted: true }] }, { now: () => new Date(NOW.getTime()) });
    const rRow = await refusal(() => pBadRow.consentState({ sub: SUB, purpose: PURPOSE }));
    expect(rRow.status).toBe(502);
    expect(rRow.code).toBe(CONSENT_ERROR_CODES.ROW_MALFORMED);

    // 3. source failure 503 SOURCE_UNAVAILABLE (cause dropped, never NO_ROW)
    const pSrc = createConsentTriStateReadPort({ subjectExists, listRows: async () => { throw new Error(CANARY); } } as never);
    const rSrc = await refusal(() => pSrc.consentState({ sub: SUB, purpose: PURPOSE }));
    expect(rSrc.status).toBe(503);
    expect(rSrc.code).toBe(CONSENT_ERROR_CODES.SOURCE_UNAVAILABLE);
    expect(rSrc.msg).not.toContain(CANARY);
    expect(subjectExists).not.toHaveBeenCalled();

    // 4. consumer parse malformed answer 502 ANSWER_MALFORMED (NO_ROW + non-null version never parses as NO_ROW)
    for (const badAns of [{ state: 'NO_ROW', version: 'v1', asOf: NOW_ISO }, { state: 'NO_ROW', version: null, asOf: 'bad' }, { state: 'GRANTED', version: null, asOf: NOW_ISO, extra: 1 }]) {
      const rAns = await refusal(() => parseConsentTriStateAnswer(badAns));
      expect(rAns.status).toBe(502);
      expect(rAns.code).toBe(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
      expect((rAns.e as Row)?.state).not.toBe('NO_ROW');
    }

    // 5. timeout on hanging listRows: transport/consumer race rejects/times out and never returns a NO_ROW answer
    const hanging = createConsentTriStateReadPort({ listRows: () => new Promise<readonly ConsentRowInput[]>(() => {}) });
    const TIMEOUT_SENTINEL = Symbol('timeout');
    const raced = await Promise.race([
      hanging.consentState({ sub: SUB, purpose: PURPOSE }),
      new Promise<typeof TIMEOUT_SENTINEL>((res) => setTimeout(() => res(TIMEOUT_SENTINEL), 25)),
    ]);
    expect(raced).toBe(TIMEOUT_SENTINEL);
    expect((raced as unknown as ConsentTriStateAnswer)?.state).not.toBe('NO_ROW');
  });
});

describe('Q-693 withdrawnAt withdrawal cutoff parity (IR option 1, 0.100.0)', () => {
  const WD_ISO = '2026-12-29T08:09:10.123Z';

  it('(a) NO_GRANT withdrawnAt equals selected withdrawal row createdAt ISO (id tie-break picks right row timestamp), never asOf clock', async () => {
    // equal createdAt tie between grant id tie-a and withdraw id tie-z: tie-z wins -> withdrawal withdrawnAt, distinct from injected now clock
    const tieTime = '2026-12-29T08:09:10.123Z';
    const grantLow = row('tie-a', tieTime, true, 'g-a'), denyHigh = row('tie-z', tieTime, false, 'w-z');
    for (const rows of [[grantLow, denyHigh], [denyHigh, grantLow]]) {
      const port = createConsentTriStateReadPort({ listRows: async () => rows }, { now: () => new Date(NOW.getTime()) });
      const ans = await port.consentState({ sub: SUB, purpose: PURPOSE });
      expect(ans).toEqual({ state: 'NO_GRANT', version: 'w-z', asOf: NOW_ISO, withdrawnAt: tieTime });
      expect(ans.withdrawnAt).not.toBe(ans.asOf);
      expect(parseConsentTriStateAnswer(ans)).toEqual(ans);
    }
    // string and number createdAt inputs both normalize to canonical ISO UTC in withdrawnAt (GRANTED and NO_GRANT)
    const pStr = createConsentTriStateReadPort({ listRows: async () => [row('s1', WD_ISO, false, 'w-str')].map((r) => ({ ...r, createdAt: WD_ISO })) }, { now: () => new Date(NOW.getTime()) });
    expect(await pStr.consentState({ sub: SUB, purpose: PURPOSE })).toMatchObject({ state: 'NO_GRANT', withdrawnAt: WD_ISO });
    const epoch = Date.parse(WD_ISO);
    const pNum = createConsentTriStateReadPort({ listRows: async () => [{ id: 'n1', createdAt: epoch, granted: false, version: 'w-num' }] }, { now: () => new Date(NOW.getTime()) });
    expect(await pNum.consentState({ sub: SUB, purpose: PURPOSE })).toMatchObject({ state: 'NO_GRANT', withdrawnAt: WD_ISO });
    const pGrant = createConsentTriStateReadPort({ listRows: async () => [{ id: 'g1', createdAt: epoch, granted: true, version: 'g' }] }, { now: () => new Date(NOW.getTime()) });
    expect(await pGrant.consentState({ sub: SUB, purpose: PURPOSE })).toMatchObject({ state: 'GRANTED', withdrawnAt: null });
  });

  it('(g) owner PatientService.consentStateRead returns DB withdrawal createdAt ISO for NO_GRANT via ConsentRecord select without reading PatientProfile', async () => {
    const rows = makeConsentRows([
      ['db-grant', '2026-12-28T09:00:00.000Z', true, 'v-grant'],
      ['db-withdraw', '2026-12-29T10:20:30.456Z', false, 'w-db'],
    ]);
    const h = harness([], rows); // NO PatientProfile row for SUB
    const direct = await h.patients.consentStateRead({ sub: SUB, purpose: PURPOSE });
    const parsed = parseConsentTriStateAnswer(direct);
    expect(parsed.state).toBe('NO_GRANT');
    expect(parsed.version).toBe('w-db');
    expect(parsed.withdrawnAt).toBe('2026-12-29T10:20:30.456Z');
    expect(parsed.withdrawnAt).not.toBe(parsed.asOf);
    expect(Object.keys(parsed).sort()).toEqual(['asOf', 'state', 'version', 'withdrawnAt']);
    expect(h.db.profileFind).not.toHaveBeenCalled();
    expect(h.db.cmFindMany).toHaveBeenCalled();
    for (const arg of h.db.findManyArgs) expect(Object.keys(arg.select).sort()).toEqual(['createdAt', 'granted', 'id', 'version']);

    // GRANTED withdrawnAt and NO_ROW null over owner too (profileFind still never called)
    const hGrant = harness([], makeConsentRows([['g-only', WD_ISO, true, 'g-1']]));
    expect(parseConsentTriStateAnswer(await hGrant.patients.consentStateRead({ sub: SUB, purpose: PURPOSE }))).toMatchObject({ state: 'GRANTED', withdrawnAt: null });
    const hEmpty = harness([], []);
    expect(parseConsentTriStateAnswer(await hEmpty.patients.consentStateRead({ sub: SUB, purpose: PURPOSE }))).toMatchObject({ state: 'NO_ROW', withdrawnAt: null });
    expect(hGrant.db.profileFind).not.toHaveBeenCalled();
    expect(hEmpty.db.profileFind).not.toHaveBeenCalled();
  });

  it('(b) orphan NO_GRANT row without PatientProfile returns its createdAt ISO and never calls subjectExists', async () => {
    const subjectExists = jest.fn(() => { throw new Error(CANARY); });
    const listRows = jest.fn(async () => [row('orphan-w', WD_ISO, false, 'orphan-w-v')] as ConsentRowInput[]);
    const port = createConsentTriStateReadPort({ subjectExists, listRows } as never, { now: () => new Date(NOW.getTime()) });
    const ans = await port.consentState({ sub: SUB, purpose: PURPOSE });
    expect(ans).toEqual({ state: 'NO_GRANT', version: 'orphan-w-v', asOf: NOW_ISO, withdrawnAt: WD_ISO });
    expect(ans.withdrawnAt).not.toBe(ans.asOf);
    expect(subjectExists).not.toHaveBeenCalled();
    expect(listRows).toHaveBeenCalledTimes(1);
  });

  it('(c) parser rejects NO_GRANT with missing/3-key withdrawnAt, null, non-canonical ISO and non-string -> 502 ANSWER_MALFORMED', () => {
    const badWithdrawnAt: unknown[] = [null, '2026-12-29T10:20:30+00:00', '2026-12-29T10:20:30+02:00', '2026-12-29T10:20:30Z', '2026-12-29', '12/29/2026', '2026-02-30T00:00:00.000Z', 'garbage', '', 0, 12345, new Date(WD_ISO), {}, true];
    const threeKey = refusalSync(() => parseConsentTriStateAnswer({ state: 'NO_GRANT', version: 'w', asOf: NOW_ISO }));
    expect(threeKey.e).toBeInstanceOf(ConsentPortError);
    expect(threeKey.status).toBe(502);
    expect(threeKey.code).toBe(CONSENT_ERROR_CODES.ANSWER_MALFORMED);

    for (const rc of badWithdrawnAt) {
      const r = refusalSync(() => parseConsentTriStateAnswer({ state: 'NO_GRANT', version: 'w', asOf: NOW_ISO, withdrawnAt: rc }));
      expect(r.e).toBeInstanceOf(ConsentPortError);
      expect(r.status).toBe(502);
      expect(r.code).toBe(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
    }
    // extra key even with a valid withdrawnAt is rejected
    const extra = refusalSync(() => parseConsentTriStateAnswer({ state: 'NO_GRANT', version: 'w', asOf: NOW_ISO, withdrawnAt: WD_ISO, extra: 1 }));
    expect(extra.code).toBe(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
  });

  it('(d) parser NO_ROW: rejects non-null withdrawnAt, accepts 4-key null and 3-key NO_ROW normalizing withdrawnAt to null', () => {
    for (const badRc of [WD_ISO, '', 123]) {
      const r = refusalSync(() => parseConsentTriStateAnswer({ state: 'NO_ROW', version: null, asOf: NOW_ISO, withdrawnAt: badRc }));
      expect(r.status).toBe(502);
      expect(r.code).toBe(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
    }
    const four = parseConsentTriStateAnswer({ state: 'NO_ROW', version: null, asOf: NOW_ISO, withdrawnAt: null });
    expect(four).toEqual({ state: 'NO_ROW', version: null, asOf: NOW_ISO, withdrawnAt: null });
    const three = parseConsentTriStateAnswer({ state: 'NO_ROW', version: null, asOf: NOW_ISO });
    expect(three).toEqual({ state: 'NO_ROW', version: null, asOf: NOW_ISO, withdrawnAt: null });
    expect(Object.keys(three).sort()).toEqual(['asOf', 'state', 'version', 'withdrawnAt']);
  });

  it('(e) parser GRANTED: accepts ONLY 4-key withdrawnAt null and 3-key (normalizes null); rejects non-null withdrawnAt', () => {
    expect(parseConsentTriStateAnswer({ state: 'GRANTED', version: 'g', asOf: NOW_ISO, withdrawnAt: null }))
      .toEqual({ state: 'GRANTED', version: 'g', asOf: NOW_ISO, withdrawnAt: null });
    expect(parseConsentTriStateAnswer({ state: 'GRANTED', version: 'g', asOf: NOW_ISO }))
      .toEqual({ state: 'GRANTED', version: 'g', asOf: NOW_ISO, withdrawnAt: null });
    for (const badRc of [WD_ISO, '2026-12-29T10:20:30+01:00', 'not-iso', 42]) {
      const r = refusalSync(() => parseConsentTriStateAnswer({ state: 'GRANTED', version: 'g', asOf: NOW_ISO, withdrawnAt: badRc }));
      expect(r.status).toBe(502);
      expect(r.code).toBe(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
    }
  });

  it('(f) withdrawnAt getter read-once safety, throwing getter and Proxy ownKeys trap give typed 502 ANSWER_MALFORMED', () => {
    let reads = 0;
    const flipToNull = {
      state: 'NO_GRANT', version: 'w', asOf: NOW_ISO,
      get withdrawnAt() { reads += 1; return reads === 1 ? WD_ISO : null; },
    };
    const out = parseConsentTriStateAnswer(flipToNull);
    expect(reads).toBe(1);
    expect(out.withdrawnAt).toBe(WD_ISO);

    let badReads = 0;
    const invalidFirst = {
      state: 'NO_GRANT', version: 'w', asOf: NOW_ISO,
      get withdrawnAt() { badReads += 1; return badReads === 1 ? 'not-iso' : WD_ISO; },
    };
    const rBadFirst = refusalSync(() => parseConsentTriStateAnswer(invalidFirst));
    expect(badReads).toBe(1);
    expect(rBadFirst.status).toBe(502);
    expect(rBadFirst.code).toBe(CONSENT_ERROR_CODES.ANSWER_MALFORMED);

    const canaryThrow = () => { throw new Error(CANARY); };
    const thrower = { state: 'NO_ROW', version: null, asOf: NOW_ISO, get withdrawnAt(): unknown { return canaryThrow(); } };
    const rThrow = refusalSync(() => parseConsentTriStateAnswer(thrower));
    expect(rThrow.e).toBeInstanceOf(ConsentPortError);
    expect(rThrow.status).toBe(502);
    expect(rThrow.code).toBe(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
    expect(rThrow.msg).not.toContain(CANARY);

    const ownKeysTrap = new Proxy({ state: 'NO_ROW', version: null, asOf: NOW_ISO, withdrawnAt: null }, { ownKeys: canaryThrow });
    const rOwn = refusalSync(() => parseConsentTriStateAnswer(ownKeysTrap));
    expect(rOwn.e).toBeInstanceOf(ConsentPortError);
    expect(rOwn.code).toBe(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
    expect(rOwn.msg).not.toContain(CANARY);
  });
});

describe('Q-693 withdrawnAt cutoff scope: only NO_GRANT carries withdrawal timestamp', () => {
  const WD_ISO = '2026-12-29T08:09:10.123Z';

  it('parser GRANTED rejects ANY non-null withdrawnAt (even a valid ISO timestamp or a getter returning one)', () => {
    const validIso = parseConsentTriStateAnswer({ state: 'NO_GRANT', version: null, asOf: NOW_ISO, withdrawnAt: WD_ISO }); // control valid ISO string constant
    expect(validIso.withdrawnAt).toBe(WD_ISO);
    for (const g of [
      { state: 'GRANTED', version: 'v1', asOf: NOW_ISO, withdrawnAt: WD_ISO },
      { state: 'GRANTED', version: 'v1', asOf: NOW_ISO, withdrawnAt: '' },
      { state: 'GRANTED', version: null, asOf: NOW_ISO, withdrawnAt: '2026-01-01T00:00:00.000Z' },
    ]) {
      const r = refusalSync(() => parseConsentTriStateAnswer(g));
      expect(r.e).toBeInstanceOf(ConsentPortError);
      expect(r.status).toBe(502);
      expect(r.code).toBe(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
    }
    let reads = 0;
    const getterGranted = {
      state: 'GRANTED', version: 'v1', asOf: NOW_ISO,
      get withdrawnAt() { reads += 1; return WD_ISO; },
    };
    const rg = refusalSync(() => parseConsentTriStateAnswer(getterGranted));
    expect(reads).toBe(1);
    expect(rg.code).toBe(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
    expect(rg.status).toBe(502);
  });

  it('owner and port NEVER attach withdrawnAt on failures or errors, and failures never return NO_ROW', async () => {
    const portBadIn = createConsentTriStateReadPort({ listRows: jest.fn(async () => []) }, { now: () => new Date(NOW.getTime()) });
    const rIn = await refusal(() => portBadIn.consentState({ sub: '', purpose: PURPOSE }));
    expect(rIn.status).toBe(400);
    expect((rIn.e as Row).withdrawnAt).toBeUndefined();

    const portBadRow = createConsentTriStateReadPort({ listRows: async () => [{ id: '', createdAt: 'bad', granted: true }] });
    const rRow = await refusal(() => portBadRow.consentState({ sub: SUB, purpose: PURPOSE }));
    expect(rRow.status).toBe(502);
    expect((rRow.e as Row).withdrawnAt).toBeUndefined();

    const portFail = createConsentTriStateReadPort({ listRows: async () => { throw new Error(CANARY); } });
    const rSrc = await refusal(() => portFail.consentState({ sub: SUB, purpose: PURPOSE }));
    expect(rSrc.status).toBe(503);
    expect(rSrc.code).toBe(CONSENT_ERROR_CODES.SOURCE_UNAVAILABLE);
    expect((rSrc.e as Row).withdrawnAt).toBeUndefined();

    const rAns = await refusal(() => parseConsentTriStateAnswer({ state: 'NO_GRANT', version: null, asOf: NOW_ISO, withdrawnAt: null }));
    expect(rAns.status).toBe(502);
    expect(rAns.code).toBe(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
    expect((rAns.e as Row).withdrawnAt).toBeUndefined();

    const h = harness([], []);
    h.db.cmFindMany.mockRejectedValueOnce(new Error(CANARY));
    const rOwner = await refusal(() => h.call({ sub: SUB, purpose: PURPOSE }));
    expect(rOwner.status).toBe(503);
    expect(rOwner.code).toBe(CONSENT_ERROR_CODES.SOURCE_UNAVAILABLE);
    expect((rOwner.e as Row).withdrawnAt).toBeUndefined();
    expect(h.db.profileFind).not.toHaveBeenCalled();
  });
});
