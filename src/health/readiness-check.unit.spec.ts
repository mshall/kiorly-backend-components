import { describe, expect, it, jest } from '@jest/globals';
import { authKeyReadinessCheck, runReadinessChecks, type ReadinessCheck } from './readiness-check';
import { createSchemaGateCheck, prismaAppliedMigrations } from './schema-gate';
import { AuthKeyReadiness } from '../auth/auth-readiness';

/** E2-T2 (risk 4): a dependency that is down is never a green answer. Every check is pure or takes its inputs as arguments. */
const ok = (name: string): ReadinessCheck => ({ name, check: () => ({ ok: true }) });
const bad = (name: string, code: string): ReadinessCheck => ({ name, check: async () => ({ ok: false, code }) });

describe('runReadinessChecks', () => {
  it('no checks is ok with no results (existing roles: nothing to add to the answer)', async () => {
    expect(await runReadinessChecks([])).toEqual({ ok: true, results: [] });
  });
  it('all ok is ok and lists names only', async () => {
    expect(await runReadinessChecks([ok('a'), ok('b')])).toEqual({ ok: true, results: [{ name: 'a', ok: true }, { name: 'b', ok: true }] });
  });
  it('the first failing check in registration order decides the code; every check still runs', async () => {
    const spy = jest.fn(() => ({ ok: true as const }));
    const r = await runReadinessChecks([ok('a'), bad('auth', 'AUTH_UNAVAILABLE'), bad('schema', 'SCHEMA_BEHIND'), { name: 'c', check: spy }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('AUTH_UNAVAILABLE');
    expect(spy).toHaveBeenCalled();
    expect(r.results.map((x) => x.ok)).toEqual([true, false, false, true]);
  });
  it('a check that throws is not ready with the generic code, and its message never leaks into the result', async () => {
    const r = await runReadinessChecks([{ name: 'boom', check: () => { throw new Error('secret connection string'); } }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('NOT_READY');
    expect(JSON.stringify(r)).not.toContain('secret');
  });
  it('a check that never answers is bounded by the timeout and counts as not ready', async () => {
    const r = await runReadinessChecks([{ name: 'hang', check: () => new Promise(() => undefined) }], 20);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.code).toBe('NOT_READY');
  });
  it('a code that is not an upper-case token is replaced by NOT_READY (no free text on the wire)', async () => {
    const r = await runReadinessChecks([bad('x', 'database at 10.0.0.1 refused')]);
    if (!r.ok) expect(r.code).toBe('NOT_READY');
    expect(r.ok).toBe(false);
  });
});

describe('authKeyReadinessCheck', () => {
  const mk = () => { let t = 1000; const r = new AuthKeyReadiness({ issuers: ['access'], hardExpiryMs: 60_000, now: () => t }); return { r, advance: (ms: number) => { t += ms; } }; };
  it('WARMING, DEGRADED and UNAVAILABLE are all not ready with AUTH_UNAVAILABLE; only READY is ok', async () => {
    const { r, advance } = mk();
    const c = authKeyReadinessCheck(r);
    expect(await c.check()).toEqual({ ok: false, code: 'AUTH_UNAVAILABLE' });
    r.recordSuccess('access');
    expect(await c.check()).toEqual({ ok: true });
    r.recordFailure('access');
    expect(await c.check()).toEqual({ ok: false, code: 'AUTH_UNAVAILABLE' });
    r.recordSuccess('access'); advance(60_000);
    expect(await c.check()).toEqual({ ok: false, code: 'AUTH_UNAVAILABLE' });
  });
});

describe('schema gate', () => {
  const clock = () => { let t = 0; return { now: () => t, advance: (ms: number) => { t += ms; } }; };
  it('ok only when every required migration is applied', async () => {
    const c = createSchemaGateCheck({ required: ['m1', 'm2'], loadApplied: async () => ['m1', 'm2', 'm3'], now: clock().now });
    expect(await c.check()).toEqual({ ok: true });
  });
  it('a missing migration is SCHEMA_BEHIND (distinct from NOT_READY)', async () => {
    const c = createSchemaGateCheck({ required: ['m1', 'm2'], loadApplied: async () => ['m1'], now: clock().now });
    expect(await c.check()).toEqual({ ok: false, code: 'SCHEMA_BEHIND' });
  });
  it('an unreadable migration table is NOT_READY, never ok and never SCHEMA_BEHIND', async () => {
    const c = createSchemaGateCheck({ required: ['m1'], loadApplied: async () => { throw new Error('relation does not exist'); }, now: clock().now });
    expect(await c.check()).toEqual({ ok: false, code: 'NOT_READY' });
  });
  it('an empty required list is refused at construction (a gate that checks nothing is a fake green)', () => {
    expect(() => createSchemaGateCheck({ required: [], loadApplied: async () => [], now: clock().now })).toThrow();
  });
  it('positive answers are cached for the ttl only; negative answers are never cached and recovery is seen at once', async () => {
    const c = clock();
    let applied = ['m1'];
    const load = jest.fn(async () => applied);
    const gate = createSchemaGateCheck({ required: ['m1', 'm2'], loadApplied: load, ttlMs: 1000, now: c.now });
    expect(await gate.check()).toEqual({ ok: false, code: 'SCHEMA_BEHIND' });
    expect(await gate.check()).toEqual({ ok: false, code: 'SCHEMA_BEHIND' });
    expect(load).toHaveBeenCalledTimes(2);
    applied = ['m1', 'm2'];
    expect(await gate.check()).toEqual({ ok: true });
    expect(await gate.check()).toEqual({ ok: true });
    expect(load).toHaveBeenCalledTimes(3);
    c.advance(1000);
    await gate.check();
    expect(load).toHaveBeenCalledTimes(4);
  });
  it('a backward clock step cannot stretch the positive cache (hardening)', async () => {
    const c = { t: 10_000 };
    let applied = ['m1'];
    const load = jest.fn(async () => applied);
    const gate = createSchemaGateCheck({ required: ['m1'], loadApplied: load, ttlMs: 1000, now: () => c.t });
    await gate.check();
    c.t = 0;
    applied = [];
    expect(await gate.check()).toEqual({ ok: false, code: 'SCHEMA_BEHIND' });
  });
  it('prismaAppliedMigrations reads finished, not rolled back, names only', async () => {
    const q = jest.fn(async () => [{ migration_name: 'm1' }, { migration_name: 'm2' }]);
    expect(await prismaAppliedMigrations({ $queryRaw: q } as never)()).toEqual(['m1', 'm2']);
    expect(q).toHaveBeenCalledTimes(1);
  });
});
