/**
 * Q-706: additive `patient-identity.consentChanges` owner consent change-feed read op. Pure leaf contract
 * (`createConsentChangeFeedReadPort`, `parseConsentChangesInput`, `parseConsentChangesAnswer`, `CONSENT_CHANGES_PORT`,
 * `CONSENT_CHANGES_MAX_LIMIT`), owner `PatientService.consentChangesRead` over mock Prisma delegates, `SharedPortHandlers`
 * LOCAL dispatch and signed HTTP REMOTE roundtrip over `PortServerController`. Synthetic rows only; no DB, no real network,
 * no flag value change, no schema/migration change. `effectiveConsent` and `consentState` stay untouched. This row does NOT
 * enable automation `CONSENT_CHANGED`.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PORT_DEFS, PORT_NAMES } from '../common/ports/port-definitions';
import { ConsentService } from '../patient/consent/consent.service';
import { PatientService } from '../patient/patient.service';
import * as patientPublic from '../patient/patient-public';
import { CONSENT_ERROR_CODES, ConsentPortError } from '../patient/consent/consent-port';
import {
  CONSENT_CHANGES_ANSWER_FIELDS, CONSENT_CHANGES_DEFAULT_LIMIT, CONSENT_CHANGES_MAX_LIMIT, CONSENT_CHANGES_PORT,
  CONSENT_CHANGE_ROW_FIELDS, createConsentChangeFeedReadPort, parseConsentChangesAnswer, parseConsentChangesInput,
  type ConsentChangeSource, type ConsentChangesAnswer, type ConsentChangesInput,
} from '../patient/consent/consent-change-feed';
import { HttpPortTransport } from './http-port-transport';
import { PortClients } from './port-clients';
import { PortError } from './port-contract';
import { PortRegistry } from './port-registry';
import { PortServerController } from './port-server';
import { MemoryPortStateStore } from './port-state-store';
import { SharedPortHandlers } from './shared-port-handlers';

type Row = Record<string, any>;
const OP = 'consentChanges';
const CANARY = 'CANARY-PII-Q706-DO-NOT-ECHO-5519';
const T1 = '2026-12-30T10:00:00.000Z';
const T2 = '2026-12-30T10:01:00.000Z';
const T3 = '2026-12-30T10:02:00.000Z';
const PROFILE = { sub: 'sub-synth-q706-a', preferredLocale: 'en', nameEn: 'Synthetic Name', phone: '+200000000000' };

const clone = <T,>(v: T): T => (v instanceof Date ? new Date(v.getTime()) as unknown as T : v);

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  if (Array.isArray(where.OR)) return where.OR.some((w: Row) => matches(row, w));
  for (const [k, cond] of Object.entries(where)) {
    if (k === 'OR') continue;
    const v = row[k];
    if (cond && typeof cond === 'object' && !(cond instanceof Date)) {
      if ('gt' in cond) {
        const c = cond.gt;
        if (v instanceof Date && c instanceof Date) { if (!(v.getTime() > c.getTime())) return false; }
        else if (!(v > c)) return false;
      } else return false;
    } else {
      if (v instanceof Date || cond instanceof Date) { if (!(v instanceof Date && cond instanceof Date) || v.getTime() !== cond.getTime()) return false; }
      else if (v !== cond) return false;
    }
  }
  return true;
}

function makeRows(specs: Array<[string, string, boolean, string?]>, sub = 'sub-synth-q706-a', purpose = 'ANALYTICS_MEASUREMENT'): Row[] {
  return specs.map(([id, iso, granted, version], idx) => ({
    id, sub, purpose, granted, createdAt: new Date(iso), version: version === undefined ? 'v1' : version,
    ipHash: `iphash-${idx}`, evidence: `evidence-${CANARY}-${idx}`, source: 'app', channel: 'EMAIL', subRef: `ref-${idx}`,
  }));
}

function makeDb(profiles: Row[], consentRows: Row[]) {
  const dbRows: Row[] = consentRows.map((r) => ({ ...r, createdAt: r.createdAt instanceof Date ? r.createdAt : new Date(r.createdAt) }));
  const findManyArgs: Row[] = [];
  const profileFind = jest.fn(async ({ where }: Row) => profiles.find((p) => p.sub === where.sub) ?? null);
  const cmFindMany = jest.fn(async ({ where, orderBy, take, select }: Row) => {
    findManyArgs.push({ where: where === undefined ? undefined : clone(where), orderBy: clone(orderBy), take, select: { ...(select ?? {}) } });
    const sorted = dbRows.filter((r) => matches(r, where)).sort((a, b) => {
      const ta = new Date(a.createdAt).getTime(), tb = new Date(b.createdAt).getTime();
      if (ta !== tb) return ta - tb;
      return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
    });
    const limited = typeof take === 'number' ? sorted.slice(0, take) : sorted;
    return limited.map((r) => Object.fromEntries(Object.keys(select ?? {}).filter((k) => select[k]).map((k) => [k, clone(r[k])])));
  });
  const prisma = { patientProfile: { findUnique: profileFind }, consentRecord: { findMany: cmFindMany } };
  return { prisma, profileFind, cmFindMany, findManyArgs, dbRows };
}

function harness(profiles: Row[] = [PROFILE], rows: Row[] = []) {
  const db = makeDb(profiles, rows);
  const outbox = { register: jest.fn(), enqueue: jest.fn() };
  const consentSvc = new ConsentService(db.prisma as never, outbox as never);
  const patients = new PatientService(db.prisma as never, {} as never, {} as never, outbox as never, {} as never, consentSvc as never, undefined);
  const registry = new PortRegistry();
  new SharedPortHandlers(registry, patients, {} as never, {} as never, {} as never, undefined, db.prisma as never).onModuleInit();
  const transport = { call: jest.fn(async () => { throw new Error('remote transport must not be called in local mode'); }) };
  const clients = new PortClients(registry, new MemoryPortStateStore(), transport as never, undefined, undefined);
  return { db, patients, registry, clients, transport, outbox };
}

const refusal = async (fn: () => Promise<unknown> | unknown) => {
  try { await fn(); } catch (e) {
    const x = e as any;
    return { e: x, status: x.status ?? x.getStatus?.(), code: x.consentCode ?? x.code ?? x.getResponse?.()?.code, msg: String(x?.message ?? '') };
  }
  throw new Error('expected refusal, call resolved');
};

const refusalSync = (fn: () => unknown) => {
  try { fn(); } catch (e) {
    const x = e as any;
    return { e: x, status: x.status ?? x.getStatus?.(), code: x.consentCode ?? x.code, msg: String(x?.message ?? '') };
  }
  throw new Error('expected refusal, call resolved');
};

const cursorOf = (iso: string, id: string) => ({ createdAt: iso, id });
const input = (over: Row = {}) => ({ limit: 2, ...over });
const sourceOf = (rows: unknown, opts: { onList?: () => Promise<unknown> } = {}) => {
  const listChanges = jest.fn(opts.onList ?? (async () => rows));
  return { source: { listChanges } as unknown as ConsentChangeSource, listChanges };
};

/** Fake owner source that honours the bounded page contract: strictly after `after`, ascending (createdAt, id), at most limit+1 rows. */
const pagedSource = (rows: Row[]) => {
  const sorted = [...rows].sort((a, b) => {
    const ta = new Date(a.createdAt).getTime(), tb = new Date(b.createdAt).getTime();
    if (ta !== tb) return ta - tb;
    return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
  });
  const listChanges = jest.fn(async ({ after, limit }: { after: { createdAt: Date; id: string } | null; limit: number }) => {
    const rest = sorted.filter((r) => {
      if (!after) return true;
      const t = new Date(r.createdAt).getTime(), c = after.createdAt.getTime();
      if (t !== c) return t > c;
      return String(r.id) > after.id;
    });
    return rest.slice(0, limit + 1);
  });
  return { source: { listChanges } as unknown as ConsentChangeSource, listChanges };
};

