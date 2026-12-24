import { createSyncWriter, MemorySyncUnitOfWork, SyncContractConfigError, buildConflictEnvelope, canonicalJson, checkBaseRevision, fingerprintRequest, isSyncChannel,
  keyDigest, parseSyncRequestHeaders, toHttpResponse, DEFAULT_IDEMPOTENCY_TTL_MS, MAX_OP_AGE_MS } from './sync-contract-public';
import type { BeginOutcome, MemorySyncTransaction, SyncOutcome, SyncUnitOfWork } from './sync-contract-public';
import { classifyHttpResponse, effectiveResolutions, parseConflictEnvelope } from './client-reference.testutil';
import { DAY, OP_ID, REC, SCOPE, hdr, makeProduct, runConcurrently } from './sync-contract.testkit.testutil';

const ok = <T extends SyncOutcome['kind']>(o: SyncOutcome, kind: T) => { expect(o.kind).toBe(kind); return o as Extract<SyncOutcome, { kind: T }>; };

describe('request headers', () => {
  it('reads the three headers case-insensitively', () => {
    const r = parseSyncRequestHeaders({ 'idempotency-key': OP_ID, 'X-KIORLY-BASE-REVISION': 'r12', 'x-kiorly-sync-contract': '1' });
    expect(r).toEqual({ ok: true, idempotencyKey: OP_ID, baseRevision: 'r12', syncChannel: true });
  });
  it('refuses a missing, short, odd or repeated key and never echoes the value', () => {
    expect(parseSyncRequestHeaders({})).toEqual({ ok: false, code: 'IDEMPOTENCY_KEY_REQUIRED' });
    expect(parseSyncRequestHeaders({ 'Idempotency-Key': 'short' })).toEqual({ ok: false, code: 'IDEMPOTENCY_KEY_INVALID' });
    expect(parseSyncRequestHeaders({ 'Idempotency-Key': 'has space inside 0123456789' })).toEqual({ ok: false, code: 'IDEMPOTENCY_KEY_INVALID' });
    expect(parseSyncRequestHeaders({ 'Idempotency-Key': [OP_ID, OP_ID] })).toEqual({ ok: false, code: 'IDEMPOTENCY_KEY_INVALID' });
    expect(parseSyncRequestHeaders({ 'Idempotency-Key': OP_ID, 'idempotency-key': 'op-other-0123456789abcdef' })).toEqual({ ok: false, code: 'IDEMPOTENCY_KEY_INVALID' });
  });
  it('refuses another contract version and a bad base revision', () => {
    expect(parseSyncRequestHeaders({ 'Idempotency-Key': OP_ID, 'X-Kiorly-Sync-Contract': '2' })).toEqual({ ok: false, code: 'SYNC_CONTRACT_UNSUPPORTED' });
    expect(parseSyncRequestHeaders({ 'Idempotency-Key': OP_ID, 'X-Kiorly-Base-Revision': 'a b' })).toEqual({ ok: false, code: 'BASE_REVISION_INVALID' });
    expect(parseSyncRequestHeaders({ 'Idempotency-Key': OP_ID, 'X-Kiorly-Base-Revision': 'x'.repeat(201) })).toEqual({ ok: false, code: 'BASE_REVISION_INVALID' });
  });
  it('detects the replay channel by the contract marker only', () => {
    expect(isSyncChannel({ 'X-Kiorly-Sync-Contract': '1' })).toBe(true);
    expect(isSyncChannel({ 'Idempotency-Key': OP_ID })).toBe(false);
  });
});

