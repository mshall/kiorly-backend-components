/**
 * Contract test of the consent read port (AH-C2 C10 T3). The contract is a list of named checks run against an implementation bundle. The real bundle must pass every check;
 * each mutant bundle (a copy with ONE defect) must fail at least one check, so a check that cannot go red is caught here. Data: test-fixtures/consent-port-cases.json (synthetic, seed 703).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CONSENT_ANSWER_FIELDS, CONSENT_ERROR_CODES, CONSENT_REPLICA_FIELDS, ConsentPortError, compareConsentRows, createConsentReadPort, decideConsentFailClosed, isValidConsentInput, latestConsentRow,
  parseEffectiveConsentAnswer,
  type ConsentDecision, type ConsentReadInput, type ConsentReadPort, type ConsentRowInput, type ConsentRowSource, type EffectiveConsentAnswer,
} from './consent-port';

interface FxRow extends ConsentRowInput { sub: string; purpose: string }
const fx = JSON.parse(readFileSync(join(__dirname, '../../../test-fixtures/consent-port-cases.json'), 'utf8')) as {
  purposes: string[]; subjects: string[]; rows: FxRow[]; orphanSubject: string; orphanRows: FxRow[];
  stated: { sub: string; purpose: string; kind: string; expect: { granted: boolean; version: string | null } }[];
  failClosed: { name: string; kind: string; expectReason: string; expectCode?: string }[]; malformedAnswers: unknown[];
};
const CANARY = 'PHI_CANARY_name_Jane_Q_Public_0100';
const NOW = () => new Date('2026-12-27T00:00:00.000Z');

interface Impl {
  compareConsentRows: typeof compareConsentRows;
  createConsentReadPort: typeof createConsentReadPort;
  decideConsentFailClosed: typeof decideConsentFailClosed;
}
const REAL: Impl = { compareConsentRows, createConsentReadPort, decideConsentFailClosed };

/** Independent reference of the owner rule (ConsentService.hasConsent: orderBy createdAt desc, id desc, first row): a plain sort, no code of the module under test. */
function reference(rows: FxRow[], sub: string, purpose: string): { granted: boolean; version: string | null } {
  const mine = rows.filter((r) => r.sub === sub && r.purpose === purpose).sort((a, b) => {
    const ta = Date.parse(a.createdAt as string), tb = Date.parse(b.createdAt as string);
    if (ta !== tb) return tb - ta;
    return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
  });
  return { granted: !!mine[0]?.granted, version: mine[0]?.version ?? null };
}

function sourceOf(opts: { reverse?: boolean; throwWith?: unknown } = {}): ConsentRowSource {
  const all = [...fx.rows, ...fx.orphanRows];
  const known = new Set(fx.subjects);
  return {
    async subjectExists(sub) { if (opts.throwWith) throw opts.throwWith; return known.has(sub); },
    async listRows(sub, purpose) { const r = all.filter((x) => x.sub === sub && x.purpose === purpose); return opts.reverse ? r.reverse() : r; },
  };
}

