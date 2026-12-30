/**
 * Q-718 (AH-C2 P12-12 F1/F5/F6/F7 dependant-side slice): additive owner-side dependant authority engine, authorised minor-name
 * presentation and minimum booking-identity projection. Pure rules over a minimal `dependant` delegate, `PatientService` wiring,
 * `SharedPortHandlers` LOCAL dispatch and a signed HTTP REMOTE roundtrip. Synthetic rows only; no DB, no real network, no flag,
 * no schema/migration. No raw DOB-derived date (`expiresAt`), dateOfBirth or evidence crosses in any answer.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PORT_DEFS, PORT_NAMES } from '../common/ports/port-definitions';
import { ConsentService } from '../patient/consent/consent.service';
import { PatientService } from '../patient/patient.service';
import * as patientPublic from '../patient/patient-public';
import {
  DEPENDANT_LABELS_MAX, dependantAuthority, dependantBookingIdentity, dependantLabels,
  type DependantAuthorityAnswer, type DependantBookingIdentityAnswer, type DependantLabelsAnswer,
} from '../patient/dependant-authority-ops';
import { HttpPortTransport } from './http-port-transport';
import { PortClients } from './port-clients';
import { PortError } from './port-contract';
import { PortRegistry } from './port-registry';
import { PortServerController } from './port-server';
import { MemoryPortStateStore } from './port-state-store';
import { SharedPortHandlers } from './shared-port-handlers';

type Row = Record<string, any>;
const CANARY = 'CANARY-PII-Q718-DO-NOT-ECHO-9041';
const NOW = new Date('2026-12-30T12:00:00.000Z');
const SUB = 'sub-synth-q718-guardian';
const OTHER = 'sub-synth-q718-other';
const DID = 'dep_synth_q718_a';
const EXP_FUTURE = new Date('2027-01-01T00:00:00.000Z');
const EXP_PAST = new Date('2026-12-30T11:59:59.999Z');

const clone = <T,>(v: T): T => (v instanceof Date ? new Date(v.getTime()) as unknown as T : v);
const refusal = async (fn: () => Promise<unknown> | unknown) => {
  try { await fn(); } catch (e) {
    const x = e as any;
    return { e: x, status: x.getStatus?.() ?? x.status, code: x.getResponse?.()?.code ?? x.code ?? x.consentCode, msg: String(x?.message ?? '') };
  }
  throw new Error('expected refusal, call resolved');
};

function makeRow(over: Row = {}): Row {
  return {
    id: DID, guardianSub: SUB, nameEn: 'Synthetic Minor', nameAr: 'قاصر تجريبي', gender: 'FEMALE', relationship: 'CHILD',
    evidence: 'birth-cert-synthetic', dateOfBirth: new Date('2015-06-01T00:00:00.000Z'), expiresAt: EXP_FUTURE, deletedAt: null,
    ipHash: `iphash-${CANARY}`, nationalIdEnc: `enc-${CANARY}`, ...over,
  };
}

function makeDb(rows: Row[]) {
  const findFirstArgs: Row[] = [];
  const findManyArgs: Row[] = [];
  const project = (r: Row, select: Row | undefined) => { const sel = select ?? {}; return Object.fromEntries(Object.keys(sel).filter((k) => sel[k]).map((k) => [k, clone(r[k])])); };
  const findFirst = jest.fn(async ({ where, select }: Row) => {
    findFirstArgs.push({ where: clone(where), select: { ...(select ?? {}) } });
    const r = rows.find((x) => x.id === where.id && x.guardianSub === where.guardianSub && (where.deletedAt === null ? x.deletedAt === null : true));
    return r ? project(r, select) : null;
  });
  const findMany = jest.fn(async ({ where, select }: Row) => {
    findManyArgs.push({ where: clone(where), select: { ...(select ?? {}) } });
    const ids: string[] = where?.id?.in ?? [];
    return rows.filter((x) => x.guardianSub === where?.guardianSub && (where?.deletedAt === null ? x.deletedAt === null : true) && ids.includes(x.id)).map((x) => project(x, select));
  });
  return { db: { findFirst, findMany } as never, findFirst, findMany, findFirstArgs, findManyArgs };
}

function harness(rows: Row[] = [makeRow()]) {
  const d = makeDb(rows);
  const outbox = { register: jest.fn(), enqueue: jest.fn() };
  const prisma = { dependant: d.db } as never;
  const consentSvc = new ConsentService(d.db as never, outbox as never);
  const patients = new PatientService(prisma, {} as never, {} as never, outbox as never, {} as never, consentSvc as never, undefined);
  const registry = new PortRegistry();
  new SharedPortHandlers(registry, patients, {} as never, {} as never, {} as never, undefined, prisma).onModuleInit();
  const transport = { call: jest.fn(async () => { throw new Error('remote transport must not be called in local mode'); }) };
  const clients = new PortClients(registry, new MemoryPortStateStore(), transport as never, undefined, undefined);
  return { ...d, patients, registry, clients, transport };
}

describe('Q-718 dependant authority: leaf registration and public barrel', () => {
  it('declares three additive read ops on patient-identity, keeps sibling ops and port count unchanged', () => {
    const ops: Row = (PORT_DEFS['patient-identity'] as any).ops;
    for (const op of ['dependantAuthority', 'dependantLabels', 'dependantBookingIdentity']) {
      expect(ops[op]).toEqual({ mutating: false, timeoutMs: 3000 });
      expect(ops[op].durable).toBeFalsy();
    }
    expect(ops.guardianFacts).toEqual({ mutating: false, timeoutMs: 3000 });
    expect(ops.guardianSummary).toEqual({ mutating: false, timeoutMs: 3000 });
    expect(ops.dependantsLive).toEqual({ mutating: false, timeoutMs: 5000 });
    expect(ops.guardianDependantIds).toEqual({ mutating: false, timeoutMs: 4000 });
    expect(ops.effectiveConsent).toEqual({ mutating: false, timeoutMs: 3000 });
    expect(PORT_NAMES).toHaveLength(Object.keys(PORT_DEFS).length);
    expect(PORT_DEFS['patient-identity'].callee).toBe('SHARED');
    expect(DEPENDANT_LABELS_MAX).toBe(100);
  });

  it('registers own files in own.json and exports the contract from patient-public', () => {
    const own = JSON.parse(readFileSync(join(process.cwd(), 'own.json'), 'utf8'));
    expect(own.files).toContain('patient/dependant-authority-ops.ts');
    expect(own.files).toContain('service-ports/patient-dependant-authority-op.unit.spec.ts');
    const pub = patientPublic as unknown as Row;
    expect(pub.dependantAuthority).toBe(dependantAuthority);
    expect(pub.dependantLabels).toBe(dependantLabels);
    expect(pub.dependantBookingIdentity).toBe(dependantBookingIdentity);
    expect(pub.DEPENDANT_LABELS_MAX).toBe(DEPENDANT_LABELS_MAX);
  });
});

describe('Q-718 dependantAuthority: derived status and reason codes (no raw DOB-derived date)', () => {
  it('verified live guardian: GUARDIAN_ACTIVE with VIEW/BOOK/PAY/RESHARE and no date/evidence/name field in the answer', async () => {
    const d = makeDb([makeRow()]);
    const a = await dependantAuthority(d.db, { sub: SUB, dependantId: DID }, NOW);
    expect(a).toEqual({ dependantId: DID, authority: 'GUARDIAN_ACTIVE', verified: true, permissions: { view: true, book: true, pay: true, reshare: true }, reasonCodes: ['VERIFIED_GUARDIAN'] });
    expect(Object.keys(a).sort()).toEqual(['authority', 'dependantId', 'permissions', 'reasonCodes', 'verified']);
    expect(JSON.stringify(a)).not.toContain(CANARY);
    expect(JSON.stringify(a)).not.toContain('2027-01-01');
    expect(JSON.stringify(a)).not.toContain('2015-06-01');
    expect(d.findFirstArgs[0].where).toEqual({ id: DID, guardianSub: SUB, deletedAt: null });
    expect(Object.keys(d.findFirstArgs[0].select).sort()).toEqual(['dateOfBirth', 'deletedAt', 'evidence', 'expiresAt', 'guardianSub', 'id']);
    expect(d.findFirstArgs[0].select).not.toHaveProperty('nameEn');
    expect(d.findFirstArgs[0].select).not.toHaveProperty('nationalIdEnc');
  });

  it('live guardian without evidence: GUARDIAN_UNVERIFIED = VIEW only, never BOOK/PAY/RESHARE', async () => {
    for (const evidence of [null, undefined, '', '   ']) {
      const d = makeDb([makeRow({ evidence })]);
      const a = await dependantAuthority(d.db, { sub: SUB, dependantId: DID }, NOW);
      expect(a).toMatchObject({ authority: 'GUARDIAN_UNVERIFIED', verified: false, permissions: { view: true, book: false, pay: false, reshare: false }, reasonCodes: ['EVIDENCE_MISSING'] });
    }
  });

  it('expiry ends authority at the instant: expiresAt == now is expired, 1 ms in the future is active; DOB+18y fallback when expiresAt is null', async () => {
    const at = await dependantAuthority(makeDb([makeRow({ expiresAt: new Date(NOW.getTime()) })]).db, { sub: SUB, dependantId: DID }, NOW);
    expect(at).toMatchObject({ authority: 'GUARDIAN_EXPIRED', permissions: { view: false, book: false, pay: false, reshare: false }, reasonCodes: ['GUARDIAN_ACCESS_EXPIRED'] });
    const fut = await dependantAuthority(makeDb([makeRow({ expiresAt: new Date(NOW.getTime() + 1) })]).db, { sub: SUB, dependantId: DID }, NOW);
    expect(fut).toMatchObject({ authority: 'GUARDIAN_ACTIVE', verified: true });
    // no recorded expiresAt: the 18th birthday is the boundary (dateOfBirth 2008-06-01 -> 2026-06-01 already passed; 2008-12-30 12:00:00.001Z -> boundary 2026-12-30T12:00:00.001Z is future)
    const past = await dependantAuthority(makeDb([makeRow({ expiresAt: null, dateOfBirth: new Date('2008-06-01T00:00:00.000Z') })]).db, { sub: SUB, dependantId: DID }, NOW);
    expect(past).toMatchObject({ authority: 'GUARDIAN_EXPIRED', reasonCodes: ['GUARDIAN_ACCESS_EXPIRED'] });
    const young = await dependantAuthority(makeDb([makeRow({ expiresAt: null, dateOfBirth: new Date('2008-12-30T12:00:00.001Z') })]).db, { sub: SUB, dependantId: DID }, NOW);
    expect(young).toMatchObject({ authority: 'GUARDIAN_ACTIVE' });
  });

  it('cannot prove majority (no expiresAt and unusable DOB) fails closed as expired — never an active guardian', async () => {
    const d = makeDb([makeRow({ expiresAt: null, dateOfBirth: null })]);
    const a = await dependantAuthority(d.db, { sub: SUB, dependantId: DID }, NOW);
    expect(a).toMatchObject({ authority: 'GUARDIAN_EXPIRED', permissions: { view: false, book: false, pay: false, reshare: false }, reasonCodes: ['GUARDIAN_ACCESS_EXPIRED'] });
  });

  it('unknown, other guardian, soft-deleted and malformed rows give one indistinguishable NOT_GUARDIAN answer with zero permissions', async () => {
    const cases: Row[][] = [
      [],
      [makeRow({ guardianSub: OTHER })],
      [makeRow({ deletedAt: new Date('2026-12-29T00:00:00.000Z') })],
      [makeRow({ id: 'dep_synth_q718_other' })],
    ];
    const answers = [];
    for (const rows of cases) {
      const d = makeDb(rows);
      const a = await dependantAuthority(d.db, { sub: SUB, dependantId: DID }, NOW);
      expect(a).toEqual({ dependantId: DID, authority: 'NOT_GUARDIAN', verified: false, permissions: { view: false, book: false, pay: false, reshare: false }, reasonCodes: ['NOT_GUARDIAN'] });
      answers.push(JSON.stringify(a));
    }
    expect(new Set(answers).size).toBe(1);
  });

  it('closed input validation refuses with 400 INVALID_INPUT before any lookup and echoes nothing', async () => {
    const d = makeDb([makeRow()]);
    const bad: unknown[] = [null, undefined, 1, 'x', [], {}, { sub: SUB }, { dependantId: DID }, { sub: SUB, dependantId: DID, extra: 1 }, { sub: '', dependantId: DID }, { sub: '   ', dependantId: DID }, { sub: 's'.repeat(201), dependantId: DID }, { sub: SUB, dependantId: 'bad id' }, { sub: SUB, dependantId: 'x'.repeat(129) }, { sub: SUB, dependantId: 7 }, { sub: 'x'.repeat(30), dependantId: `bad ${CANARY}` }];
    for (const b of bad) {
      const r = await refusal(() => dependantAuthority(d.db, b as never, NOW));
      expect(r.status).toBe(400); expect(r.code).toBe('INVALID_INPUT'); expect(r.msg).not.toContain(CANARY);
    }
    expect(d.findFirst).not.toHaveBeenCalled();
    const throwing = { get sub(): never { throw new Error(CANARY); }, dependantId: DID };
    const r = await refusal(() => dependantAuthority(d.db, throwing as never, NOW));
    expect(r.code).toBe('INVALID_INPUT'); expect(r.msg).not.toContain(CANARY);
  });

  it('source failure rejects (never an empty or allow answer): fail closed', async () => {
    const d = makeDb([makeRow()]);
    d.findFirst.mockRejectedValueOnce(new Error(`${CANARY} db down`));
    const r = await refusal(() => dependantAuthority(d.db, { sub: SUB, dependantId: DID }, NOW));
    expect(String(r.msg)).not.toContain(CANARY);
    expect(r.e).toBeInstanceOf(Error);
  });
});

describe('Q-718 dependantLabels: authorised minor-name presentation', () => {
  const ids = async (rows: Row[], input: unknown) => (await dependantLabels(makeDb(rows).db, input as never, NOW)) as DependantLabelsAnswer;

  it('presents one resolved name (locale fallback) and relationship for a live guardian link, in input order, and never DOB/expiry/evidence', async () => {
    const rows = [
      makeRow({ id: 'dep_b', nameEn: 'Second Minor', nameAr: 'الثاني', relationship: 'CHILD' }),
      makeRow({ id: 'dep_a', nameEn: 'First Minor', nameAr: 'الأول', relationship: 'PARENT' }),
    ];
    const d = makeDb(rows);
    const a = await dependantLabels(d.db, { sub: SUB, ids: ['dep_a', 'dep_b'] }, NOW) as DependantLabelsAnswer;
    expect(a).toEqual({ items: [{ id: 'dep_a', name: 'First Minor', relationship: 'PARENT' }, { id: 'dep_b', name: 'Second Minor', relationship: 'CHILD' }] });
    expect(Object.keys(a.items[0]!).sort()).toEqual(['id', 'name', 'relationship']);
    const json = JSON.stringify(a);
    expect(json).not.toContain('2015-06-01'); expect(json).not.toContain('2027-01-01'); expect(json).not.toContain('birth-cert'); expect(json).not.toContain(CANARY);
    expect(Object.keys(d.findManyArgs[0].select).sort()).toEqual(['dateOfBirth', 'deletedAt', 'evidence', 'expiresAt', 'guardianSub', 'id', 'nameAr', 'nameEn', 'relationship']);
    expect(d.findManyArgs[0].where).toEqual({ guardianSub: SUB, deletedAt: null, id: { in: ['dep_a', 'dep_b'] } });
    const ar = await dependantLabels(makeDb([makeRow({ id: 'dep_a', nameEn: 'First Minor', nameAr: 'الأول' })]).db, { sub: SUB, ids: ['dep_a'], locale: 'ar' }, NOW) as DependantLabelsAnswer;
    expect(ar.items).toEqual([{ id: 'dep_a', name: 'الأول', relationship: 'CHILD' }]);
    const fb = await dependantLabels(makeDb([makeRow({ id: 'dep_a', nameEn: 'First Minor', nameAr: null })]).db, { sub: SUB, ids: ['dep_a'], locale: 'ar' }, NOW) as DependantLabelsAnswer;
    expect(fb.items).toEqual([{ id: 'dep_a', name: 'First Minor', relationship: 'CHILD' }]);
  });

  it('omits expired, soft-deleted, other-guardian and unknown ids (no oracle); empty result is an empty list; duplicates are refused', async () => {
    const rows = [
      makeRow({ id: 'live', nameEn: 'Live' }),
      makeRow({ id: 'exp', nameEn: 'Expired', expiresAt: EXP_PAST }),
      makeRow({ id: 'del', nameEn: 'Deleted', deletedAt: new Date('2026-12-29T00:00:00.000Z') }),
      makeRow({ id: 'other', nameEn: 'Other', guardianSub: OTHER }),
    ];
    const a = await ids(rows, { sub: SUB, ids: ['live', 'exp', 'del', 'other', 'unknown'] });
    expect(a).toEqual({ items: [{ id: 'live', name: 'Live', relationship: 'CHILD' }] });
    expect(await ids(rows, { sub: SUB, ids: ['unknown'] })).toEqual({ items: [] });
    expect(await ids(rows, { sub: SUB, ids: ['exp'] })).toEqual({ items: [] });
    // names are missing/blank -> the row is skipped, never an id-only or placeholder name
    expect(await ids([makeRow({ id: 'noname', nameEn: '', nameAr: null })], { sub: SUB, ids: ['noname'] })).toEqual({ items: [] });
  });

  it('closed input: ids 1..100 safe ids, locale en|ar only, unknown keys refused 400 before any read', async () => {
    const d = makeDb([makeRow()]);
    const bad: unknown[] = [null, {}, { sub: SUB }, { sub: SUB, ids: [] }, { sub: SUB, ids: ['ok'], locale: 'fr' }, { sub: SUB, ids: ['ok'], locale: 1 }, { sub: SUB, ids: ['bad id'] }, { sub: SUB, ids: ['ok', 'ok', 'x'] }, { sub: SUB, ids: ['x'.repeat(129)] }, { sub: SUB, ids: 'ok' }, { sub: SUB, ids: Array.from({ length: 101 }, (_, i) => `id${i}`) }, { sub: SUB, ids: ['ok'], extra: 1 }, { sub: '', ids: ['ok'] }, { sub: SUB, ids: [7] }];
    // note: ['ok','ok','x'] has a duplicate -> refused as INVALID_INPUT (duplicates are not silently deduped)
    for (const b of bad) {
      const r = await refusal(() => dependantLabels(d.db, b as never, NOW));
      expect(r.status).toBe(400); expect(r.code).toBe('INVALID_INPUT'); expect(r.msg).not.toContain(CANARY);
    }
    expect(d.findMany).not.toHaveBeenCalled();
  });

  it('Q-718 IR B1: a non-array ids with a large declared length is refused before any element is read or copied', async () => {
    const d = makeDb([makeRow()]);
    let indexReads = 0;
    const nonArray = new Proxy({ length: 250_000 } as Record<string, unknown>, {
      get(target, prop) {
        if (prop === 'length') return 250_000;
        if (typeof prop === 'string' && /^[0-9]+$/.test(prop)) { indexReads += 1; return 'x'; }
        return (target as any)[prop];
      },
    });
    const r = await refusal(() => dependantLabels(d.db, { sub: SUB, ids: nonArray as never }, NOW));
    expect(r.status).toBe(400);
    expect(r.code).toBe('INVALID_INPUT');
    expect(indexReads).toBe(0);
    // a plain array-like of small length is refused as a non-array too, without copying it
    let smallReads = 0;
    const smallLike = new Proxy({ 0: 'ok', 1: 'ok', length: 2 } as Record<string, unknown>, {
      get(target, prop) { if (typeof prop === 'string' && /^[0-9]+$/.test(prop)) smallReads += 1; return (target as any)[prop]; },
    });
    const r2 = await refusal(() => dependantLabels(d.db, { sub: SUB, ids: smallLike as never }, NOW));
    expect(r2.status).toBe(400);
    expect(r2.code).toBe('INVALID_INPUT');
    expect(smallReads).toBe(0);
    expect(d.findMany).not.toHaveBeenCalled();
  });

  it('Q-718 IR non-blocking: owner-side re-checks ignore a wrong-guardian or soft-deleted row returned by a delegate that does not apply where', async () => {
    const rows = [
      makeRow({ id: 'ok' }),
      makeRow({ id: 'wrong', guardianSub: OTHER }),
      makeRow({ id: 'del', deletedAt: new Date('2026-12-29T00:00:00.000Z') }),
    ];
    const delegate = {
      findFirst: jest.fn(async ({ where }: Row) => rows.find((r) => r.id === where.id) ?? null),
      findMany: jest.fn(async () => rows.map((r) => ({ ...r }))),
    } as never;
    const a = await dependantLabels(delegate, { sub: SUB, ids: ['ok', 'wrong', 'del'] }, NOW) as DependantLabelsAnswer;
    expect(a).toEqual({ items: [{ id: 'ok', name: 'Synthetic Minor', relationship: 'CHILD' }] });
    const wrong = await dependantAuthority(delegate, { sub: SUB, dependantId: 'wrong' }, NOW) as DependantAuthorityAnswer;
    expect(wrong.authority).toBe('NOT_GUARDIAN');
    expect(wrong.permissions).toEqual({ view: false, book: false, pay: false, reshare: false });
    const del = await dependantAuthority(delegate, { sub: SUB, dependantId: 'del' }, NOW) as DependantAuthorityAnswer;
    expect(del.authority).toBe('NOT_GUARDIAN');
  });

  it('accepts exactly 100 ids and fails on 101; source failure rejects', async () => {
    const rows = Array.from({ length: 100 }, (_, i) => makeRow({ id: `id${i}`, nameEn: `Name ${i}` }));
    const d = makeDb(rows);
    const a = await dependantLabels(d.db, { sub: SUB, ids: rows.map((r) => r.id) }, NOW) as DependantLabelsAnswer;
    expect(a.items).toHaveLength(100);
    const r = await refusal(() => dependantLabels(d.db, { sub: SUB, ids: [...rows.map((x) => x.id), 'id100'] }, NOW));
    expect(r.code).toBe('INVALID_INPUT');
    const d2 = makeDb(rows); d2.findMany.mockRejectedValueOnce(new Error(`${CANARY} db down`));
    const r2 = await refusal(() => dependantLabels(d2.db, { sub: SUB, ids: ['id0'] }, NOW));
    expect(String(r2.msg)).not.toContain(CANARY);
  });
});

describe('Q-718 dependantBookingIdentity: owner-computed minimum projection for a minor booking', () => {
  const call = async (rows: Row[], input: unknown) => (await dependantBookingIdentity(makeDb(rows).db, input as never, NOW)) as DependantBookingIdentityAnswer;

  it('active verified guardian gets fullName + gender only; no DOB/expiry/evidence/relationship field in the answer', async () => {
    const d = makeDb([makeRow({ nameEn: 'Synthetic Minor', gender: 'FEMALE' })]);
    const a = await dependantBookingIdentity(d.db, { sub: SUB, dependantId: DID }, NOW) as DependantBookingIdentityAnswer;
    expect(a).toEqual({ available: true, dependantId: DID, fullName: 'Synthetic Minor', gender: 'FEMALE', reasonCodes: ['VERIFIED_GUARDIAN'] });
    expect(Object.keys(a).sort()).toEqual(['available', 'dependantId', 'fullName', 'gender', 'reasonCodes']);
    const json = JSON.stringify(a);
    expect(json).not.toContain('2015-06-01'); expect(json).not.toContain('2027-01-01'); expect(json).not.toContain('birth-cert'); expect(json).not.toContain(CANARY);
    expect(Object.keys(d.findFirstArgs[0].select).sort()).toEqual(['dateOfBirth', 'deletedAt', 'evidence', 'expiresAt', 'gender', 'guardianSub', 'id', 'nameAr', 'nameEn']);
  });

  it('unverified, expired, unknown, other-guardian and deleted rows all answer the same fail-closed unavailable projection', async () => {
    const rowsCases: Row[][] = [
      [makeRow({ evidence: null })],
      [makeRow({ expiresAt: EXP_PAST })],
      [],
      [makeRow({ guardianSub: OTHER })],
      [makeRow({ deletedAt: new Date('2026-12-29T00:00:00.000Z') })],
    ];
    const outs: string[] = [];
    for (const rows of rowsCases) {
      const a = await call(rows, { sub: SUB, dependantId: DID });
      expect(a).toEqual({ available: false, dependantId: DID, reasonCodes: ['AUTHORITY_NOT_ACTIVE'] });
      expect(a).not.toHaveProperty('fullName'); expect(a).not.toHaveProperty('gender');
      outs.push(JSON.stringify(a));
    }
    expect(new Set(outs).size).toBe(1);
  });

  it('active guardian with no usable name or unusable gender (incl. null, absent, blank) fails closed as MINIMUM_PROJECTION_UNAVAILABLE (never a partial projection)', async () => {
    for (const over of [{ nameEn: '', nameAr: null }, { nameEn: '   ', nameAr: '' }, { gender: 7 }, { gender: 'x'.repeat(40) }, { gender: null }, { gender: undefined }, { gender: '   ' }]) {
      const a = await call([makeRow(over)], { sub: SUB, dependantId: DID });
      expect(a).toEqual({ available: false, dependantId: DID, reasonCodes: ['MINIMUM_PROJECTION_UNAVAILABLE'] });
    }
  });

  it('uses nameAr when nameEn is empty; gender null is NOT a partial booking identity (B1: unavailable)', async () => {
    const a = await call([makeRow({ nameEn: '   ', nameAr: 'قاصر', gender: 'FEMALE' })], { sub: SUB, dependantId: DID });
    expect(a).toEqual({ available: true, dependantId: DID, fullName: 'قاصر', gender: 'FEMALE', reasonCodes: ['VERIFIED_GUARDIAN'] });
    const nullGender = await call([makeRow({ nameEn: 'Synthetic Minor', gender: null })], { sub: SUB, dependantId: DID });
    expect(nullGender).toEqual({ available: false, dependantId: DID, reasonCodes: ['MINIMUM_PROJECTION_UNAVAILABLE'] });
  });

  it('invalid input refused 400 before any read; source failure rejects', async () => {
    const d = makeDb([makeRow()]);
    for (const b of [null, {}, { sub: SUB }, { sub: SUB, dependantId: DID, extra: 1 }, { sub: SUB, dependantId: 'bad id' }, { sub: '', dependantId: DID }]) {
      const r = await refusal(() => dependantBookingIdentity(d.db, b as never, NOW));
      expect(r.status).toBe(400); expect(r.code).toBe('INVALID_INPUT');
    }
    expect(d.findFirst).not.toHaveBeenCalled();
    const d2 = makeDb([makeRow()]); d2.findFirst.mockRejectedValueOnce(new Error(CANARY));
    const r2 = await refusal(() => dependantBookingIdentity(d2.db, { sub: SUB, dependantId: DID }, NOW));
    expect(String(r2.msg)).not.toContain(CANARY);
  });
});

describe('Q-718 B2 regression: hostile getters / Proxies map to fixed 400/503 codes, never raw errors', () => {
  it('labels ids length getter throwing and revoked Proxy inputs refuse 400 INVALID_INPUT with no raw message', async () => {
    const d = makeDb([makeRow()]);
    const badIds = new Proxy([], { get(t, p) { if (p === 'length') throw new Error(`${CANARY} length`); return (t as any)[p]; } });
    const r1 = await refusal(() => dependantLabels(d.db, { sub: SUB, get ids() { return badIds; } } as never, NOW));
    expect(r1.status).toBe(400); expect(r1.code).toBe('INVALID_INPUT'); expect(r1.msg).not.toContain(CANARY); expect(r1.msg).not.toContain('length');
    const revoked = Proxy.revocable({ sub: SUB, dependantId: DID }, {}); revoked.revoke();
    const r2 = await refusal(() => dependantAuthority(d.db, revoked.proxy as never, NOW));
    expect(r2.status).toBe(400); expect(r2.code).toBe('INVALID_INPUT'); expect(r2.msg).not.toContain('revoked'); expect(r2.msg).not.toContain('Proxy');
    const r3 = await refusal(() => dependantLabels(d.db, revoked.proxy as never, NOW));
    expect(r3.status).toBe(400); expect(r3.code).toBe('INVALID_INPUT');
    expect(d.findFirst).not.toHaveBeenCalled(); expect(d.findMany).not.toHaveBeenCalled();
  });

  it('a row getter throwing after the source resolves maps to fixed 503 DEPENDANT_OWNER_READ_UNAVAILABLE with no cause/canary (authority, labels, booking)', async () => {
    const base = makeRow();
    const proxyWithThrow = (field: string) => new Proxy(base, { get(t, k) { if (k === field) throw new Error(`${CANARY} row ${field}`); return (t as any)[k]; } });
    const d1 = makeDb([]); d1.findFirst.mockResolvedValueOnce(proxyWithThrow('evidence'));
    const r1 = await refusal(() => dependantAuthority(d1.db, { sub: SUB, dependantId: DID }, NOW));
    expect(r1.status).toBe(503); expect(r1.code).toBe('DEPENDANT_OWNER_READ_UNAVAILABLE'); expect(r1.msg).not.toContain(CANARY);
    const d2 = makeDb([]); d2.findFirst.mockResolvedValueOnce(proxyWithThrow('evidence'));
    const r2 = await refusal(() => dependantBookingIdentity(d2.db, { sub: SUB, dependantId: DID }, NOW));
    expect(r2.status).toBe(503); expect(r2.code).toBe('DEPENDANT_OWNER_READ_UNAVAILABLE'); expect(r2.msg).not.toContain(CANARY);
    const d3 = makeDb([]); d3.findMany.mockResolvedValueOnce([proxyWithThrow('nameEn')]);
    const r3 = await refusal(() => dependantLabels(d3.db, { sub: SUB, ids: [DID] }, NOW));
    expect(r3.status).toBe(503); expect(r3.code).toBe('DEPENDANT_OWNER_READ_UNAVAILABLE'); expect(r3.msg).not.toContain(CANARY);
  });
});

describe('Q-718 dependant authority: LOCAL dispatch and signed HTTP REMOTE roundtrip', () => {
  const SECRET = randomBytes(32).toString('hex');
  const ENV_KEYS = ['SEPARATION_PORT_SECRET', 'SEPARATION_PORT_PATIENT_IDENTITY_SERVE', 'SEPARATION_PORT_PATIENT_IDENTITY_REMOTE', 'SEPARATION_PEER_SHARED_URL', 'SEPARATION_PORT_CALLER', 'KIORLY_PORT_TRANSPORT'];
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
  afterEach(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  it('LOCAL PortClients dispatch answers all three ops from the registered owner methods', async () => {
    delete process.env.SEPARATION_PORT_PATIENT_IDENTITY_REMOTE;
    const h = harness([makeRow()]);
    const call = (op: string, i: unknown) => h.clients.call('patient-identity', op, i);
    expect(await call('dependantAuthority', { sub: SUB, dependantId: DID })).toMatchObject({ authority: 'GUARDIAN_ACTIVE', verified: true });
    expect(await call('dependantLabels', { sub: SUB, ids: [DID] })).toEqual({ items: [{ id: DID, name: 'Synthetic Minor', relationship: 'CHILD' }] });
    expect(await call('dependantBookingIdentity', { sub: SUB, dependantId: DID })).toMatchObject({ available: true, fullName: 'Synthetic Minor', gender: 'FEMALE' });
    expect(h.findMany).toHaveBeenCalledTimes(1);
    expect(h.findFirst).toHaveBeenCalledTimes(2);
    const bad = await refusal(() => call('dependantAuthority', { sub: SUB, dependantId: 'bad id' }));
    expect(bad.code).toBe('INVALID_INPUT'); expect(bad.status).toBe(400);
  });

  it('REMOTE signed HTTP roundtrip serves the three ops and refuses a 400 owner code', async () => {
    const h = harness([makeRow()]);
    const ctl = new PortServerController(h.registry, new MemoryPortStateStore());
    const seen: string[] = [];
    const fetchImpl = (async (url: string, init: any) => {
      const parts = new URL(String(url)).pathname.split('/'); const [, port, op] = parts.slice(4);
      seen.push(`${port}.${op}`);
      const raw = String(init.body ?? '');
      let status = 0; let out: unknown; const resHeaders: Record<string, string> = {};
      const res: any = { status(n: number) { status = n; return res; }, json(b: unknown) { out = b; return res; }, setHeader(k: string, v: string) { resHeaders[k.toLowerCase()] = v; } };
      const headers = Object.fromEntries(Object.entries(init.headers as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
      await ctl.handle(port, op, { rawBody: Buffer.from(raw), headers, body: JSON.parse(raw || '{}') }, res);
      return { status, text: async () => JSON.stringify(out ?? null), headers: { get: (k: string) => resHeaders[k.toLowerCase()] ?? null } };
    }) as unknown as typeof fetch;
    const env = { ...process.env };
    const transport = new HttpPortTransport({ env, fetchImpl, retries: 0, retryBudget: false });
    const clients = new PortClients(h.registry, new MemoryPortStateStore(), transport); clients.env = env;
    expect(await clients.call('patient-identity', 'dependantAuthority', { sub: SUB, dependantId: DID })).toMatchObject({ authority: 'GUARDIAN_ACTIVE' });
    expect(await clients.call('patient-identity', 'dependantLabels', { sub: SUB, ids: [DID] })).toEqual({ items: [{ id: DID, name: 'Synthetic Minor', relationship: 'CHILD' }] });
    expect(await clients.call('patient-identity', 'dependantBookingIdentity', { sub: SUB, dependantId: DID })).toMatchObject({ available: true });
    const bad = await refusal(() => clients.call('patient-identity', 'dependantAuthority', { sub: SUB }));
    expect(bad.e).toBeInstanceOf(PortError); expect(bad.code).toBe('INVALID_INPUT'); expect(bad.status).toBe(400);
    expect(seen).toEqual(['patient-identity.dependantAuthority', 'patient-identity.dependantLabels', 'patient-identity.dependantBookingIdentity', 'patient-identity.dependantAuthority']);
  });
});