describe('Q-706 consentChanges: leaf registration and public barrel', () => {
  it('declares the additive op, bounds and registration constant, and leaves sibling consent ops untouched', () => {
    expect(CONSENT_CHANGES_PORT).toEqual({ port: 'patient-identity', op: 'consentChanges', mutating: false, timeoutMs: 3000 });
    expect(CONSENT_CHANGES_MAX_LIMIT).toBe(200);
    expect(CONSENT_CHANGES_DEFAULT_LIMIT).toBe(100);
    expect([...CONSENT_CHANGE_ROW_FIELDS]).toEqual(['id', 'sub', 'purpose', 'granted', 'version', 'at']);
    expect([...CONSENT_CHANGES_ANSWER_FIELDS]).toEqual(['items', 'nextCursor', 'hasMore']);
    const ops: Row = (PORT_DEFS['patient-identity'] as any).ops;
    expect(ops[OP]).toEqual({ mutating: false, timeoutMs: CONSENT_CHANGES_PORT.timeoutMs });
    expect(ops[OP].durable).toBeFalsy();
    expect(ops.effectiveConsent).toEqual({ mutating: false, timeoutMs: 3000 });
    expect(ops.consentState).toEqual({ mutating: false, timeoutMs: 3000 });
    expect(ops.consentCheck).toEqual({ mutating: false, timeoutMs: 3000 });
    expect(PORT_NAMES).toHaveLength(Object.keys(PORT_DEFS).length);
    expect(PORT_DEFS['patient-identity'].callee).toBe('SHARED');
  });

  it('registers own files in own.json and exports the contract from patient-public', () => {
    const own = JSON.parse(readFileSync(join(process.cwd(), 'own.json'), 'utf8'));
    expect(own.files).toContain('patient/consent/consent-change-feed.ts');
    expect(own.files).toContain('service-ports/patient-consent-change-feed-op.unit.spec.ts');
    const pub = patientPublic as unknown as Row;
    expect(pub.CONSENT_CHANGES_PORT).toBe(CONSENT_CHANGES_PORT);
    expect(pub.CONSENT_CHANGES_MAX_LIMIT).toBe(CONSENT_CHANGES_MAX_LIMIT);
    expect(pub.parseConsentChangesInput).toBe(parseConsentChangesInput);
    expect(pub.parseConsentChangesAnswer).toBe(parseConsentChangesAnswer);
    expect(pub.createConsentChangeFeedReadPort).toBe(createConsentChangeFeedReadPort);
  });
});