type Check = [string, () => Promise<void> | void];
function contract(impl: Impl): Check[] {
  const mkRow = (id: string, ms: number, granted = true): ConsentRowInput => ({ id, createdAt: new Date(ms), granted });
  const port = (o: { reverse?: boolean } = {}) => impl.createConsentReadPort(sourceOf(o), { now: NOW });
  const expectTyped = async (fn: () => Promise<unknown>, code: string, status: number) => {
    let caught: unknown;
    try { await fn(); } catch (e) { caught = e; }
    assert.ok(caught instanceof ConsentPortError, 'must throw ConsentPortError, not an untyped error');
    assert.equal((caught as ConsentPortError).consentCode, code);
    assert.equal((caught as ConsentPortError).getStatus(), status);
    return caught as ConsentPortError;
  };
  const stubPort = (kind: string): ConsentReadPort => ({
    effectiveConsent(): Promise<EffectiveConsentAnswer> {
      if (kind === 'timeout') return new Promise(() => undefined);
      if (kind === 'throw-typed') return Promise.reject(new ConsentPortError(CONSENT_ERROR_CODES.SOURCE_UNAVAILABLE));
      if (kind === 'throw-untyped') return Promise.reject(new Error(`db row ${CANARY}`));
      if (kind === 'unknown') return Promise.resolve({ known: false, granted: false, version: null, asOf: NOW().toISOString() });
      return Promise.resolve({ known: true, granted: 'yes' } as unknown as EffectiveConsentAnswer);
    },
  });
  const input = (sub = fx.subjects[0]): ConsentReadInput => ({ sub, purpose: fx.purposes[0] });

  return [
    ['ordering: equal createdAt is decided by id descending, in both argument orders', () => {
      const a = mkRow('cr_a', 1000), b = mkRow('cr_b', 1000);
      assert.ok(impl.compareConsentRows(b, a) < 0, 'higher id is newer');
      assert.ok(impl.compareConsentRows(a, b) > 0);
      assert.equal(impl.compareConsentRows(a, mkRow('cr_a', 1000)), 0);
    }],
    ['ordering: createdAt dominates id, and Date, ISO string and number forms agree', () => {
      assert.ok(impl.compareConsentRows(mkRow('cr_a', 2000), mkRow('cr_z', 1000)) < 0);
      assert.ok(impl.compareConsentRows({ id: 'cr_a', createdAt: '1970-01-01T00:00:02.000Z', granted: true }, { id: 'cr_z', createdAt: 1000, granted: true }) < 0);
    }],
    ['ordering: latest row is independent of input order (tie pair, both orders)', () => {
      const rows = [mkRow('cr_a', 1000, true), mkRow('cr_b', 1000, false)];
      assert.equal(latestConsentRow(rows)?.id, 'cr_b');
      assert.equal(latestConsentRow([...rows].reverse())?.id, 'cr_b');
    }],
    ['ordering: a row that cannot be ordered is a typed error', () => {
      assert.throws(() => impl.compareConsentRows({ id: 'x', createdAt: 'nope', granted: true }, mkRow('y', 1)), (e: unknown) => e instanceof ConsentPortError && e.consentCode === CONSENT_ERROR_CODES.ROW_MALFORMED);
      assert.throws(() => impl.compareConsentRows({ id: '', createdAt: 1, granted: true }, mkRow('y', 1)), (e: unknown) => e instanceof ConsentPortError);
    }],
    ['seed matrix: effective consent equals the owner rule on 100% of (subject, purpose) pairs, rows in listed order', async () => {
      let n = 0;
      for (const sub of fx.subjects) for (const purpose of fx.purposes) {
        const got = await port().effectiveConsent({ sub, purpose }); const want = reference(fx.rows, sub, purpose);
        assert.equal(got.granted, want.granted, `${sub}/${purpose} granted`); assert.equal(got.version, want.version, `${sub}/${purpose} version`); assert.equal(got.known, true); n++;
      }
      assert.equal(n, fx.subjects.length * fx.purposes.length);
    }],
    ['seed matrix: same answers with every source list reversed', async () => {
      for (const sub of fx.subjects) for (const purpose of fx.purposes) {
        const a = await port().effectiveConsent({ sub, purpose }), b = await port({ reverse: true }).effectiveConsent({ sub, purpose });
        assert.deepEqual(a, b);
      }
    }],
    ['stated cases: tie pairs (both id directions), revoked after grant, older grant listed after a later revoke, known subject without a row', async () => {
      assert.ok(fx.stated.filter((c) => c.kind === 'tie').length >= 5);
      assert.ok(fx.stated.some((c) => c.kind === 'older-grant-after-revoke'));
      for (const c of fx.stated) {
        const got = await port().effectiveConsent({ sub: c.sub, purpose: c.purpose });
        assert.equal(got.granted, c.expect.granted, `${c.kind} ${c.sub}`); assert.equal(got.version, c.expect.version, `${c.kind} ${c.sub} version`);
      }
    }],
    ['answer carries exactly the contract fields, and the replica field list is a subset of them', async () => {
      const got = await port().effectiveConsent({ sub: fx.subjects[0], purpose: fx.purposes[0] });
      assert.deepEqual(Object.keys(got).sort(), [...CONSENT_ANSWER_FIELDS].sort());
      for (const f of CONSENT_REPLICA_FIELDS) assert.ok(f === 'purpose' || (CONSENT_ANSWER_FIELDS as readonly string[]).includes(f), `replica field ${f} outside the contract`);
    }],
    ['unknown subject denies, even when the source holds a granted orphan row', async () => {
      const got = await port().effectiveConsent({ sub: fx.orphanSubject, purpose: fx.orphanRows[0].purpose });
      assert.equal(got.known, false); assert.equal(got.granted, false); assert.equal(got.version, null);
      const d = await impl.decideConsentFailClosed(port(), { sub: fx.orphanSubject, purpose: fx.orphanRows[0].purpose });
      assert.equal(d.allowed, false); assert.equal(d.reason, 'UNKNOWN_SUBJECT');
    }],
    ['source failure with an untyped error is a typed 503 that carries no value from the cause', async () => {
      const p = impl.createConsentReadPort(sourceOf({ throwWith: new Error(`select ${CANARY}`) }), { now: NOW });
      const e = await expectTyped(() => p.effectiveConsent(input(`${fx.subjects[0]}`)), CONSENT_ERROR_CODES.SOURCE_UNAVAILABLE, 503);
      const text = JSON.stringify({ m: e.message, r: e.getResponse(), c: e.consentCode });
      assert.ok(!text.includes(CANARY) && !text.includes(fx.subjects[0]) && !text.includes(fx.purposes[0]), 'error must not echo the cause, subject or purpose');
    }],
    ['invalid input is a typed 400 that does not echo the input', async () => {
      const p = port();
      for (const bad of [null, {}, { sub: '', purpose: fx.purposes[0] }, { sub: CANARY, purpose: 'lower case' }, { sub: 'x'.repeat(200), purpose: fx.purposes[0] }]) {
        const e = await expectTyped(() => p.effectiveConsent(bad as unknown as ConsentReadInput), CONSENT_ERROR_CODES.INPUT_INVALID, 400);
        assert.ok(!JSON.stringify(e.getResponse()).includes(CANARY));
      }
    }],
    ['fail closed: unknown subject, timeout, typed throw, untyped throw and malformed answer each deny with the expected reason and code (5 of 5)', async () => {
      assert.equal(fx.failClosed.length, 5);
      for (const c of fx.failClosed) {
        const d: ConsentDecision = await impl.decideConsentFailClosed(stubPort(c.kind), input(), { timeoutMs: 25 });
        assert.equal(d.allowed, false, c.name); assert.equal(d.reason, c.expectReason, c.name);
        if (c.expectCode) assert.equal(d.code, c.expectCode, c.name);
        assert.ok(!JSON.stringify(d).includes(CANARY), `${c.name} decision must not carry the cause`);
      }
    }],
    ['fail closed: every malformed answer denies as MALFORMED_ANSWER and the parser throws a typed error', async () => {
      for (const bad of fx.malformedAnswers) {
        const p: ConsentReadPort = { effectiveConsent: () => Promise.resolve(bad as EffectiveConsentAnswer) };
        const d = await impl.decideConsentFailClosed(p, input());
        assert.equal(d.allowed, false, JSON.stringify(bad)); assert.equal(d.reason, 'MALFORMED_ANSWER', JSON.stringify(bad));
        assert.throws(() => parseEffectiveConsentAnswer(bad), (e: unknown) => e instanceof ConsentPortError && e.consentCode === CONSENT_ERROR_CODES.ANSWER_MALFORMED);
      }
    }],
    ['fail closed: a port that throws synchronously, and invalid consumer input, deny and never throw', async () => {
      const sync: ConsentReadPort = { effectiveConsent: () => { throw new Error(CANARY); } };
      const d = await impl.decideConsentFailClosed(sync, input());
      assert.equal(d.allowed, false); assert.equal(d.reason, 'PORT_ERROR');
      const e = await impl.decideConsentFailClosed(sync, { sub: '', purpose: 'x' });
      assert.equal(e.allowed, false); assert.equal(e.reason, 'INVALID_INPUT');
    }],
    ['fail closed: a null options argument, and a throwing getter or Proxy input, deny and never reject (W709 F1, F2)', async () => {
      const ok: ConsentReadPort = { effectiveConsent: async () => ({ known: true, granted: true, version: 'v1', asOf: new Date(0).toISOString() }) };
      const a = await impl.decideConsentFailClosed(ok, input(), null);
      assert.equal(a.allowed, true); // null options mean defaults
      const getter = { get sub(): string { throw new Error(CANARY); }, purpose: input().purpose } as unknown as ConsentReadInput;
      const b = await impl.decideConsentFailClosed(ok, getter);
      assert.equal(b.allowed, false); assert.equal(b.reason, 'INVALID_INPUT');
      const proxy = new Proxy({}, { get: () => { throw new Error(CANARY); }, has: () => { throw new Error(CANARY); } }) as unknown as ConsentReadInput;
      const c = await impl.decideConsentFailClosed(ok, proxy);
      assert.equal(c.allowed, false); assert.equal(c.reason, 'INVALID_INPUT');
      assert.equal(isValidConsentInput(proxy), false);
      let reads = 0; // flips after the first validation: the port must still only see the validated values
      const flip = { get sub(): string { reads += 1; return reads > 1 ? '' : 'sub-1'; }, purpose: input().purpose } as unknown as ConsentReadInput;
      const d = await impl.decideConsentFailClosed(ok, flip);
      assert.equal(d.allowed, false); assert.equal(d.reason, 'INVALID_INPUT');
    }],
    ['fail closed: options with a throwing getter, a throwing Proxy or a revoked Proxy deny INVALID_INPUT and never reject, the port is not called (W739 N1)', async () => {
      let calls = 0;
      const ok: ConsentReadPort = { effectiveConsent: async () => { calls += 1; return { known: true, granted: true, version: 'v1', asOf: new Date(0).toISOString() }; } };
      const getter = { get timeoutMs(): number { throw new Error(CANARY); } };
      const proxy = new Proxy({}, { get: () => { throw new Error(CANARY); } });
      const rev = Proxy.revocable({}, {}); rev.revoke();
      for (const bad of [getter, proxy, rev.proxy]) {
        const d = await impl.decideConsentFailClosed(ok, input(), bad as unknown as { timeoutMs?: number });
        assert.equal(d.allowed, false); assert.equal(d.reason, 'INVALID_INPUT'); assert.equal(d.code, CONSENT_ERROR_CODES.INPUT_INVALID);
        assert.doesNotMatch(JSON.stringify(d), /PHI_CANARY/);
      }
      assert.equal(calls, 0);
      const fine = await impl.decideConsentFailClosed(ok, input(), { timeoutMs: 1000 });
      assert.equal(fine.allowed, true); assert.equal(calls, 1); // ordinary options are unaffected
    }],
    ['fail closed: an answer whose getters flip after the first read cannot change the decision, each field is read once (W739 N2)', async () => {
      const flipping = (first: unknown, later: unknown) => { let n = 0; return { get: () => (n++ === 0 ? first : later) }; };
      const asOf = new Date(0).toISOString();
      const mk = (known: { get: () => unknown }, granted: { get: () => unknown }, version: { get: () => unknown }): ConsentReadPort => ({
        effectiveConsent: async () => Object.defineProperties({}, { known: { ...known, enumerable: true }, granted: { ...granted, enumerable: true }, version: { ...version, enumerable: true }, asOf: { value: asOf, enumerable: true } }) as EffectiveConsentAnswer,
      });
      const steady = (v: unknown) => ({ get: () => v });
      const a = await impl.decideConsentFailClosed(mk(steady(true), flipping(false, true), steady('v1')), input()); // granted: false, then true
      assert.equal(a.allowed, false); assert.equal(a.reason, 'NO_GRANT');
      const b = await impl.decideConsentFailClosed(mk(flipping(false, true), steady(false), steady(null)), input()); // known: false, then true
      assert.equal(b.allowed, false); assert.equal(b.reason, 'UNKNOWN_SUBJECT');
      const c = await impl.decideConsentFailClosed(mk(steady(true), steady(true), flipping('v1', 'v2-unvalidated')), input()); // the version in the decision is the validated one
      assert.equal(c.allowed, true); assert.equal(c.version, 'v1');
      const thrower = { effectiveConsent: async () => new Proxy({}, { ownKeys: () => { throw new Error(CANARY); } }) as unknown as EffectiveConsentAnswer } as ConsentReadPort;
      const d = await impl.decideConsentFailClosed(thrower, input());
      assert.equal(d.allowed, false); assert.equal(d.reason, 'MALFORMED_ANSWER');
      assert.throws(() => parseEffectiveConsentAnswer(new Proxy({}, { ownKeys: () => { throw new Error(CANARY); } })), (e: unknown) => e instanceof ConsentPortError && e.consentCode === CONSENT_ERROR_CODES.ANSWER_MALFORMED);
    }],
    ['allow only on a known, granted answer; the decision carries the version and nothing else of the row', async () => {
      const grantedSub = fx.stated.find((c) => c.expect.granted)!;
      const d = await impl.decideConsentFailClosed(port(), { sub: grantedSub.sub, purpose: grantedSub.purpose });
      assert.equal(d.allowed, true); assert.equal(d.reason, 'GRANTED'); assert.equal(d.version, grantedSub.expect.version);
      assert.deepEqual(Object.keys(d).sort(), ['allowed', 'code', 'reason', 'version']);
      const revoked = fx.stated.find((c) => !c.expect.granted && c.kind === 'revoked-after-grant')!;
      const r = await impl.decideConsentFailClosed(port(), { sub: revoked.sub, purpose: revoked.purpose });
      assert.equal(r.allowed, false); assert.equal(r.reason, 'NO_GRANT');
    }],
  ];
}