describe('fingerprint', () => {
  it('is stable across key order and query order, and differs for any other operation', () => {
    const a = fingerprintRequest({ method: 'patch', path: '/e/1/?b=2&a=1', body: { x: 1, y: [1, { q: 1, p: 2 }] } });
    expect(fingerprintRequest({ method: 'PATCH', path: '/e/1?a=1&b=2', body: { y: [1, { p: 2, q: 1 }], x: 1 } })).toBe(a);
    expect(fingerprintRequest({ method: 'PUT', path: '/e/1?a=1&b=2', body: { x: 1, y: [1, { p: 2, q: 1 }] } })).not.toBe(a);
    expect(fingerprintRequest({ method: 'PATCH', path: '/e/2?a=1&b=2', body: { x: 1, y: [1, { p: 2, q: 1 }] } })).not.toBe(a);
    expect(fingerprintRequest({ method: 'PATCH', path: '/e/1?a=1&b=2', body: { x: 2, y: [1, { p: 2, q: 1 }] } })).not.toBe(a);
  });
  it('refuses values JSON cannot carry and never contains the body', () => {
    expect(() => canonicalJson({ n: Number.NaN })).toThrow('SYNC_FINGERPRINT_NUMBER');
    expect(() => canonicalJson({ n: BigInt(1) })).toThrow('SYNC_FINGERPRINT_TYPE');
    expect(fingerprintRequest({ method: 'POST', path: '/p', body: { name: 'SYNTHETIC-NAME' } })).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('apply: first delivery, duplicate delivery, reused key', () => {
  it('applies once and answers with the new revision', async () => {
    const p = makeProduct(); p.uow.seed(REC, { note: 'start' });
    const o = ok(await p.apply({ base: 'r1' }), 'applied');
    expect(o.replayed).toBe(false); expect(o.result.revision).toBe('r2'); expect(p.stats.writes).toBe(1);
    expect(p.uow.peek(REC)?.revision).toBe('r2');
  });
  it('a duplicate returns the stored result without writing again, even after the record moved on', async () => {
    const p = makeProduct(); p.uow.seed(REC, { note: 'start' });
    const first = ok(await p.apply({ base: 'r1' }), 'applied');
    // another person edits meanwhile
    ok(await p.apply({ key: 'op-0123456789abcdef-0002', base: 'r2', body: { note: 'other' } }, 'other'), 'applied');
    expect(p.uow.peek(REC)?.revision).toBe('r3');
    const dup = ok(await p.apply({ base: 'r1' }), 'applied');
    expect(dup.replayed).toBe(true); expect(dup.result).toEqual(first.result);
    expect(p.stats.writes).toBe(2); expect(p.uow.peek(REC)?.revision).toBe('r3');
  });
  it('a replay does not lock or read the record', async () => {
    const p = makeProduct(); p.uow.seed(REC, { note: 'start' });
    await p.apply({ base: 'r1' });
    let locks = 0;
    const spy: SyncUnitOfWork<MemorySyncTransaction> = { run: (fn) => p.uow.run((tx) => fn({ ...tx, lockResource: async (r) => { locks++; return tx.lockResource(r); } })) };
    const w = createSyncWriter({ unitOfWork: spy, now: p.clock.now });
    const o = await w.apply(p.req({ base: 'r1' }), async () => { throw new Error('must not run'); });
    expect(ok(o, 'applied').replayed).toBe(true); expect(locks).toBe(0);
  });
  it('the same key for another operation is KEY_REUSED and writes nothing', async () => {
    const p = makeProduct(); p.uow.seed(REC, { note: 'start' });
    await p.apply({ base: 'r1' });
    ok(await p.apply({ base: 'r2', body: { note: 'different body' } }), 'key_reused');
    ok(await p.apply({ base: 'r2', path: '/encounters/enc-2' }), 'key_reused');
    ok(await p.apply({ base: 'r2', method: 'PUT' }), 'key_reused');
    expect(p.stats.writes).toBe(1); expect(p.uow.peek(REC)?.revision).toBe('r2');
  });
  it('creates a record when none exists, replays the create, and asks for a base once it exists', async () => {
    const p = makeProduct();
    const c = ok(await p.apply({}), 'applied'); expect(c.result.revision).toBe('r1');
    expect(ok(await p.apply({}), 'applied').replayed).toBe(true);
    expect(p.stats.writes).toBe(1);
    ok(await p.apply({ key: 'op-0123456789abcdef-0003', body: { note: 'again' } }), 'precondition_required');
  });
});

describe('apply: concurrent duplicate delivery', () => {
  it('exactly one write when the same operation arrives 25 times at once', async () => {
    const p = makeProduct({ yieldInside: true }); p.uow.seed(REC, { note: 'start' });
    const outs = await runConcurrently(25, () => p.apply({ base: 'r1' }));
    expect(p.stats.writes).toBe(1);
    expect(outs.every((o) => o.kind === 'applied')).toBe(true);
    const applied = outs.map((o) => ok(o, 'applied'));
    expect(applied.filter((o) => !o.replayed)).toHaveLength(1);
    expect(new Set(applied.map((o) => o.result.revision))).toEqual(new Set(['r2']));
    expect(p.uow.peek(REC)?.revision).toBe('r2');
  });
  it('different operations from the same base: one wins, every other parks as a conflict and nothing is overwritten', async () => {
    const p = makeProduct({ yieldInside: true }); p.uow.seed(REC, { note: 'start' });
    const outs = await runConcurrently(12, (i) => p.apply({ key: `op-0123456789abcdef-${String(i).padStart(4, '0')}`, base: 'r1', body: { note: `n${i}` } }, `n${i}`));
    expect(outs.filter((o) => o.kind === 'applied')).toHaveLength(1);
    expect(outs.filter((o) => o.kind === 'conflict')).toHaveLength(11);
    expect(p.uow.peek(REC)?.revision).toBe('r2');
    const winner = outs.findIndex((o) => o.kind === 'applied');
    expect(p.uow.peek(REC)?.state).toEqual({ note: `n${winner}` });
  });
  it('the same key from two tenants at once applies twice (isolated)', async () => {
    const p = makeProduct({ yieldInside: true }); p.uow.seed(REC, { note: 'start' });
    const outs = await Promise.all([p.apply({ base: 'r1' }), p.apply({ base: 'r1', scope: { tenantId: 'tenant-b', principalId: 'user-1' } })]);
    // same record in this fixture: the second one conflicts on the revision, NOT on the key
    expect(outs.map((o) => o.kind).sort()).toEqual(['applied', 'conflict']);
  });
});

describe('apply: crash windows', () => {
  it('a crash after the write but before the result is recorded leaves no trace, and the retry applies once', async () => {
    const p = makeProduct(); p.uow.seed(REC, { note: 'start' });
    await expect(p.writer.apply(p.req({ base: 'r1' }), async (ctx) => { ctx.tx.resources.updateIfRevision(REC, 'r1', { note: 'half' }); throw new Error('process died'); })).rejects.toThrow('process died');
    expect(p.uow.peek(REC)).toEqual({ revision: 'r1', final: false, state: { note: 'start' } }); expect(p.uow.committedRecords()).toBe(0);
    const o = ok(await p.apply({ base: 'r1' }), 'applied');
    expect(o.replayed).toBe(false); expect(p.uow.peek(REC)?.revision).toBe('r2');
  });
  it('a crash at commit time rolls everything back', async () => {
    const p = makeProduct(); p.uow.seed(REC, { note: 'start' });
    p.uow.faults = { beforeCommit: () => { throw new Error('commit failed'); } };
    await expect(p.apply({ base: 'r1' })).rejects.toThrow('commit failed');
    expect(p.uow.peek(REC)?.revision).toBe('r1'); expect(p.uow.committedRecords()).toBe(0);
    p.uow.faults = {};
    ok(await p.apply({ base: 'r1' }), 'applied'); expect(p.uow.peek(REC)?.revision).toBe('r2');
  });
  it('a crash after the commit but before the response: the retry replays the ORIGINAL result and does not write again', async () => {
    const p = makeProduct(); p.uow.seed(REC, { note: 'start' });
    p.uow.faults = { afterCommit: () => { throw new Error('connection lost before the response'); } };
    await expect(p.apply({ base: 'r1' })).rejects.toThrow('connection lost');
    expect(p.uow.peek(REC)?.revision).toBe('r2');
    p.uow.faults = {};
    const again = ok(await p.apply({ base: 'r1' }), 'applied');
    expect(again.replayed).toBe(true); expect(again.result.revision).toBe('r2'); expect(again.result.body).toEqual({ id: REC.id, note: 'n1' });
    expect(p.stats.writes).toBe(1); expect(p.uow.peek(REC)?.revision).toBe('r2');
  });
  it('an unexpected error is rethrown unchanged and stores nothing', async () => {
    const p = makeProduct(); p.uow.seed(REC, { note: 'start' });
    const boom = new Error('db down');
    await expect(p.writer.apply(p.req({ base: 'r1' }), async () => { throw boom; })).rejects.toBe(boom);
    expect(p.uow.committedRecords()).toBe(0);
  });
});

describe('apply: base revision (compare and set)', () => {
  it('a stale base never overwrites: typed conflict, record untouched, nothing stored, a later retry with the right base applies', async () => {
    const p = makeProduct(); p.uow.seed(REC, { note: 'server copy' }, 'r14');
    const o = ok(await p.apply({ base: 'r12', hints: { fields: ['note', 'Dr. Smith said hello'], allowedResolutions: ['keepMine', 'retry', 'discard'] } }), 'conflict');
    expect(o.envelope).toEqual({ schema: 'kiorly.sync.conflict/1', code: 'REVISION_MISMATCH', resource: REC, baseRevision: 'r12', serverRevision: 'r14',
      serverState: { note: 'server copy' }, fields: ['note'], allowedResolutions: ['keepMine', 'retry', 'discard'] });
    expect(p.stats.writes).toBe(0); expect(p.uow.peek(REC)).toEqual({ revision: 'r14', final: false, state: { note: 'server copy' } }); expect(p.uow.committedRecords()).toBe(0);
    ok(await p.apply({ base: 'r14' }), 'applied');
  });
  it('a clinical edit does not offer keepMine unless the caller lists it; a non-clinical one does', async () => {
    const c = makeProduct({ clinical: true }); c.uow.seed(REC, { note: 'x' }, 'r5');
    const e1 = ok(await c.apply({ base: 'r1' }), 'conflict').envelope;
    expect(e1.allowedResolutions).toEqual(['retry', 'discard']);
    const n = makeProduct({ clinical: false }); n.uow.seed(REC, { note: 'x' }, 'r5');
    expect(ok(await n.apply({ base: 'r1' }), 'conflict').envelope.allowedResolutions).toEqual(['keepMine', 'retry', 'discard']);
  });
  it('an existing record without a base revision is 428; only a non-clinical caller may opt out', async () => {
    const c = makeProduct({ clinical: true }); c.uow.seed(REC, { note: 'x' });
    ok(await c.apply({ revisionPolicy: 'optional-non-clinical' }), 'precondition_required');
    ok(await c.apply({}), 'precondition_required');
    expect(c.stats.writes).toBe(0);
    const n = makeProduct({ clinical: false }); n.uow.seed(REC, { note: 'x' });
    ok(await n.apply({}), 'precondition_required');
    ok(await n.apply({ key: 'op-0123456789abcdef-0009', revisionPolicy: 'optional-non-clinical' }), 'applied');
  });
  it('a deleted record is RESOURCE_GONE and a finalised one is ALREADY_FINAL, whatever the base says', async () => {
    const p = makeProduct();
    const gone = ok(await p.apply({ base: 'r1' }), 'conflict').envelope;
    expect(gone.code).toBe('RESOURCE_GONE'); expect(gone.serverRevision).toBeNull(); expect(gone.allowedResolutions).toEqual(['discard']);
    p.uow.seed(REC, { note: 'signed' }, 'r7', true);
    const fin = ok(await p.apply({ key: 'op-0123456789abcdef-0010', base: 'r7' }), 'conflict').envelope;
    expect(fin.code).toBe('ALREADY_FINAL'); expect(fin.allowedResolutions).toEqual(['discard']); expect(p.stats.writes).toBe(0);
  });
  it('a refused transition or a lost conditional write is a typed conflict, not an overwrite', async () => {
    const p = makeProduct(); p.uow.seed(REC, { note: 'x' });
    const t = ok(await p.writer.apply(p.req({ base: 'r1' }), async () => ({ outcome: 'conflict', code: 'STATE_TRANSITION_INVALID' })), 'conflict').envelope;
    expect(t.code).toBe('STATE_TRANSITION_INVALID'); expect(t.serverRevision).toBe('r1'); expect(t.allowedResolutions).toEqual(['discard']);
    await expect(p.writer.apply(p.req({ base: 'r1' }), async () => ({ outcome: 'conflict', code: 'OP_STALE' as never }))).rejects.toThrow('SYNC_CONFLICT_CODE_INVALID');
  });
  it('a base revision on an endpoint with no record is refused', async () => {
    const p = makeProduct();
    expect(ok(await p.writer.apply(p.req({ base: 'r1', resource: undefined }), p.edit('x')), 'invalid_request').code).toBe('BASE_REVISION_NOT_APPLICABLE');
  });
  it('the pure helper is compare-and-set by strict string equality', () => {
    const r = REC;
    expect(checkBaseRevision({ resource: r, baseRevision: 'r1', current: { revision: 'r1' } })).toEqual({ ok: true });
    expect(checkBaseRevision({ resource: r, baseRevision: 'R1', current: { revision: 'r1' } }).ok).toBe(false);
    expect(checkBaseRevision({ resource: r, baseRevision: '1', current: { revision: '01' } }).ok).toBe(false);
    expect(checkBaseRevision({ resource: r, baseRevision: null, current: null })).toEqual({ ok: true });
    expect(buildConflictEnvelope({ code: 'REVISION_MISMATCH', baseRevision: 'a', serverRevision: 'b', hints: { fields: Array.from({ length: 300 }, (_, i) => `f${i}`) } }).fields).toHaveLength(100);
  });
});

describe('apply: tenant and principal isolation, expiry', () => {
  it('the same key under another tenant or principal is a different key (no cross-scope replay)', async () => {
    const p = makeProduct();
    ok(await p.apply({}), 'applied');
    const other = { tenantId: 'tenant-b', principalId: 'user-1' };
    const o = ok(await p.writer.apply(p.req({ scope: other, resource: undefined }), async () => ({ outcome: 'applied', revision: 'b1', body: { b: true } })), 'applied');
    expect(o.replayed).toBe(false); expect(o.result.body).toEqual({ b: true });
    const o2 = ok(await p.writer.apply(p.req({ scope: { tenantId: 'tenant-a', principalId: 'user-2' }, resource: undefined }), async () => ({ outcome: 'applied', revision: 'x', body: { c: true } })), 'applied');
    expect(o2.replayed).toBe(false); expect(p.uow.committedRecords()).toBe(3);
    expect(ok(await p.apply({}), 'applied').replayed).toBe(true);
  });
  it('a key is unique per (tenant, principal): delimiter tricks do not collide', async () => {
    const p = makeProduct();
    await p.writer.apply(p.req({ scope: { tenantId: 'a', principalId: 'b|c' }, resource: undefined, headers: hdr(OP_ID) }), async () => ({ outcome: 'applied', revision: 'v1' }));
    const o = ok(await p.writer.apply(p.req({ scope: { tenantId: 'a|b', principalId: 'c' }, resource: undefined, headers: hdr(OP_ID) }), async () => ({ outcome: 'applied', revision: 'v2' })), 'applied');
    expect(o.replayed).toBe(false);
  });
  it('a record replays until its TTL and is treated as absent afterwards; the client parks operations older than 30 days first', async () => {
    const p = makeProduct(); p.uow.seed(REC, { note: 'start' });
    await p.apply({ base: 'r1' });
    p.clock.advance(MAX_OP_AGE_MS + DAY);
    expect(ok(await p.apply({ base: 'r1' }), 'applied').replayed).toBe(true);
    p.clock.advance(DEFAULT_IDEMPOTENCY_TTL_MS);
    // expired: the key is new again; the revision check still protects the record
    expect(ok(await p.apply({ base: 'r1' }), 'conflict').envelope.code).toBe('REVISION_MISMATCH');
    expect(p.stats.writes).toBe(1);
  });
  it('purgeExpired removes only expired records', async () => {
    const p = makeProduct(); p.uow.seed(REC, { note: 'start' });
    await p.apply({ base: 'r1' });
    expect(await p.uow.purgeExpired(p.clock.now() + DAY)).toBe(0);
    expect(await p.uow.purgeExpired(p.clock.now() + DEFAULT_IDEMPOTENCY_TTL_MS + 1)).toBe(1); expect(p.uow.committedRecords()).toBe(0);
  });
  it('TTL out of bounds fails closed at construction', () => {
    const uow = new MemorySyncUnitOfWork();
    for (const ttlMs of [MAX_OP_AGE_MS - 1, 367 * DAY, Number.NaN, 0, -1]) expect(() => createSyncWriter({ unitOfWork: uow, ttlMs })).toThrow(SyncContractConfigError);
    expect(() => createSyncWriter({ unitOfWork: undefined as never })).toThrow('SYNC_UNIT_OF_WORK_REQUIRED');
    expect(() => createSyncWriter({ unitOfWork: uow, ttlMs: MAX_OP_AGE_MS })).not.toThrow();
  });
});

describe('apply: online-only (class E) and refusals pass through', () => {
  it('an online-only endpoint refuses the replay channel before touching any store', async () => {
    const p = makeProduct();
    const o = ok(await p.writer.apply(p.req({ onlineOnly: true }), p.edit('x')), 'refused');
    expect(o).toMatchObject({ httpStatus: 403, code: 'ONLINE_ONLY_ENDPOINT' });
    expect(p.stats.writes).toBe(0); expect(p.uow.committedRecords()).toBe(0);
    expect(classifyHttpResponse(toHttpResponse(o))).toEqual({ status: 'rejected', code: 'ONLINE_ONLY_ENDPOINT', httpStatus: 403 });
    // even a malformed replay request is refused as online-only first
    expect(ok(await p.writer.apply(p.req({ onlineOnly: true, headers: { 'X-Kiorly-Sync-Contract': '1' } }), p.edit('x')), 'refused').code).toBe('ONLINE_ONLY_ENDPOINT');
  });
  it('a normal online call (no replay marker) to the same endpoint is not blocked by the kit', async () => {
    const p = makeProduct();
    ok(await p.writer.apply(p.req({ onlineOnly: true, headers: hdr(OP_ID, undefined, false) }), p.edit('x')), 'applied');
  });
  it("a product's typed refusal passes through unchanged, is never stored and does not park", async () => {
    const p = makeProduct(); p.uow.seed(REC, { note: 'x' });
    const o = ok(await p.writer.apply(p.req({ base: 'r1' }), async () => ({ outcome: 'refused', httpStatus: 422, code: 'NOT_ALLOWED' })), 'refused');
    expect(o).toMatchObject({ httpStatus: 422, code: 'NOT_ALLOWED' }); expect(p.uow.committedRecords()).toBe(0);
    expect(classifyHttpResponse(toHttpResponse(o))).toEqual({ status: 'rejected', code: 'NOT_ALLOWED', httpStatus: 422 });
    for (const httpStatus of [200, 401, 409, 412, 428, 429, 500]) {
      await expect(p.writer.apply(p.req({ base: 'r1' }), async () => ({ outcome: 'refused', httpStatus, code: 'X' }))).rejects.toThrow('SYNC_REFUSAL_STATUS_INVALID');
    }
    expect(p.uow.committedRecords()).toBe(0);
  });
  it('an applied status outside 2xx is a programming error and stores nothing', async () => {
    const p = makeProduct();
    await expect(p.writer.apply(p.req({}), async () => ({ outcome: 'applied', revision: 'r1', status: 409 }))).rejects.toThrow('SYNC_APPLIED_STATUS_INVALID');
    expect(p.uow.committedRecords()).toBe(0);
  });
});

describe('HTTP mapping matches what @kiorly/sync classifyHttpResponse expects', () => {
  it('applied, replayed, conflict, reused key, 428, invalid, in flight', async () => {
    const p = makeProduct(); p.uow.seed(REC, { note: 'start' }, 'r1');
    const first = classifyHttpResponse(toHttpResponse(await p.apply({ base: 'r1' })));
    expect(first).toEqual({ status: 'applied', revision: 'r2', replayed: false });
    expect(classifyHttpResponse(toHttpResponse(await p.apply({ base: 'r1' })))).toEqual({ status: 'applied', revision: 'r2', replayed: true });
    const conflict = classifyHttpResponse(toHttpResponse(await p.apply({ key: 'op-0123456789abcdef-0020', base: 'r1', body: { note: 'z' } })));
    expect(conflict.status).toBe('conflict');
    const env = parseConflictEnvelope((conflict as { envelope: unknown }).envelope);
    expect(env).toMatchObject({ code: 'REVISION_MISMATCH', baseRevision: 'r1', serverRevision: 'r2', resource: REC });
    expect(effectiveResolutions(env, { clinical: true })).toEqual(['retry', 'discard']);
    expect(classifyHttpResponse(toHttpResponse(await p.apply({ base: 'r2', body: { note: 'other' } })))).toEqual({ status: 'rejected', code: 'IDEMPOTENCY_KEY_REUSED', httpStatus: 409 });
    expect(classifyHttpResponse(toHttpResponse(await p.apply({ key: 'op-0123456789abcdef-0021' })))).toEqual({ status: 'rejected', code: 'PRECONDITION_REQUIRED', httpStatus: 428 });
    expect(classifyHttpResponse(toHttpResponse(await p.apply({ key: 'short' })))).toEqual({ status: 'rejected', code: 'IDEMPOTENCY_KEY_INVALID', httpStatus: 400 });
    expect(classifyHttpResponse(toHttpResponse({ kind: 'in_flight' }))).toEqual({ status: 'retry', httpStatus: 503, code: 'IDEMPOTENCY_IN_FLIGHT', retryAfterMs: 1000 });
  });
  it('every conflict code parses back to itself and no body carries a message or an echo of the request', async () => {
    for (const code of ['RESOURCE_GONE', 'ALREADY_FINAL', 'STATE_TRANSITION_INVALID', 'REVISION_MISMATCH'] as const) {
      const env = buildConflictEnvelope({ code, resource: REC, baseRevision: 'r1', serverRevision: 'r2' });
      expect(parseConflictEnvelope(toHttpResponse({ kind: 'conflict', envelope: env }).body).code).toBe(code);
    }
    for (const o of [{ kind: 'key_reused' }, { kind: 'in_flight' }, { kind: 'precondition_required' }, { kind: 'invalid_request', code: 'BASE_REVISION_INVALID' }] as SyncOutcome[]) {
      expect(Object.keys(toHttpResponse(o).body as object)).toEqual(['code']);
    }
  });
  it('a store that cannot block reports in_flight: a retryable 503, never a 409 (which the client would park)', async () => {
    const p = makeProduct();
    const uow: SyncUnitOfWork<MemorySyncTransaction> = { run: (fn) => p.uow.run((tx) => fn({ ...tx, idempotency: { ...tx.idempotency, begin: async (): Promise<BeginOutcome> => ({ kind: 'in_flight' }), complete: tx.idempotency.complete } })) };
    const w = createSyncWriter({ unitOfWork: uow });
    const o = ok(await w.apply(p.req({}), async () => { throw new Error('must not run'); }), 'in_flight');
    expect(toHttpResponse(o)).toMatchObject({ status: 503, headers: { 'Retry-After': '1' } });
  });
  it('204 carries no body', () => {
    expect(toHttpResponse({ kind: 'applied', replayed: false, result: { status: 204, revision: 'r3', body: { x: 1 } } })).toEqual({ status: 204, headers: { 'X-Kiorly-Sync-Contract': '1', 'X-Kiorly-Revision': 'r3' } });
  });
});

describe('no payload in observations or errors', () => {
  it('observations carry enumerations and a digest only', async () => {
    const p = makeProduct(); p.uow.seed(REC, { note: 'SYNTHETIC-SECRET-NOTE' });
    await p.apply({ base: 'r1', body: { note: 'SYNTHETIC-SECRET-NOTE' } }); await p.apply({ base: 'r1', body: { note: 'SYNTHETIC-SECRET-NOTE' } }); await p.apply({ key: 'op-0123456789abcdef-0030', base: 'r1', body: { note: 'SYNTHETIC-SECRET-NOTE' } });
    const text = JSON.stringify(p.observed);
    for (const secret of [OP_ID, 'SYNTHETIC-SECRET-NOTE', SCOPE.tenantId, SCOPE.principalId, 'enc-1', 'r1', 'r2']) expect(text).not.toContain(secret);
    expect(p.observed).toHaveLength(3);
    expect(p.observed[0]).toEqual({ outcome: 'applied', replayed: false, clinical: true, keyDigest: keyDigest(SCOPE.tenantId, SCOPE.principalId, OP_ID) });
  });
  it('a throwing observer never changes a write', async () => {
    const uow = new MemorySyncUnitOfWork();
    const w = createSyncWriter({ unitOfWork: uow, onOutcome: () => { throw new Error('metrics down'); } });
    const p = makeProduct();
    expect(ok(await w.apply(p.req({}), async () => ({ outcome: 'applied', revision: 'r1' })), 'applied').replayed).toBe(false);
  });
  it('configuration errors carry a code only', async () => {
    const p = makeProduct();
    const e = await p.writer.apply(p.req({ scope: { tenantId: '', principalId: 'u' } }), p.edit('x')).catch((x) => x);
    expect(e).toBeInstanceOf(SyncContractConfigError); expect(e.message).toBe('SYNC_SCOPE_REQUIRED');
  });
});