describe('Q-706 consentChanges: bounded watermark-paged pure port', () => {
  const tieRows = () => [
    { id: 'r1', sub: 's1', purpose: 'ANALYTICS_MEASUREMENT', granted: true, version: 'v1', createdAt: T1 },
    { id: 'r2b', sub: 's2', purpose: 'MARKETING_EMAIL', granted: false, version: null, createdAt: T2 },
    { id: 'r2a', sub: 's3', purpose: 'ANALYTICS_MEASUREMENT', granted: true, createdAt: T2 },
    { id: 'r3', sub: 's4', purpose: 'ANALYTICS_MEASUREMENT', granted: false, version: 'v3', createdAt: T3 },
  ];

  it('page 1 from the start reads at most limit+1 rows, returns order (createdAt asc, id asc), hasMore and nextCursor at the tie boundary', async () => {
    const { source, listChanges } = pagedSource(tieRows());
    const p = createConsentChangeFeedReadPort(source);
    const a = await p.consentChanges(input({ limit: 2 }));
    expect(listChanges).toHaveBeenCalledTimes(1);
    expect((listChanges.mock.calls as unknown as Row[][])[0]![0]).toEqual({ after: null, limit: 2 });
    expect(a).toEqual({
      items: [
        { id: 'r1', sub: 's1', purpose: 'ANALYTICS_MEASUREMENT', granted: true, version: 'v1', at: T1 },
        { id: 'r2a', sub: 's3', purpose: 'ANALYTICS_MEASUREMENT', granted: true, version: null, at: T2 },
      ],
      nextCursor: { createdAt: T2, id: 'r2a' },
      hasMore: true,
    });
    expect(parseConsentChangesAnswer(a)).toEqual(a);
  });

  it('page 2 is strictly after the cursor with id tie-break: no duplicate and no skipped row; final page hasMore false', async () => {
    const { source, listChanges } = pagedSource(tieRows());
    const p = createConsentChangeFeedReadPort(source);
    const seen: string[] = [];
    let cursor: { createdAt: string; id: string } | null = null;
    for (let i = 0; i < 5; i += 1) {
      const ans = await p.consentChanges({ cursor, limit: 2 });
      seen.push(...ans.items.map((r) => r.id));
      if (!ans.hasMore) break;
      cursor = ans.nextCursor;
    }
    expect(seen).toEqual(['r1', 'r2a', 'r2b', 'r3']);
    expect((listChanges.mock.calls as unknown as Row[][])[1]![0]).toEqual({ after: { createdAt: new Date(T2), id: 'r2a' }, limit: 2 });
  });

  it('tie-break works in both directions: rows sharing createdAt are ordered by id and a cursor at one tie resumes strictly after it', async () => {
    const rows = [
      { id: 'tie_b', sub: 's', purpose: 'MARKETING_EMAIL', granted: true, createdAt: T1 },
      { id: 'tie_c', sub: 's', purpose: 'MARKETING_EMAIL', granted: false, createdAt: T1 },
      { id: 'tie_a', sub: 's', purpose: 'MARKETING_EMAIL', granted: true, createdAt: T1 },
    ];
    const p = createConsentChangeFeedReadPort(pagedSource(rows).source);
    const all = await p.consentChanges({ limit: 3 });
    expect(all.items.map((r) => r.id)).toEqual(['tie_a', 'tie_b', 'tie_c']);
    expect(all.hasMore).toBe(false);
    const afterA = await p.consentChanges({ cursor: cursorOf(T1, 'tie_a'), limit: 3 });
    expect(afterA.items.map((r) => r.id)).toEqual(['tie_b', 'tie_c']);
    const afterC = await p.consentChanges({ cursor: cursorOf(T1, 'tie_c'), limit: 3 });
    expect(afterC).toEqual({ items: [], nextCursor: null, hasMore: false });
  });

  it('defaults to 100 and accepts 1 and 200; rejects 0, negative, 201, fractional, NaN, Infinity and non-numbers before any source read', async () => {
    const { source, listChanges } = sourceOf([]);
    const p = createConsentChangeFeedReadPort(source);
    await p.consentChanges({});
    await p.consentChanges({ limit: 1 });
    await p.consentChanges({ limit: 200 });
    expect((listChanges.mock.calls as unknown as Row[][]).map((c) => c[0].limit)).toEqual([100, 1, 200]);
    for (const bad of [0, -1, 201, 1.5, NaN, Infinity, '10', true, null, [], {}]) {
      const r = await refusal(() => p.consentChanges({ limit: bad } as unknown as ConsentChangesInput));
      expect(r.e).toBeInstanceOf(ConsentPortError);
      expect(r.status).toBe(400);
      expect(r.code).toBe(CONSENT_ERROR_CODES.INPUT_INVALID);
      expect(r.msg).toBe('Consent read input is not valid');
    }
    expect(listChanges).toHaveBeenCalledTimes(3);
  });

  it('accepts an empty input and a null cursor; rejects unknown keys, bad cursor shapes/canonical ISO/id and hostile inputs without echoing values', async () => {
    const { source, listChanges } = sourceOf([]);
    const p = createConsentChangeFeedReadPort(source);
    await p.consentChanges({});
    await p.consentChanges({ cursor: null });
    expect((listChanges.mock.calls as unknown as Row[][]).map((c) => c[0].after)).toEqual([null, null]);
    const bad: unknown[] = [
      null, undefined, 42, 'x', true, [], [{ createdAt: T1, id: 'r1' }],
      { cursor: cursorOf(T1, 'r1'), extra: true }, { sub: 's' }, { where: { sub: 's' } },
      { cursor: 'r1' }, { cursor: [] }, { cursor: 1 },
      { cursor: { createdAt: T1 } }, { cursor: { id: 'r1' } }, { cursor: { createdAt: T1, id: 'r1', extra: 1 } },
      { cursor: { createdAt: '2026-12-30T10:00:00Z', id: 'r1' } },
      { cursor: { createdAt: '2026-12-30T10:00:00.000+00:00', id: 'r1' } },
      { cursor: { createdAt: '2026-12-30', id: 'r1' } }, { cursor: { createdAt: 'not-a-date', id: 'r1' } },
      { cursor: { createdAt: new Date(T1), id: 'r1' } }, { cursor: { createdAt: T1, id: '' } },
      { cursor: { createdAt: T1, id: 'a b' } }, { cursor: { createdAt: T1, id: 'x'.repeat(129) } }, { cursor: { createdAt: T1, id: 7 } },
    ];
    for (const b of bad) {
      const r = await refusal(() => p.consentChanges(b as ConsentChangesInput));
      expect(r.code).toBe(CONSENT_ERROR_CODES.INPUT_INVALID);
      expect(r.status).toBe(400);
      expect(r.msg).not.toContain(CANARY);
    }
    expect(listChanges).toHaveBeenCalledTimes(2);
    const cmd = parseConsentChangesInput({});
    expect(cmd).toEqual({ cursor: null, limit: 100 });
    expect(refusalSync(() => parseConsentChangesInput({ [CANARY]: 1 })).msg).not.toContain(CANARY);
    const throwing = { get cursor(): never { throw new Error(CANARY); } };
    expect(refusalSync(() => parseConsentChangesInput(throwing)).code).toBe(CONSENT_ERROR_CODES.INPUT_INVALID);
    expect(refusalSync(() => parseConsentChangesInput(new Proxy({}, { ownKeys: () => { throw new Error(CANARY); } }))).code).toBe(CONSENT_ERROR_CODES.INPUT_INVALID);
  });

  it('empty source page is an honest empty answer (no nextCursor, hasMore false)', async () => {
    const p = createConsentChangeFeedReadPort(sourceOf([]).source);
    expect(await p.consentChanges({})).toEqual({ items: [], nextCursor: null, hasMore: false });
  });

  it('exactly limit+1 source rows: returns limit items, hasMore true, and the extra row is delivered by the next page', async () => {
    const rows = [
      { id: 'a', sub: 's', purpose: 'MARKETING_EMAIL', granted: true, createdAt: T1 },
      { id: 'b', sub: 's', purpose: 'MARKETING_EMAIL', granted: true, createdAt: T2 },
      { id: 'c', sub: 's', purpose: 'MARKETING_EMAIL', granted: false, createdAt: T3 },
    ];
    const p = createConsentChangeFeedReadPort(pagedSource(rows).source);
    const one = await p.consentChanges({ limit: 2 });
    expect(one.items.map((r) => r.id)).toEqual(['a', 'b']);
    expect(one.hasMore).toBe(true);
    expect(one.nextCursor).toEqual({ createdAt: T2, id: 'b' });
    const two = await p.consentChanges({ cursor: one.nextCursor, limit: 2 });
    expect(two.items.map((r) => r.id)).toEqual(['c']);
    expect(two.hasMore).toBe(false);
  });

  it('source failures fail closed: typed error is rethrown, any throw/rejection is SOURCE_UNAVAILABLE 503, non-array is ROW_MALFORMED and no cause or canary leaks', async () => {
    const typed = new ConsentPortError(CONSENT_ERROR_CODES.TIMEOUT);
    const r1 = await refusal(() => createConsentChangeFeedReadPort(sourceOf(null, { onList: async () => { throw typed; } }).source).consentChanges({}));
    expect(r1.e).toBe(typed);
    const r2 = await refusal(() => createConsentChangeFeedReadPort(sourceOf(null, { onList: async () => { throw new Error(`${CANARY} db down`); } }).source).consentChanges({}));
    expect(r2.e).toBeInstanceOf(ConsentPortError);
    expect(r2.code).toBe(CONSENT_ERROR_CODES.SOURCE_UNAVAILABLE);
    expect(r2.status).toBe(503);
    expect(r2.msg).not.toContain(CANARY);
    const r3 = await refusal(() => createConsentChangeFeedReadPort(sourceOf({ rows: [] }).source).consentChanges({}));
    expect(r3.code).toBe(CONSENT_ERROR_CODES.ROW_MALFORMED);
    expect(r3.status).toBe(502);
    expect(r3.msg).not.toContain(CANARY);
  });

  it('malformed or out-of-order source rows fail closed as ROW_MALFORMED (no partial page), never as an empty page or NO_ROW-like default', async () => {
    const good = { id: 'r1', sub: 's', purpose: 'ANALYTICS_MEASUREMENT', granted: true, version: 'v1', createdAt: T1 };
    const badRows: unknown[] = [
      null, 'x', [], {}, { ...good, id: '' }, { ...good, id: 'a b' }, { ...good, id: 7 },
      { ...good, sub: '' }, { ...good, sub: 7 }, { ...good, sub: 'x'.repeat(129) },
      { ...good, purpose: 'analytics' }, { ...good, purpose: 'X' }, { ...good, purpose: 7 },
      { ...good, granted: 'true' }, { ...good, granted: 1 }, { ...good, granted: undefined },
      { ...good, version: 7 }, { ...good, version: 'v'.repeat(65) },
      { ...good, createdAt: 'not-a-date' }, { ...good, createdAt: NaN }, { ...good, createdAt: undefined },
      { ...good, id: 'r2', createdAt: T1, __proto__: null, get sub(): never { throw new Error(CANARY); } },
    ];
    for (const bad of badRows) {
      const r = await refusal(() => createConsentChangeFeedReadPort(sourceOf([good, bad]).source).consentChanges({ limit: 5 }));
      expect(r.e).toBeInstanceOf(ConsentPortError);
      expect(r.code).toBe(CONSENT_ERROR_CODES.ROW_MALFORMED);
      expect(r.status).toBe(502);
      expect(r.msg).not.toContain(CANARY);
    }
    const outOfOrder = [
      { ...good, id: 'b', createdAt: T2 }, { ...good, id: 'a', createdAt: T1 },
    ];
    const rOrder = await refusal(() => createConsentChangeFeedReadPort(sourceOf(outOfOrder).source).consentChanges({ limit: 5 }));
    expect(rOrder.code).toBe(CONSENT_ERROR_CODES.ROW_MALFORMED);
    const dup = [{ ...good, id: 'a', createdAt: T1 }, { ...good, id: 'a', createdAt: T1 }];
    expect((await refusal(() => createConsentChangeFeedReadPort(sourceOf(dup).source).consentChanges({ limit: 5 }))).code).toBe(CONSENT_ERROR_CODES.ROW_MALFORMED);
    const tooMany = Array.from({ length: 4 }, (_, i) => ({ ...good, id: `r${i}`, createdAt: new Date(Date.parse(T1) + i * 1000).toISOString() }));
    const rTooMany = await refusal(() => createConsentChangeFeedReadPort(sourceOf(tooMany).source).consentChanges({ limit: 2 }));
    expect(rTooMany.code).toBe(CONSENT_ERROR_CODES.ROW_MALFORMED);
  });

  it('never leaks extra source fields (ipHash, evidence, source, channel, subRef) into the answer', async () => {
    const rows = makeRows([['r1', T1, true, 'v1']]);
    const p = createConsentChangeFeedReadPort(sourceOf(rows).source);
    const a = await p.consentChanges({ limit: 5 });
    expect(Object.keys(a.items[0]!).sort()).toEqual(['at', 'granted', 'id', 'purpose', 'sub', 'version']);
    expect(JSON.stringify(a)).not.toContain(CANARY);
    expect(JSON.stringify(a)).not.toContain('iphash');
  });
});