// ---- Mutants: each is a copy of one function with ONE defect --------------------------------------------------------------------------------------------------------
type Cmp = (a: ConsentRowInput, b: ConsentRowInput) => number;
const t = (r: ConsentRowInput) => (r.createdAt instanceof Date ? r.createdAt.getTime() : typeof r.createdAt === 'string' ? Date.parse(r.createdAt) : r.createdAt);
const firstBy = (rows: readonly ConsentRowInput[], cmp: Cmp) => { let best: ConsentRowInput | null = null; for (const r of rows) if (best === null || cmp(r, best) < 0) best = r; return best; };

/** Port that behaves like the real one except where a mutant overrides a step. */
function portFactory(o: { cmp?: Cmp; orphanGrants?: boolean; rethrowRaw?: boolean; leakField?: boolean; echoSubInError?: boolean }) {
  return (source: ConsentRowSource, opts: { now?: () => Date } = {}): ConsentReadPort => ({
    async effectiveConsent(input) {
      if (!isValidConsentInput(input)) throw new ConsentPortError(CONSENT_ERROR_CODES.INPUT_INVALID);
      let exists: boolean; let rows: readonly ConsentRowInput[];
      try { exists = await source.subjectExists(input.sub); rows = exists || o.orphanGrants ? await source.listRows(input.sub, input.purpose) : []; } catch (e) {
        if (o.rethrowRaw) throw e;
        if (o.echoSubInError) throw Object.assign(new ConsentPortError(CONSENT_ERROR_CODES.SOURCE_UNAVAILABLE), { message: `source failed for ${input.sub}` });
        throw new ConsentPortError(CONSENT_ERROR_CODES.SOURCE_UNAVAILABLE);
      }
      const asOf = (opts.now ?? (() => new Date()))().toISOString();
      const last = firstBy(rows, o.cmp ?? compareConsentRows);
      if (!exists && !o.orphanGrants) return { known: false, granted: false, version: null, asOf };
      const a: EffectiveConsentAnswer = { known: exists, granted: !!last?.granted, version: last?.version ?? null, asOf };
      return o.leakField ? ({ ...a, rowId: last?.id } as unknown as EffectiveConsentAnswer) : a;
    },
  });
}
const byCreatedAtOnly: Cmp = (a, b) => (t(a) === t(b) ? 0 : t(a) > t(b) ? -1 : 1);
const oldestFirst: Cmp = (a, b) => -compareConsentRows(a, b);