describe('Q-706 parseConsentChangesAnswer: strict closed parser', () => {
  const item = { id: 'r1', sub: 's', purpose: 'MARKETING_EMAIL', granted: true, version: null, at: T1 };
  const valid = { items: [item], nextCursor: cursorOf(T1, 'r1'), hasMore: false };

  it('accepts a valid answer and returns fresh objects with exactly the contract fields', () => {
    const out = parseConsentChangesAnswer(valid);
    expect(out).toEqual(valid);
    expect(out).not.toBe(valid);
    expect(out.items[0]).not.toBe(item);
    expect(Object.keys(out).sort()).toEqual(['hasMore', 'items', 'nextCursor']);
    expect(parseConsentChangesAnswer({ items: [], nextCursor: null, hasMore: false })).toEqual({ items: [], nextCursor: null, hasMore: false });
    const more = { items: [item], nextCursor: cursorOf(T1, 'r1'), hasMore: true };
    expect(parseConsentChangesAnswer(more)).toEqual(more);
  });

  it('rejects missing/extra keys, bad item fields, non-canonical at, wrong ordering, cursor mismatch, empty-with-cursor/hasMore and oversize pages with ANSWER_MALFORMED', () => {
    const bad: unknown[] = [
      null, undefined, 1, 'x', [], {},
      { items: [], nextCursor: null }, { items: [], hasMore: false }, { nextCursor: null, hasMore: false },
      { items: [], nextCursor: null, hasMore: false, extra: 1 },
      { items: [], nextCursor: null, hasMore: 'false' },
      { items: [], nextCursor: null, hasMore: true },
      { items: [], nextCursor: cursorOf(T1, 'r1'), hasMore: false },
      { items: [item], nextCursor: null, hasMore: false },
      { items: [item], nextCursor: cursorOf(T2, 'r1'), hasMore: false },
      { items: [item], nextCursor: cursorOf(T1, 'r2'), hasMore: false },
      { items: [item], nextCursor: { createdAt: T1, id: 'r1', extra: 1 }, hasMore: false },
      { items: [item], nextCursor: { createdAt: T1 }, hasMore: false },
      { items: [item], nextCursor: 'r1', hasMore: false },
      { items: [item], nextCursor: cursorOf('2026-12-30T10:00:00Z', 'r1'), hasMore: false },
      { items: [item], nextCursor: null, hasMore: false, __proto__: { x: 1 } },
      { items: [{ ...item, extra: 1 }], nextCursor: cursorOf(T1, 'r1'), hasMore: false },
      { items: [{ ...item, id: undefined }], nextCursor: cursorOf(T1, 'r1'), hasMore: false },
      { items: [{ ...item, sub: '' }], nextCursor: cursorOf(T1, 'r1'), hasMore: false },
      { items: [{ ...item, purpose: 'bad-purpose' }], nextCursor: cursorOf(T1, 'r1'), hasMore: false },
      { items: [{ ...item, granted: 'true' }], nextCursor: cursorOf(T1, 'r1'), hasMore: false },
      { items: [{ ...item, version: 1 }], nextCursor: cursorOf(T1, 'r1'), hasMore: false },
      { items: [{ ...item, at: '2026-12-30T10:00:00Z' }], nextCursor: cursorOf('2026-12-30T10:00:00Z', 'r1'), hasMore: false },
      { items: [{ ...item, at: 'not-a-date' }], nextCursor: cursorOf(T1, 'r1'), hasMore: false },
      { items: [{ ...item, id: 'r2', at: T2 }, { ...item, id: 'r1', at: T1 }], nextCursor: cursorOf(T1, 'r1'), hasMore: false },
      { items: [{ ...item, id: 'r1', at: T1 }, { ...item, id: 'r1', at: T1 }], nextCursor: cursorOf(T1, 'r1'), hasMore: false },
      { items: Array.from({ length: 201 }, (_, i) => ({ ...item, id: `r${i}`, at: new Date(Date.parse(T1) + i * 1000).toISOString() })), nextCursor: null, hasMore: false },
    ];
    for (const b of bad) {
      const r = refusalSync(() => parseConsentChangesAnswer(b));
      expect(r.e).toBeInstanceOf(ConsentPortError);
      expect(r.code).toBe(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
      expect(r.status).toBe(502);
      expect(r.msg).not.toContain(CANARY);
    }
  });

  it('reads top-level fields once and maps throwing getters / Proxy traps to ANSWER_MALFORMED without echo', () => {
    const thrower = { get items(): never { throw new Error(CANARY); }, nextCursor: null, hasMore: false };
    const r = refusalSync(() => parseConsentChangesAnswer(thrower));
    expect(r.code).toBe(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
    expect(r.msg).not.toContain(CANARY);
    let reads = 0;
    const flipper = { get items() { reads += 1; return reads === 1 ? [] : [item]; }, nextCursor: null, hasMore: false };
    expect(parseConsentChangesAnswer(flipper)).toEqual({ items: [], nextCursor: null, hasMore: false });
    expect(reads).toBe(1);
  });
});

describe('Q-706 consentChanges: owner PatientService.consentChangesRead and LOCAL dispatch', () => {
  it('closed input is validated before any read; no PatientProfile lookup and never a consentRecord.findFirst/findUnique path', async () => {
    const h = harness([PROFILE], makeRows([['r1', T1, true, 'v1']]));
    const call = (i: unknown) => h.clients.call('patient-identity', OP, i);
    // LOCAL dispatch normalises a null/undefined input to {} at the port layer (existing PortClients rule), so invalid shapes are tested as objects.
    for (const bad of [{ extra: 1 }, { limit: 0 }, { cursor: { createdAt: 'x', id: 'r1' } }, { sub: 's' }, { cursor: { createdAt: T1, id: '' } }]) {
      const r = await refusal(() => call(bad));
      // A 4xx owner answer crosses the LOCAL port as a PortError with the same status and code (toPortError); 5xx keeps the owner error.
      expect(r.e).toBeInstanceOf(PortError);
      expect(r.code).toBe(CONSENT_ERROR_CODES.INPUT_INVALID);
      expect(r.status).toBe(400);
    }
    expect(h.db.cmFindMany).not.toHaveBeenCalled();
    expect(h.db.profileFind).not.toHaveBeenCalled();
  });

  it('owner read uses one narrow, bounded findMany: cursor OR predicate, ascending (createdAt, id), take limit+1, select only the six feed fields', async () => {
    const h = harness([PROFILE], makeRows([['r1', T1, true, 'v1'], ['r2', T2, false]]));
    const call = (i: unknown) => h.clients.call('patient-identity', OP, i);
    const a = await call({ limit: 1 });
    expect(a.items.map((r: Row) => r.id)).toEqual(['r1']);
    const args = h.db.findManyArgs[0];
    expect(args.where).toBeUndefined();
    expect(args.orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }]);
    expect(args.take).toBe(2);
    expect(Object.keys(args.select).sort()).toEqual(['createdAt', 'granted', 'id', 'purpose', 'sub', 'version']);
    expect(args.select).not.toHaveProperty('ipHash');
    expect(args.select).not.toHaveProperty('evidence');
    expect(JSON.stringify(a)).not.toContain(CANARY);

    const b = await call({ cursor: cursorOf(T1, 'r1'), limit: 5 });
    expect(b.items.map((r: Row) => r.id)).toEqual(['r2']);
    const where = h.db.findManyArgs[1].where;
    expect(where).toEqual({ OR: [{ createdAt: { gt: new Date(T1) } }, { createdAt: new Date(T1), id: { gt: 'r1' } }] });
    expect(h.db.findManyArgs[1].take).toBe(6);
    expect(h.db.profileFind).not.toHaveBeenCalled();
  });

  it('pages over a tie boundary through the registered port: union of pages has every row exactly once, no cache across calls', async () => {
    const tier = () => makeRows([['a', T1, true, 'v1'], ['b', T2, true, 'v2'], ['c', T2, false, 'v3'], ['d', T3, true, 'v4']]);
    const h = harness([PROFILE], tier());
    const call = (i: unknown) => h.clients.call('patient-identity', OP, i) as Promise<ConsentChangesAnswer>;
    const one = await call({ limit: 2 });
    expect(one.items.map((r) => r.id)).toEqual(['a', 'b']);
    expect(one.hasMore).toBe(true);
    const two = await call({ cursor: one.nextCursor, limit: 2 });
    expect(two.items.map((r) => r.id)).toEqual(['c', 'd']);
    expect(two.hasMore).toBe(false);
    const again = await call({ limit: 2 });
    expect(again.items.map((r) => r.id)).toEqual(['a', 'b']);
    expect(h.db.cmFindMany).toHaveBeenCalledTimes(3);
    expect(h.db.findManyArgs.map((a) => a.take)).toEqual([3, 3, 3]);
  });

  it('default answer is an empty feed, and limit 200 reads take 201 at most (bounded, never an unbounded scan)', async () => {
    const h = harness([PROFILE], []);
    const empty = await h.clients.call('patient-identity', OP, {});
    expect(empty).toEqual({ items: [], nextCursor: null, hasMore: false });
    await h.clients.call('patient-identity', OP, { limit: 200 });
    expect(h.db.findManyArgs.map((a) => a.take)).toEqual([101, 201]);
  });

  it('source error and malformed owner rows map to typed 503/502 codes through the port, never echoing values', async () => {
    const h = harness([PROFILE], []);
    h.db.cmFindMany.mockRejectedValueOnce(new Error(`${CANARY} db down`));
    const r1 = await refusal(() => h.clients.call('patient-identity', OP, { limit: 5 }));
    expect(r1.e).toBeInstanceOf(ConsentPortError);
    expect(r1.code).toBe(CONSENT_ERROR_CODES.SOURCE_UNAVAILABLE);
    expect(String(r1.msg)).not.toContain(CANARY);

    const badRow = { id: 'r1', sub: '', purpose: 'ANALYTICS_MEASUREMENT', granted: true, version: null, createdAt: new Date(T1) };
    const h2 = harness([PROFILE], [{ ...badRow }]);
    const r2 = await refusal(() => h2.clients.call('patient-identity', OP, { limit: 5 }));
    expect(r2.code).toBe(CONSENT_ERROR_CODES.ROW_MALFORMED);
    expect(r2.status).toBe(502);

    const many = makeRows(Array.from({ length: 4 }, (_, i) => [`r${i}`, new Date(Date.parse(T1) + i * 1000).toISOString(), true] as [string, string, boolean]));
    const h3 = harness([PROFILE], many);
    h3.db.cmFindMany.mockImplementationOnce(async ({ select }: Row) => many.map((r) => Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, clone(r[k])]))));
    const r3 = await refusal(() => h3.clients.call('patient-identity', OP, { limit: 2 }));
    expect(r3.code).toBe(CONSENT_ERROR_CODES.ROW_MALFORMED);
  });
});