const MUTANTS: [string, Impl][] = [
  ['tie-break by createdAt only (finding C10-1 shape)', { ...REAL, compareConsentRows: byCreatedAtOnly, createConsentReadPort: portFactory({ cmp: byCreatedAtOnly }) }],
  ['older grant resurrected: oldest row wins', { ...REAL, compareConsentRows: oldestFirst, createConsentReadPort: portFactory({ cmp: oldestFirst }) }],
  ['allow on unknown subject (port answers from orphan rows)', { ...REAL, createConsentReadPort: portFactory({ orphanGrants: true }) }],
  ['allow on unknown subject (consumer ignores known and the strict parser)', {
    ...REAL,
    decideConsentFailClosed: async (port, input) => {
      try { const a = (await port.effectiveConsent(input)) as unknown as { granted?: unknown; version?: string | null }; return { allowed: a?.granted === true, reason: a?.granted === true ? 'GRANTED' : 'NO_GRANT', version: a?.version ?? null, code: null }; } catch { return { allowed: false, reason: 'PORT_ERROR', version: null, code: CONSENT_ERROR_CODES.PORT_UNAVAILABLE }; }
    },
  }],
  ['untyped throw from the port (raw cause re-thrown)', { ...REAL, createConsentReadPort: portFactory({ rethrowRaw: true }) }],
  ['untyped throw from the consumer (no catch)', { ...REAL, decideConsentFailClosed: async (port, input) => { const a = parseEffectiveConsentAnswer(await port.effectiveConsent(input)); return { allowed: a.known && a.granted, reason: a.granted ? 'GRANTED' : 'NO_GRANT', version: a.version, code: null }; } }],
  ['answer leaks a field outside the contract (row id)', { ...REAL, createConsentReadPort: portFactory({ leakField: true }) }],
  ['error message echoes the subject', { ...REAL, createConsentReadPort: portFactory({ echoSubInError: true }) }],
  ['timeout answers allowed', { ...REAL, decideConsentFailClosed: async (port, input, opts) => { const r = await Promise.race([port.effectiveConsent(input).then(() => null, () => null), new Promise<'t'>((res) => setTimeout(() => res('t'), opts?.timeoutMs ?? 10))]); return r === 't' ? { allowed: true, reason: 'GRANTED', version: null, code: null } : REAL.decideConsentFailClosed(port, input, opts); } }],
  ['options read outside the guard (throwing getter or revoked Proxy rejects)', { ...REAL, decideConsentFailClosed: async (port, input, opts) => { const read = opts?.timeoutMs; return REAL.decideConsentFailClosed(port, input, read === undefined ? {} : { timeoutMs: read }); } }],
  ['answer re-read after validation (flipping getter allows)', {
    ...REAL,
    decideConsentFailClosed: async (port, input, opts) => {
      const d = await REAL.decideConsentFailClosed({ effectiveConsent: async (i) => { const raw = (await port.effectiveConsent(i)) as unknown as EffectiveConsentAnswer; parseEffectiveConsentAnswer(raw); return { known: raw.known, granted: raw.granted, version: raw.version, asOf: raw.asOf }; } }, input, opts);
      return d;
    },
  }],
];

describe('consent port contract (real implementation)', () => {
  for (const [name, fn] of contract(REAL)) it(name, async () => { await fn(); });
  it('has 18 checks (guards against a silently emptied contract)', () => { expect(contract(REAL).length).toBe(18); });
});

describe('consent port contract (mutants must turn a check red)', () => {
  it('has 11 mutants', () => { expect(MUTANTS.length).toBe(11); });
  for (const [mutant, impl] of MUTANTS) {
    it(`RED for mutant: ${mutant}`, async () => {
      const failed: string[] = [];
      for (const [name, fn] of contract(impl)) { try { await fn(); } catch { failed.push(name); } }
      expect(failed.length).toBeGreaterThan(0);
    });
  }
});