describe('Q-706 consentChanges: signed HTTP REMOTE roundtrip over PortServerController + HttpPortTransport', () => {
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

  function remoteRig(rows: Row[]) {
    const h = harness([PROFILE], rows);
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
    return { ...h, clients, fetchSpy: { seenPaths, deadlines } };
  }

  it('REMOTE call roundtrips a bounded page, a cursor page and a 400 owner code over signed HTTP', async () => {
    const r = remoteRig(makeRows([['a', T1, true, 'v1'], ['b', T2, false, 'v2'], ['c', T2, true, 'v3']]));
    const call = (i: unknown) => r.clients.call('patient-identity', OP, i) as Promise<ConsentChangesAnswer>;
    const one = parseConsentChangesAnswer(await call({ limit: 2 }));
    expect(one.items.map((x) => x.id)).toEqual(['a', 'b']);
    expect(one.hasMore).toBe(true);
    const two = parseConsentChangesAnswer(await call({ cursor: one.nextCursor, limit: 2 }));
    expect(two.items.map((x) => x.id)).toEqual(['c']);
    expect(two.hasMore).toBe(false);
    expect(r.fetchSpy.seenPaths).toEqual(['patient-identity.consentChanges', 'patient-identity.consentChanges']);
    expect(r.fetchSpy.deadlines).toEqual(['3000', '3000']);
    const bad = await refusal(() => call({ limit: 0 }));
    expect(bad.e).toBeInstanceOf(PortError);
    expect(bad.code).toBe(CONSENT_ERROR_CODES.INPUT_INVALID);
    expect(bad.status).toBe(400);
    expect(r.db.profileFind).not.toHaveBeenCalled();
  });
});
