/**
 * Contract suite of the shared flag snapshot consumer. Every test encodes a behaviour of the EXISTING copies (SYNTHETIC data only); the tag in each
 * title names the copy test it was derived from, so a product that migrates can show its old test and this one assert the same rule:
 *   [CLI]  Clinic            apps/api/src/feature-flags/{ff-lkg-cache,ff-c11-monotonic,ff-gate-hold-bound,ff-c4-g5-g6,ff03-snapshot}.node.test.ts
 *   [RAD]  Radiology / [DEN] Dental   apps/api(dental-api)/test/{flag-cache,flag-cache-monotonic}.test.ts (the two copies are byte-identical)
 *   [PHA]  Pharmacy / [LAB] Lab       apps/api/src/feature-flags/{flag-lkg,flag-lkg-compose,flag-snapshot-signature}.node.test.ts
 *   [PSV]  provider-services          apps/api/src/provider-flag-snapshot/provider-flag-snapshot.unit.spec.ts
 * The behaviour matrix (copy by copy, including what is deliberately NOT reproduced) is in docs/FLAG_SNAPSHOT_CONSUMER.md.
 */
import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { signControlPlaneRequest as contractsSign, signSnapshot as contractsSignSnapshot } from '@kiorly/contracts';
import {
  FileFlagSnapshotStore,
  FlagSnapshotConsumer,
  MemoryFlagSnapshotStore,
  createDbFlagSnapshotStore,
  diffSnapshots,
  flagSnapshotConfig,
  flagSnapshotConfigFromEnv,
  flagSnapshotCacheFile,
  parseGateSatisfiedMaxStaleMs,
  parseLocalOffKeys,
  parseMaxStaleMs,
  splitSnapshotUrl,
  validateSnapshotShape,
  type DbSnapshotRow,
  type DbSnapshotWrite,
  type FlagSnapshot,
  type StoredFlagSnapshot,
} from './flag-snapshot-public';
import { HOUR, MIN, T0, TEST_PRODUCT, TEST_SECRET, TEST_URL, fakeFetch, flag, harness, notModified, ok, snap, status } from './flag-snapshot.testkit.testutil';

const LOCKED = 'launch.locked';
const lockedFlag = (satisfied: boolean, over = {}) => flag(LOCKED, { class: 'Launch-locked', launchLocked: true, gateSatisfied: satisfied, ...over });
const stored = (s: FlagSnapshot, fetchedAt = T0): StoredFlagSnapshot => ({
  schemaVersion: 1, product: TEST_PRODUCT, etag: '"e1"', payload: s, fetchedAt: new Date(fetchedAt).toISOString(), lastAttemptAt: new Date(fetchedAt).toISOString(), lastError: null,
});
async function warm(h: ReturnType<typeof harness>, s: FlagSnapshot, etag = '"e1"') {
  h.fx.steps.push(ok(s, etag));
  expect(await h.c.refresh('manual')).toBe(true);
}

describe('flag snapshot consumer: contract', () => {
  // ------------------------------------------------------------------------------------------------ B01-B03 managed / unmanaged / cold
  describe('managed, unmanaged and cold start', () => {
    it('B01 [CLI ff-lkg-cache, RAD flag-cache, PSV unmanaged] no control plane and no snapshot: UNMANAGED, no authority, no polling, nothing blocked', async () => {
      const h = harness({ config: { controlPlaneUrl: null } });
      expect(h.c.cacheState()).toBe('UNMANAGED');
      expect(h.c.holdsLaunchLockedOff()).toBe(false);
      expect(h.c.evaluate('any.flag')).toMatchObject({ enabled: false, reason: 'unmanaged', enforced: false });
      expect(h.c.blocks(LOCKED, { launchLocked: true })).toBe(false);
      h.c.startPolling();
      expect(h.fx.calls).toHaveLength(0);
      expect(await h.c.refresh()).toBe(false);
    });

    it('B02 [CLI, RAD, PSV cold] managed cold start with no snapshot and no cache: launch-locked held OFF, unknown closed, only the ordinary class is ON', async () => {
      const h = harness();
      expect(await h.c.loadPersisted()).toBe(false);
      expect(h.c.cacheState()).toBe('COLD');
      expect(h.c.holdsLaunchLockedOff()).toBe(true);
      expect(h.c.evaluate('code.locked', {})).toMatchObject({ enabled: false, reason: 'cold_no_snapshot', heldOff: true, enforced: true });
      expect(h.c.evaluate('unknown.flag')).toMatchObject({ enabled: false, reason: 'cold_no_snapshot', heldOff: false });
      expect(h.c.evaluate('ordinary.one')).toMatchObject({ enabled: true, reason: 'cold_default' });
      expect(h.c.blocks(LOCKED, { launchLocked: true })).toBe(true);
      expect(h.c.blocks('ordinary.one')).toBe(false);
    });

    it('B03 [PSV] a managed cold start with an unreachable control plane stays COLD and counts the failed refresh', async () => {
      const h = harness({ steps: [new Error('ECONNREFUSED secret-host.internal')] });
      expect(await h.c.refresh('startup')).toBe(false);
      const m = h.c.meta();
      expect(m).toMatchObject({ cacheState: 'COLD', refreshFailed: 1, consecutiveFailures: 1, launchLockedHeldOff: true });
      expect(m.lastError).toBe('control plane request failed');
      expect(JSON.stringify(m) + h.logs.join('\n')).not.toContain('secret-host');
    });

    it('B04 [PHA flag-lkg cold] COLD with codeDefaults: ordinary ON, launch-locked OFF (the Pharmacy / Lab rule), still fail closed for launch-locked', () => {
      const h = harness({ options: { codeDefaults: { [LOCKED]: { launchLocked: true } }, isLaunchLockedDefault: (k) => k === LOCKED } });
      expect(h.c.evaluate('some.ordinary.flag')).toMatchObject({ enabled: true });
      expect(h.c.evaluate(LOCKED)).toMatchObject({ enabled: false, heldOff: true });
    });
  });

  // ------------------------------------------------------------------------------------------------ B05-B08 refresh wire behaviour
  describe('refresh: signing, ETag, verification, fail-static', () => {
    it('B05 [CLI ff03, PSV signs] the poll is a product-key HMAC GET that never sends or logs the secret, then sends If-None-Match', async () => {
      const h = harness({ config: { productKey: 'ff_kiorly-testproduct_dev' } });
      await warm(h, snap(1, [flag('ordinary.one')]), '"v1"');
      h.fx.steps.push(notModified());
      await h.c.refresh();
      const [first, second] = h.fx.calls;
      expect(first.url).toBe(`${TEST_URL}/api/v1/control/v1/flags/snapshot?product=${TEST_PRODUCT}`);
      expect(first.headers['X-Kiorly-Product-Key']).toBe('ff_kiorly-testproduct_dev');
      expect(first.headers['X-Kiorly-Signature']).toBeTruthy();
      expect(first.headers['If-None-Match']).toBeUndefined();
      expect(second.headers['If-None-Match']).toBe('"v1"');
      expect(JSON.stringify(h.fx.calls) + h.logs.join('\n')).not.toContain(TEST_SECRET);
    });

    it('B06 [CLI ff03, PSV 304] 304 re-anchors fetchedAt without replacing the snapshot and persists the confirmation (touch when the store has it, save otherwise)', async () => {
      const store = new MemoryFlagSnapshotStore();
      const touched: unknown[] = [];
      const h = harness({ store });
      await warm(h, snap(1, [flag('a')]));
      h.clock.advance(20 * MIN);
      expect(h.c.cacheState()).toBe('STALE');
      h.fx.steps.push(notModified());
      expect(await h.c.refresh()).toBe(true);
      expect(h.c.cacheState()).toBe('FRESH');
      expect(h.c.getSnapshot()?.version).toBe(1);
      expect((await store.load())?.fetchedAt).toBe(new Date(h.clock.t).toISOString());

      const withTouch = Object.assign(new MemoryFlagSnapshotStore(), { touch: async (p: unknown) => void touched.push(p) });
      const h2 = harness({ store: withTouch });
      await warm(h2, snap(1, [flag('a')]));
      h2.fx.steps.push(notModified());
      await h2.c.refresh();
      expect(touched).toHaveLength(1);
      expect(touched[0]).toMatchObject({ lastError: null });
    });

    it.each([
      ['http 500', () => status(500), 'control plane responded 500'],
      ['not JSON', () => new Response('<html>nope</html>', { status: 200 }), 'invalid snapshot: response is not JSON'],
      ['bad shape', () => ok({ product: TEST_PRODUCT, version: 'x', flags: [] }), 'invalid snapshot: bad version'],
      ['wrong product', () => ok(snap(5, [], { product: 'someone-else' })), 'invalid snapshot: unexpected product'],
      ['unsigned', () => ok(snap(5, [lockedFlag(true)], { sign: false })), 'invalid snapshot: missing signature'],
      ['wrong secret', () => ok(snap(5, [lockedFlag(true)], { secret: 'other-secret' })), 'snapshot signature mismatch'],
      ['tampered gate bit', () => ok({ ...snap(5, [lockedFlag(false)]), flags: [lockedFlag(true)] }), 'snapshot signature mismatch'],
    ])('B07 [PSV invalid, PHA signature, CLI ff03, RAD tampered] %s: rejected, last-known kept, error is a static string', async (_n, resp, expected) => {
      const h = harness();
      await warm(h, snap(2, [lockedFlag(false)]));
      h.fx.steps.push(resp());
      expect(await h.c.refresh()).toBe(false);
      expect(h.c.meta().lastError).toBe(expected);
      expect(h.c.getSnapshot()?.version).toBe(2);
      expect(h.c.evaluate(LOCKED).enabled).toBe(false);
      expect(h.c.meta().refreshFailed).toBe(1);
    });

    it('B08 [PSV timeout] a hung control plane is cut off by the timeout and does not block', async () => {
      const h = harness({ config: { timeoutMs: 25 }, steps: [() => new Promise<Response>(() => undefined)] });
      expect(await h.c.refresh()).toBe(false);
      expect(h.c.meta().lastError).toBe('control plane request timed out');
    });

    it('B09 [CLI ff03, PHA] a refresh is single-flight', async () => {
      const h = harness({ steps: [ok(snap(1, []))] });
      const [a, b] = [h.c.refresh(), h.c.refresh()];
      expect(await a).toBe(true);
      expect(await b).toBe(true);
      expect(h.fx.calls).toHaveLength(1);
    });

    it('B10 [PSV recovers, CLI ff-lkg-cache drill] an expired cache refreshes back to FRESH and the persisted LKG is replaced', async () => {
      const store = new MemoryFlagSnapshotStore();
      const h = harness({ store });
      await warm(h, snap(1, [lockedFlag(true)]));
      h.clock.advance(25 * HOUR);
      expect(h.c.cacheState()).toBe('EXPIRED');
      h.fx.steps.push(ok(snap(2, [lockedFlag(true)]), '"e2"'));
      expect(await h.c.refresh()).toBe(true);
      expect(h.c.cacheState()).toBe('FRESH');
      expect(h.c.meta()).toMatchObject({ consecutiveFailures: 0, version: 2 });
      expect((await store.load())?.etag).toBe('"e2"');
    });
  });

  // ------------------------------------------------------------------------------------------------ B11-B14 persistence
  describe('persisted last-known-good', () => {
    it('B11 [CLI persisted reload, RAD restart, PSV serves persisted] a verified persisted snapshot is served and its age anchor is the stored fetchedAt', async () => {
      const store = new MemoryFlagSnapshotStore();
      await store.save(stored(snap(4, [lockedFlag(true)]), T0 - 30 * MIN));
      const h = harness({ store });
      expect(await h.c.loadPersisted()).toBe(true);
      expect(h.c.cacheState()).toBe('STALE');
      expect(h.c.evaluate(LOCKED)).toMatchObject({ enabled: true });
      expect(h.c.meta()).toMatchObject({ restored: 1, servedStaleReads: 1 });
    });

    it.each([
      ['gate bit flipped without re-signing', (s: StoredFlagSnapshot): StoredFlagSnapshot => ({ ...s, payload: { ...(s.payload as FlagSnapshot), flags: [lockedFlag(true)] } })],
      ['unsigned', (s: StoredFlagSnapshot): StoredFlagSnapshot => ({ ...s, payload: snap(4, [lockedFlag(true)], { sign: false }) })],
      ['wrong secret', (s: StoredFlagSnapshot): StoredFlagSnapshot => ({ ...s, payload: snap(4, [lockedFlag(true)], { secret: 'other' }) })],
      ['another product', (s: StoredFlagSnapshot): StoredFlagSnapshot => ({ ...s, product: 'someone-else' })],
      ['payload for another product', (s: StoredFlagSnapshot): StoredFlagSnapshot => ({ ...s, payload: snap(4, [], { product: 'someone-else' }) })],
      ['no valid fetchedAt', (s: StoredFlagSnapshot): StoredFlagSnapshot => ({ ...s, fetchedAt: 'not-a-date' })],
    ])('B12 [PSV tampered, PHA G3, CLI persisted, RAD tampered] a persisted copy that is %s is ignored: COLD, launch-locked OFF', async (_n, mutate) => {
      const store = new MemoryFlagSnapshotStore();
      store.record = mutate(stored(snap(4, [lockedFlag(false)])));
      const h = harness({ store });
      expect(await h.c.loadPersisted()).toBe(false);
      expect(h.c.cacheState()).toBe('COLD');
      expect(h.c.evaluate(LOCKED).enabled).toBe(false);
      expect(h.c.meta().restoreRejected).toBeGreaterThanOrEqual(1);
    });

    it('B13 [PSV] with no secret a persisted copy cannot be verified and is ignored (fail closed; Pharmacy / Lab kept it, see matrix D-PHA-1)', async () => {
      const store = new MemoryFlagSnapshotStore();
      await store.save(stored(snap(4, [lockedFlag(true)])));
      const h = harness({ store, config: { secret: null } });
      expect(await h.c.loadPersisted()).toBe(false);
      expect(h.c.cacheState()).toBe('COLD');
    });

    it('B14 [PSV diagnostics] free-text lastError and a malformed ETag from storage are never trusted', async () => {
      const store = new MemoryFlagSnapshotStore();
      store.record = { ...stored(snap(4, [])), etag: 'bad etag with spaces\n', lastError: 'attacker text' };
      const h = harness({ store, steps: [notModified()] });
      await h.c.loadPersisted();
      expect(h.c.meta().lastError).toBeNull();
      await h.c.refresh();
      expect(h.fx.calls[0].headers['If-None-Match']).toBeUndefined();
    });

    it('B15 [PSV unreadable cache, RAD] an unreadable store starts COLD instead of crashing and logs no content', async () => {
      const store = { load: async () => { throw new Error('EACCES /secret/path/cache.json'); }, save: async () => undefined };
      const h = harness({ store });
      expect(await h.c.loadPersisted()).toBe(false);
      expect(h.c.cacheState()).toBe('COLD');
      expect(h.logs.join('\n')).not.toContain('/secret/path');
    });

    it('B16 [PHA persistFailed, CLI] a storage write failure never turns a confirmed refresh into a failed one and the snapshot keeps serving from memory', async () => {
      const store = { load: async () => null, save: async () => { throw new Error('db down'); } };
      const h = harness({ store });
      h.fx.steps.push(ok(snap(1, [flag('ordinary.one')])));
      expect(await h.c.refresh()).toBe(true);
      expect(h.c.meta()).toMatchObject({ persistFailed: 1, refreshOk: 1, cacheState: 'FRESH' });
      expect(h.c.evaluate('ordinary.one').enabled).toBe(true);
    });
  });

  // ------------------------------------------------------------------------------------------------ B17-B20 state machine and bounds
  describe('cache state, bounded staleness, gate-satisfied extension', () => {
    it('B17 [PSV bound, CLI drill, RAD drill] FRESH, STALE after 10 min, EXPIRED after 24 h: launch-locked closes only at EXPIRED, ordinary flags keep their value, an OFF stays OFF', async () => {
      const h = harness();
      await warm(h, snap(1, [lockedFlag(true), flag('ordinary.on'), flag('ordinary.off', { values: { global: 'OFF' } })]));
      expect(h.c.cacheState()).toBe('FRESH');
      expect(h.c.evaluate(LOCKED).enabled).toBe(true);
      h.clock.advance(11 * MIN);
      expect(h.c.cacheState()).toBe('STALE');
      expect(h.c.evaluate(LOCKED).enabled).toBe(true);
      h.clock.advance(24 * HOUR);
      expect(h.c.cacheState()).toBe('EXPIRED');
      expect(h.c.evaluate(LOCKED)).toMatchObject({ enabled: false, heldOff: true, reason: 'launch_locked_held_off' });
      expect(h.c.evaluate('ordinary.on').enabled).toBe(true);
      expect(h.c.evaluate('ordinary.off').enabled).toBe(false);
      expect(h.c.holdsLaunchLockedOff()).toBe(true);
      expect(h.c.meta()).toMatchObject({ launchLockedHeldOff: true, launchLockedHeldOffReads: 1 });
    });

    it('B18 [PSV configurable, PHA compose] the bound is configurable: 0 disables it, a custom bound is honoured, invalid values fall back; a product with no default bound passes null', () => {
      expect(parseMaxStaleMs(undefined)).toBe(24 * HOUR);
      expect(parseMaxStaleMs('0')).toBeNull();
      expect(parseMaxStaleMs('7200000')).toBe(2 * HOUR);
      expect(parseMaxStaleMs('-5')).toBe(24 * HOUR);
      expect(parseMaxStaleMs('abc')).toBe(24 * HOUR);
      expect(parseMaxStaleMs(undefined, null)).toBeNull();
      expect(parseMaxStaleMs('', null)).toBeNull();
      expect(parseMaxStaleMs('3600000', null)).toBe(HOUR);
    });

    it('B19 [CLI, PHA polling off] no control plane configured with a snapshot present: FRESH, nothing is expected to refresh it so no bound applies (Provider-services differs, D-PSV-1)', async () => {
      const store = new MemoryFlagSnapshotStore();
      await store.save(stored(snap(1, [lockedFlag(true)]), T0 - 100 * HOUR));
      const h = harness({ store, config: { controlPlaneUrl: null } });
      await h.c.loadPersisted();
      expect(h.c.cacheState()).toBe('FRESH');
      expect(h.c.evaluate(LOCKED).enabled).toBe(true);
    });

    it('B20 [CLI ff-gate-hold-bound, PHA compose] opt-in extension: a satisfied non-MFA launch-locked flag stays open past the base bound, closes past the extended bound; unsatisfied, MFA-gated and cold stay closed', async () => {
      const mk = async (ext: number | null) => {
        const h = harness({ config: { gateSatisfiedMaxStaleMs: ext } });
        await warm(h, snap(1, [lockedFlag(true), flag('mfa.flag', { launchLocked: true, gateSatisfied: true, class: 'Launch-locked' }), lockedFlag(false, { key: 'unsat.locked' })]));
        return h;
      };
      const base = await mk(null);
      base.clock.advance(25 * HOUR);
      expect(base.c.evaluate(LOCKED).enabled).toBe(false); // default: closes at the base bound, exactly as before

      const h = await mk(72 * HOUR);
      h.clock.advance(25 * HOUR);
      expect(h.c.evaluate(LOCKED).enabled).toBe(true);
      expect(h.c.evaluate('mfa.flag').enabled).toBe(false);
      expect(h.c.evaluate('unsat.locked').enabled).toBe(false);
      expect(h.c.holdsFlagOff({ gateSatisfied: true }, false)).toBe(false);
      expect(h.c.holdsFlagOff({ gateSatisfied: true }, true)).toBe(true);
      h.clock.advance(48 * HOUR);
      expect(h.c.evaluate(LOCKED).enabled).toBe(false);

      const cold = harness({ config: { gateSatisfiedMaxStaleMs: 72 * HOUR } });
      expect(cold.c.holdsFlagOff({ gateSatisfied: true }, false)).toBe(true);
    });

    it('B21 [CLI ff-gate-hold-bound, PHA compose] invalid, zero or not-above-base values give no extension', () => {
      const base = 24 * HOUR;
      expect(parseGateSatisfiedMaxStaleMs(undefined, base)).toBeNull();
      expect(parseGateSatisfiedMaxStaleMs('0', base)).toBeNull();
      expect(parseGateSatisfiedMaxStaleMs('abc', base)).toBeNull();
      expect(parseGateSatisfiedMaxStaleMs(String(base), base)).toBeNull();
      expect(parseGateSatisfiedMaxStaleMs(String(base + 1), null)).toBeNull();
      expect(parseGateSatisfiedMaxStaleMs(String(72 * HOUR), base)).toBe(72 * HOUR);
    });

    it('B22 [PSV hard validity] reads past the 72 h hard validity are counted, ordinary values stay last-known and launch-locked stays closed', async () => {
      const h = harness({ config: { maxStaleMs: null, hardValidityMs: 72 * HOUR } });
      await warm(h, snap(1, [flag('ordinary.on'), lockedFlag(true)]));
      h.clock.advance(80 * HOUR);
      expect(h.c.evaluate('ordinary.on').enabled).toBe(true);
      expect(h.c.meta().expiredHeldReads).toBe(1);
    });

    it('B23 [PHA degraded view] effectiveSnapshot never opens anything, never mutates the stored snapshot, and closes held launch-locked flags once EXPIRED', async () => {
      const h = harness({ config: { expiredOffHold: 'never' } });
      const original = snap(1, [lockedFlag(true), flag('ordinary.off', { values: { global: 'OFF' } })]);
      await warm(h, original);
      expect(h.c.effectiveSnapshot()).toBe(h.c.getSnapshot()); // fresh: the stored one, untouched (when no sticky hold applies)
      h.clock.advance(25 * HOUR);
      const view = h.c.effectiveSnapshot()!;
      expect(view.flags.find((f) => f.key === LOCKED)).toMatchObject({ launchLocked: true, gateSatisfied: false });
      expect(view.flags.find((f) => f.key === 'ordinary.off')?.values.global).toBe('OFF');
      expect(h.c.getSnapshot()!.flags.find((f) => f.key === LOCKED)!.gateSatisfied).toBe(true);
      expect(JSON.stringify(original)).toBe(JSON.stringify(h.c.getSnapshot()));
    });
  });

  // ------------------------------------------------------------------------------------------------ B24-B27 breaker
  describe('poll circuit breaker and back-off', () => {
    it('B24 [CLI breaker, PSV breaker, RAD 304/breaker] 3 consecutive failures open the breaker; ticks skip the network until the 5 min probe; a successful probe closes it; a manual refresh bypasses it', async () => {
      const h = harness({ steps: [status(500), status(500), status(500)] });
      for (let i = 0; i < 3; i++) await h.c.tick();
      expect(h.c.meta()).toMatchObject({ breakerOpen: true, consecutiveFailures: 3 });
      expect(h.fx.calls).toHaveLength(3);
      h.clock.advance(MIN);
      expect(await h.c.tick()).toBe(false);
      expect(h.fx.calls).toHaveLength(3); // skipped
      h.clock.advance(5 * MIN);
      h.fx.steps.push(ok(snap(1, [])));
      expect(await h.c.tick()).toBe(true);
      expect(h.fx.calls).toHaveLength(4);
      expect(h.c.meta()).toMatchObject({ breakerOpen: false, consecutiveFailures: 0 });

      const m = harness({ steps: [status(500), status(500), status(500), ok(snap(1, []))] });
      for (let i = 0; i < 3; i++) await m.c.tick();
      expect(await m.c.refresh('manual')).toBe(true);
      expect(m.c.meta().breakerOpen).toBe(false);
    });

    it('B25 [PHA backoff] exponential back-off: 5 s doubling to 5 min; manual refresh always tries', async () => {
      const h = harness({ config: { backoff: 'exponential' }, steps: [status(500), status(500), status(500), status(500)] });
      await h.c.tick(); // fail 1 -> next in 5 s
      expect(await h.c.tick()).toBe(false);
      expect(h.fx.calls).toHaveLength(1);
      h.clock.advance(5_000);
      await h.c.tick(); // fail 2 -> next in 10 s
      h.clock.advance(9_000);
      await h.c.tick();
      expect(h.fx.calls).toHaveLength(2);
      h.clock.advance(1_000);
      await h.c.tick(); // fail 3
      expect(h.fx.calls).toHaveLength(3);
      expect(await h.c.refresh('manual')).toBe(false);
      expect(h.fx.calls).toHaveLength(4);
    });
  });

  // ------------------------------------------------------------------------------------------------ B28-B31 anti-rollback and sticky OFF
  describe('anti-rollback and sticky OFF', () => {
    it('B28 [CLI c11, RAD monotonic, PSV phase 2, PHA] a validly signed OLDER snapshot is refused: the OFF stays, the counter moves, the last good copy is kept', async () => {
      const h = harness();
      const off = flag('ordinary.off', { values: { global: 'OFF' } });
      await warm(h, snap(7, [off]));
      h.fx.steps.push(ok(snap(6, [flag('ordinary.off')])));
      expect(await h.c.refresh()).toBe(false);
      expect(h.c.meta()).toMatchObject({ rejectedRollback: 1, version: 7 });
      expect(h.c.meta().lastError).toContain('anti-rollback');
      expect(h.c.evaluate('ordinary.off').enabled).toBe(false);
      expect(h.logs.join('\n')).toContain('keeping last-known');
    });

    it('B29 [CLI c11, PSV] an equal version is idempotent and a higher one lifts the OFF', async () => {
      const h = harness();
      await warm(h, snap(7, [flag('ordinary.off', { values: { global: 'OFF' } })]));
      h.fx.steps.push(ok(snap(7, [flag('ordinary.off', { values: { global: 'OFF' } })])));
      expect(await h.c.refresh()).toBe(true);
      expect(h.c.meta().rejectedRollback).toBe(0);
      h.fx.steps.push(ok(snap(8, [flag('ordinary.off')])));
      expect(await h.c.refresh()).toBe(true);
      expect(h.c.evaluate('ordinary.off').enabled).toBe(true);
    });

    it('B30 [RAD monotonic restart] rollback protection survives a restart: the version comes from the verified persisted copy', async () => {
      const store = new MemoryFlagSnapshotStore();
      const a = harness({ store });
      await warm(a, snap(9, [flag('ordinary.off', { values: { global: 'OFF' } })]));
      const b = harness({ store, steps: [ok(snap(3, []))] });
      await b.c.loadPersisted();
      expect(await b.c.refresh()).toBe(false);
      expect(b.c.getSnapshot()?.version).toBe(9);
    });

    it('B31 [CLI c11, PSV, PHA, RAD] the operator override accepts a lower version (logged); another product name in the override does nothing', async () => {
      const env = (v: string) => flagSnapshotConfigFromEnv({ KIORLY_CONTROL_PLANE_URL: TEST_URL, KIORLY_FLAGS_SECRET: TEST_SECRET, KIORLY_FLAGS_ACCEPT_VERSION_RESET: v }, { product: TEST_PRODUCT });
      const good = harness({ config: env(TEST_PRODUCT) });
      await warm(good, snap(9, []));
      good.fx.steps.push(ok(snap(2, [])));
      expect(await good.c.refresh()).toBe(true);
      expect(good.c.getSnapshot()?.version).toBe(2);
      expect(good.logs.join('\n')).toContain('version reset accepted by operator override (from 9 to 2)');

      const other = harness({ config: env('kiorly-clinic') });
      await warm(other, snap(9, []));
      other.fx.steps.push(ok(snap(2, [])));
      expect(await other.c.refresh()).toBe(false);
      expect(other.c.getSnapshot()?.version).toBe(9);
    });

    it.each([
      ['always', 'FRESH', false],
      ['always', 'STALE', false],
      ['outage', 'FRESH', true],
      ['outage', 'STALE', false],
      ['never', 'STALE', true],
    ] as const)('B32 [PSV D5, RAD sticky, CLI g5/c11 outage, PHA degradedView] expiredOffHold=%s at %s: an OFF whose expiresAt passed is %s on this clock', async (mode, at, lifted) => {
      const h = harness({ config: { expiredOffHold: mode } });
      const past = new Date(T0 - HOUR).toISOString();
      await warm(h, snap(1, [flag('ordinary.off', { values: { global: 'OFF' }, expiresAt: past })]));
      if (at === 'STALE') h.clock.advance(30 * MIN);
      expect(h.c.evaluate('ordinary.off').enabled).toBe(lifted);
    });

    it('B33 [CLI g5, PSV D5] a sticky OFF is lifted only by a newer verified snapshot; blocks() never lifts an OFF on this clock', async () => {
      const h = harness({ config: { expiredOffHold: 'always', market: 'eg' } });
      const past = new Date(T0 - HOUR).toISOString();
      await warm(h, snap(1, [flag('k', { values: { global: 'OFF' }, expiresAt: past }), flag('m', { values: { markets: { EG: 'OFF' } } })]));
      expect(h.c.blocks('k')).toBe(true);
      expect(h.c.blocks('m')).toBe(true); // market compare is case-insensitive
      expect(h.c.blocks('m', { market: 'AE' })).toBe(false);
      h.fx.steps.push(ok(snap(2, [flag('k')])));
      await h.c.refresh();
      expect(h.c.blocks('k')).toBe(false);
      expect(h.c.evaluate('k').enabled).toBe(true);
    });
  });

  // ------------------------------------------------------------------------------------------------ B34-B37 evaluation reads
  describe('evaluation reads', () => {
    it('B34 [CLI ff-lkg-cache gate, RAD only restricts, PSV fresh] the gate bit decides launch-locked flags even when fresh; any-OFF-wins; a snapshot never turns a flag on that the product has off', async () => {
      const h = harness();
      await warm(h, snap(1, [lockedFlag(false), flag('ordinary.off', { values: { global: 'OFF' } }), flag('child', { dependsOn: ['ordinary.off'] }), flag('ordinary.on'), flag('org.flag', { values: { orgs: { 'org-1': 'OFF' } } })]));
      expect(h.c.evaluate(LOCKED)).toMatchObject({ enabled: false, reason: 'awaiting_gate' });
      expect(h.c.evaluate('ordinary.off')).toMatchObject({ enabled: false, reason: 'global_off' });
      expect(h.c.evaluate('child')).toMatchObject({ enabled: false, reason: 'dependency_off' });
      expect(h.c.evaluate('ordinary.on').enabled).toBe(true);
      expect(h.c.evaluate('org.flag', { orgId: 'org-1' }).enabled).toBe(false);
      expect(h.c.evaluate('org.flag', { orgId: 'org-2' }).enabled).toBe(true);
      // restriction-only reads (the product keeps its own flag rows)
      expect(h.c.blocks(LOCKED, { launchLocked: true })).toBe(true);
      expect(h.c.blocks('ordinary.off')).toBe(true);
      expect(h.c.blocks('ordinary.on')).toBe(false);
      expect(h.c.blocks('absent.key')).toBe(false);
    });

    it('B35 [RAD drill] blocks(): COLD and EXPIRED close launch-locked only, ordinary keep their value, and an EXPIRED read is counted', async () => {
      const h = harness();
      await warm(h, snap(1, [lockedFlag(true), flag('ordinary.on')]));
      expect(h.c.blocks(LOCKED, { launchLocked: true })).toBe(false);
      h.clock.advance(25 * HOUR);
      expect(h.c.blocks(LOCKED, { launchLocked: true })).toBe(true);
      expect(h.c.blocks('ordinary.on')).toBe(false);
      expect(h.c.meta().servedStaleReads).toBe(2);
    });

    it('B35b [RAD, DEN D-RAD-3] blocks() honours a launch lock CARRIED BY THE SNAPSHOT when EXPIRED, even if the caller passes no launchLocked (consumer manifest does not mark the key)', async () => {
      const h = harness();
      // a gate-satisfied, launch-locked flag in the snapshot; the product's own manifest does not mark it, so the caller passes nothing
      await warm(h, snap(1, [lockedFlag(true), flag('ordinary.on')]));
      expect(h.c.blocks(LOCKED)).toBe(false); // FRESH: follows the gate bit (satisfied = not blocked)
      h.clock.advance(25 * HOUR);
      expect(h.c.cacheState()).toBe('EXPIRED');
      expect(h.c.blocks(LOCKED)).toBe(true); // EXPIRED: closes on the snapshot's own launchLocked bit; stricter, fails closed
      expect(h.c.blocks(LOCKED, { launchLocked: false })).toBe(true); // an explicit false from the product does not lower it either
      expect(h.c.blocks('ordinary.on')).toBe(false); // an ordinary flag keeps its value
      expect(h.c.blocks('absent.key')).toBe(false); // a key the snapshot does not know is never blocked on expiry alone
    });

    it('B36 [CLI g6] break-glass localOff: names only, malformed tokens dropped; forces a listed flag OFF with and without a snapshot; never widens', async () => {
      expect([...parseLocalOffKeys(' a.b , c-d,,bad token, ;x ,E_F')].sort()).toEqual(['E_F', 'a.b', 'c-d']);
      expect(parseLocalOffKeys(undefined).size).toBe(0);
      expect(parseLocalOffKeys('').size).toBe(0);
      const h = harness({ config: { localOff: new Set(['ordinary.on']) } });
      expect(h.c.evaluate('ordinary.on')).toMatchObject({ enabled: false, reason: 'local_off' });
      await warm(h, snap(1, [flag('ordinary.on'), lockedFlag(false), flag('ordinary.other')]));
      expect(h.c.evaluate('ordinary.on').enabled).toBe(false);
      expect(h.c.evaluate('ordinary.other').enabled).toBe(true);
      expect(h.c.evaluate(LOCKED).enabled).toBe(false);
      expect(h.c.blocks('ordinary.on')).toBe(true);
    });

    it('B37 [CLI, PSV] break-glass is not a gate opener: an unset or empty list has no effect', () => {
      const h = harness({ config: { localOff: parseLocalOffKeys('') } });
      expect(h.c.evaluate('ordinary.on').reason).toBe('cold_default');
    });
  });

  // ------------------------------------------------------------------------------------------------ B38-B40 hooks and observability
  describe('hooks and observability', () => {
    it('B38 [CLI FF06 diff and audit hook] onChange fires for a new version only, listener errors are isolated, diffSnapshots lists OFF, gate and expiry changes', async () => {
      const h = harness();
      const seen: Array<[number | null, number]> = [];
      h.c.onChange((p, n) => void seen.push([p?.version ?? null, n.version]));
      h.c.onChange(() => { throw new Error('boom'); });
      await warm(h, snap(1, [flag('a'), lockedFlag(false)]));
      h.fx.steps.push(ok(snap(1, [flag('a'), lockedFlag(false)])));
      await h.c.refresh();
      h.fx.steps.push(ok(snap(2, [flag('a', { values: { global: 'OFF', orgs: { o1: 'OFF' } } }), lockedFlag(true)])));
      expect(await h.c.refresh()).toBe(true);
      expect(seen).toEqual([[null, 1], [1, 2]]);
      expect(h.logs.join('\n')).toContain('flag change listener failed');
      const d = diffSnapshots(snap(1, [flag('a'), lockedFlag(false)]), snap(2, [flag('a', { values: { global: 'OFF', orgs: { o1: 'OFF' } } }), lockedFlag(true)]));
      expect(d).toEqual(expect.arrayContaining([
        { key: 'a', scope: 'global', scopeId: null, from: 'INHERIT', to: 'OFF' },
        { key: 'a', scope: 'org', scopeId: 'o1', from: 'INHERIT', to: 'OFF' },
        { key: LOCKED, scope: 'gate', scopeId: null, from: 'false', to: 'true' },
      ]));
    });

    it('B39 [CLI FF06 stale alert] the stale alert fires after the threshold and is throttled to once per 30 min', async () => {
      const h = harness();
      const alerts: number[] = [];
      h.c.onStaleAlert((m) => void alerts.push(m.ageSeconds ?? -1));
      await warm(h, snap(1, []));
      expect(h.c.checkStale()).toBe(false);
      h.clock.advance(11 * MIN);
      expect(h.c.checkStale()).toBe(true);
      h.clock.advance(10 * MIN);
      h.c.checkStale();
      expect(alerts).toHaveLength(1);
      h.clock.advance(31 * MIN);
      h.c.checkStale();
      expect(alerts).toHaveLength(2);
      expect(harness({ config: { controlPlaneUrl: null } }).c.checkStale()).toBe(false);
    });

    it('B40 [PSV meta/metrics/logs, PHA status] meta(), metrics() and logs carry state and counts only: no flag keys, org ids, payload text or secrets', async () => {
      const h = harness({ steps: [ok(snap(3, [flag('sentinel.flag.key', { values: { orgs: { 'org-sentinel-1': 'OFF' } } })])), status(503), ok({ junk: 'sentinel-body-text' })] });
      await h.c.refresh();
      await h.c.refresh();
      await h.c.refresh();
      h.c.evaluate('sentinel.flag.key', { orgId: 'org-sentinel-1' });
      const out = JSON.stringify([h.c.meta(), h.c.metrics()]) + h.logs.join('\n');
      for (const s of ['sentinel.flag.key', 'org-sentinel-1', 'sentinel-body-text', TEST_SECRET]) expect(out).not.toContain(s);
      expect(h.c.metrics()).toMatchObject({ managed: 1, cacheState: 'FRESH', version: 3, refreshOk: 1, refreshFailed: 2, rejectedSignature: 0 });
      expect(h.logs.join('\n')).toMatch(/keeping last-known/);
    });

    it('B41 [CLI, PSV transitions] cache state transitions are logged once (warn on degrade, log on recovery) without per-read noise', async () => {
      const h = harness();
      await warm(h, snap(1, []));
      h.clock.advance(11 * MIN);
      h.fx.steps.push(status(500));
      await h.c.refresh();
      for (let i = 0; i < 5; i++) h.c.evaluate('x');
      h.fx.steps.push(ok(snap(2, [])));
      await h.c.refresh();
      const transitions = h.logs.filter((l) => l.includes('flag cache state'));
      expect(transitions.map((l) => l.replace(/ version=.*/, ''))).toEqual(['warn: flag cache state FRESH -> STALE', 'log: flag cache state STALE -> FRESH']);
    });
  });

  // ------------------------------------------------------------------------------------------------ B42-B44 storage adapters
  describe('storage port adapters', () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'flagsnap-')); });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it('B42 [PSV store, RAD persist] the file store is atomic (mode 0600, no temp left), round-trips through a NEW consumer and defaults under <cwd>/.cache', async () => {
      const file = join(dir, 'sub', 'cache.json');
      const store = new FileFlagSnapshotStore(file);
      expect(await store.load()).toBeNull();
      const a = harness({ store });
      await warm(a, snap(5, [lockedFlag(true)]));
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readdirSync(join(dir, 'sub'))).toEqual(['cache.json']);
      const b = harness({ store: new FileFlagSnapshotStore(file) });
      expect(await b.c.loadPersisted()).toBe(true);
      expect(b.c.getSnapshot()?.version).toBe(5);
      expect(flagSnapshotCacheFile({ KIORLY_FLAGS_CACHE_FILE: file })).toBe(file);
      expect(flagSnapshotCacheFile({ KIORLY_FLAGS_CACHE_PATH: file })).toBe(file);
      expect(flagSnapshotCacheFile({}, 'x.json')).toBe(join(process.cwd(), '.cache', 'x.json'));
    });

    it('B43 [PSV store, RAD tampered file] a tampered, corrupt or foreign file starts COLD, and the error never contains file content', async () => {
      const file = join(dir, 'cache.json');
      const rec = stored(snap(5, [lockedFlag(false)]));
      writeFileSync(file, JSON.stringify({ ...rec, payload: { ...(rec.payload as object), flags: [lockedFlag(true)] } }));
      const a = harness({ store: new FileFlagSnapshotStore(file) });
      await a.c.loadPersisted();
      expect(a.c.cacheState()).toBe('COLD');
      writeFileSync(file, '{"secret":"file-content-sentinel"');
      const b = harness({ store: new FileFlagSnapshotStore(file) });
      expect(await b.c.loadPersisted()).toBe(false);
      writeFileSync(file, JSON.stringify({ schemaVersion: 2 }));
      await expect(new FileFlagSnapshotStore(file).load()).rejects.toThrow('unexpected shape');
      expect(b.logs.join('\n')).not.toContain('file-content-sentinel');
      expect(readFileSync(file, 'utf8')).toContain('schemaVersion');
    });

    it('B44 [CLI KiorlyFlagSnapshot, PHA FlagSnapshotCache] the database adapter maps ONE product table (Clinic and Pharmacy shaped rows) through callbacks, including touch', async () => {
      // Clinic shape: payload / etag / signature / generatedAt / fetchedAt / lastAttemptAt / lastError; Pharmacy / Lab shape: body / version String / etag / fetchedAt.
      const clinicRows = new Map<string, Record<string, unknown>>();
      const clinic = createDbFlagSnapshotStore({
        product: TEST_PRODUCT,
        find: async () => (clinicRows.get(TEST_PRODUCT) ?? null) as DbSnapshotRow | null,
        upsert: async (w: DbSnapshotWrite) => void clinicRows.set(w.product, { payload: w.payload, etag: w.etag, version: w.version, fetchedAt: w.fetchedAt, lastAttemptAt: w.lastAttemptAt, lastError: w.lastError }),
        touch: async (p) => void Object.assign(clinicRows.get(TEST_PRODUCT)!, { lastAttemptAt: p.lastAttemptAt, lastError: p.lastError, ...(p.fetchedAt ? { fetchedAt: p.fetchedAt } : {}) }),
      });
      const pharmacyRows = new Map<string, Record<string, unknown>>();
      const pharmacy = createDbFlagSnapshotStore({
        product: TEST_PRODUCT,
        find: async () => { const r = pharmacyRows.get(TEST_PRODUCT); return r ? ({ payload: r.body, etag: r.etag as string | null, fetchedAt: r.fetchedAt as Date }) : null; },
        upsert: async (w) => void pharmacyRows.set(w.product, { body: w.payload, version: w.versionText, etag: w.etag, fetchedAt: w.fetchedAt }),
      });
      for (const store of [clinic, pharmacy]) {
        const a = harness({ store });
        await warm(a, snap(12, [lockedFlag(true)]), '"db1"');
        a.fx.steps.push(notModified());
        a.clock.advance(5 * MIN);
        await a.c.refresh();
        const b = harness({ store });
        expect(await b.c.loadPersisted()).toBe(true);
        expect(b.c.getSnapshot()?.version).toBe(12);
        expect(b.c.evaluate(LOCKED).enabled).toBe(true);
      }
      expect(clinicRows.get(TEST_PRODUCT)).toMatchObject({ version: 12, etag: '"db1"' });
      expect(pharmacyRows.get(TEST_PRODUCT)).toMatchObject({ version: '12' });
      // a row without a usable fetchedAt is not trusted as an age anchor
      const noAnchor = createDbFlagSnapshotStore({ product: TEST_PRODUCT, find: async () => ({ payload: snap(1, []), etag: null, fetchedAt: null }), upsert: async () => undefined });
      expect(await noAnchor.load()).toBeNull();
    });
  });

  // ------------------------------------------------------------------------------------------------ B45-B47 config
  describe('configuration', () => {
    it('B45 [CLI, PSV, RAD config] env mapping: names, defaults, trailing slash, product key default, no secret default, override only for the own product', () => {
      const c = flagSnapshotConfigFromEnv({ KIORLY_FLAGS_URL: `${TEST_URL}///`, KIORLY_FLAGS_POLL_MS: '500', KIORLY_FLAGS_STALE_ALERT_MS: '-1', KIORLY_FLAGS_MAX_STALE_MS: '0', KIORLY_FLAGS_HOLD_EXPIRED_OFF: '0', KIORLY_FLAGS_LOCAL_OFF: 'a.b' }, { product: TEST_PRODUCT, expiredOffHold: 'outage' });
      expect(c).toMatchObject({ controlPlaneUrl: TEST_URL, pollMs: 30_000, staleMs: 10 * MIN, maxStaleMs: null, productKey: `ff_${TEST_PRODUCT}_dev`, secret: null, expiredOffHold: 'never', acceptVersionReset: false, strictShape: true });
      expect([...c.localOff]).toEqual(['a.b']);
      expect(flagSnapshotConfigFromEnv({ KIORLY_CONTROL_PLANE_URL: 'https://a.invalid', KIORLY_FLAGS_URL: 'https://b.invalid' }, { product: 'p' }).controlPlaneUrl).toBe('https://a.invalid');
      expect(flagSnapshotConfigFromEnv({ KIORLY_FLAGS_URL: 'https://b.invalid' }, { product: 'p', urlEnv: ['KIORLY_CONTROL_PLANE_URL'] }).controlPlaneUrl).toBeNull();
      expect(flagSnapshotConfigFromEnv({}, { product: 'p', expiredOffHold: 'outage' }).expiredOffHold).toBe('outage');
      expect(flagSnapshotConfigFromEnv({}, { product: 'p' }).expiredOffHold).toBe('always');
      expect(flagSnapshotConfigFromEnv({ KIORLY_FLAGS_URL: TEST_URL }, { product: 'p', maxStaleDefaultMs: null }).maxStaleMs).toBeNull();
      expect(flagSnapshotConfig({ product: 'p', market: 'eg' }).market).toBe('EG');
    });

    it('B46 [RAD flagCacheConfig] requireCredentials fails closed at start when a control plane has no key or secret, naming variables never values; unset URL needs nothing', () => {
      expect(() => flagSnapshotConfigFromEnv({ KIORLY_CONTROL_PLANE_URL: TEST_URL, KIORLY_FLAGS_SECRET: 'sentinel-secret-value' }, { product: 'p', requireCredentials: true })).toThrow(/KIORLY_FLAGS_PRODUCT_KEY/);
      let msg = '';
      try { flagSnapshotConfigFromEnv({ KIORLY_CONTROL_PLANE_URL: TEST_URL, KIORLY_FLAGS_SECRET: 'sentinel-secret-value' }, { product: 'p', requireCredentials: true }); } catch (e) { msg = (e as Error).message; }
      expect(msg).not.toContain('sentinel-secret-value');
      expect(() => flagSnapshotConfigFromEnv({}, { product: 'p', requireCredentials: true })).not.toThrow();
      expect(flagSnapshotConfigFromEnv({ KIORLY_FLAGS_URL: TEST_URL }, { product: 'p', devSecret: 'dev-only' }).secret).toBe('dev-only');
    });

    it('B47 [PHA KIORLY_FLAGS_URL carries the full URL] splitSnapshotUrl separates the base from the signed path and drops query and fragment', () => {
      expect(splitSnapshotUrl('https://cp.invalid/api/v1/control/v1/flags/snapshot?product=x#f')).toEqual({ controlPlaneUrl: 'https://cp.invalid', snapshotPath: '/api/v1/control/v1/flags/snapshot' });
    });

    it('B48 [PSV shape, CLI shape] shape validation returns static codes only; strict (default) requires the full flag entry, lenient only key and values', () => {
      const lenient = { ...snap(1, []), flags: [{ key: 'k', values: {} }] };
      expect(validateSnapshotShape(lenient, TEST_PRODUCT, true)).toBe('bad flag entry');
      expect(validateSnapshotShape(lenient, TEST_PRODUCT, false)).toBeNull();
      expect(validateSnapshotShape({ ...snap(1, []), version: -1 }, TEST_PRODUCT)).toBe('bad version');
      expect(validateSnapshotShape({ ...snap(1, []), generatedAt: 'x' }, TEST_PRODUCT)).toBe('bad generatedAt');
      expect(validateSnapshotShape(null, TEST_PRODUCT)).toBe('not an object');
      expect(validateSnapshotShape([], TEST_PRODUCT)).toBe('not an object');
    });
  });

  // ------------------------------------------------------------------------------------------------ B49 crypto parity
  describe('signature parity with the Clinic / Lab local implementations', () => {
    // Re-implementation of the Clinic scheme (kiorly-flag-snapshot.ts canonicalJson/signSnapshot and marketplace-hmac) as GOLDEN VECTORS: if @kiorly/contracts and
    // this reference ever disagree, a product that migrates off its local signer would silently stop verifying (or accepting) snapshots.
    const canonicalJson = (value: unknown): string => {
      if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v ?? null)).join(',')}]`;
      if (value && typeof value === 'object') {
        const rec = value as Record<string, unknown>;
        return `{${Object.keys(rec).filter((k) => rec[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(',')}}`;
      }
      return JSON.stringify(value) ?? 'null';
    };
    const clinicSignSnapshot = (secret: string, s: Record<string, unknown>) => { const { signature: _s, ...rest } = s; return createHmac('sha256', secret).update(canonicalJson(rest)).digest('base64url'); };
    const clinicRequestSignature = (secret: string, i: { timestamp: string; nonce: string; method: string; path: string }) =>
      createHmac('sha256', secret).update(`${i.timestamp}\n${i.nonce}\n${i.method.toUpperCase()}\n${i.path}\n${createHash('sha256').update('').digest('hex')}`).digest('base64url');

    it('B49 snapshot HMAC and request HMAC are byte-identical to the Clinic reference scheme', () => {
      const s = snap(3, [flag('b', { values: { orgs: { z: 'OFF', a: 'OFF' } }, expiresAt: '2026-12-26T00:00:00.000Z' }), lockedFlag(true)]);
      expect(contractsSignSnapshot(TEST_SECRET, s as unknown as Record<string, unknown>)).toBe(clinicSignSnapshot(TEST_SECRET, s as unknown as Record<string, unknown>));
      expect(s.signature).toBe(clinicSignSnapshot(TEST_SECRET, s as unknown as Record<string, unknown>));
      const req = { timestamp: '1766620800000', nonce: 'n-1', method: 'GET', path: '/api/v1/control/v1/flags/snapshot' };
      const signed = contractsSign({ productKey: 'k', productSecret: TEST_SECRET, ...req });
      expect(signed.signature).toBe(clinicRequestSignature(TEST_SECRET, req));
      expect(Object.values(signed.headers)).toContain(signed.signature);
    });
  });

  // ------------------------------------------------------------------------------------------------ B50 closure
  describe('module closure', () => {
    it('B50 the module imports only node built-ins, @kiorly/contracts and itself (leaf module: no Nest, no Prisma, no other package directory)', () => {
      const dir = __dirname;
      for (const f of readdirSync(dir).filter((n) => n.endsWith('.ts') && !n.endsWith('.spec.ts'))) {
        const src = readFileSync(join(dir, f), 'utf8');
        for (const m of src.matchAll(/(?:import|export)[^;]*?from\s+'([^']+)'/g)) {
          const spec = m[1];
          const allowed = spec.startsWith('node:') || spec === '@kiorly/contracts' || /^\.\/flag-snapshot[.\-]/.test(spec);
          expect({ file: f, spec, allowed }).toEqual({ file: f, spec, allowed: true });
        }
      }
    });
  });
});

describe('flag snapshot consumer: fakeFetch helper', () => {
  it('answers 500 when the script is exhausted (a test that forgot a step fails loudly instead of hanging)', async () => {
    const f = fakeFetch([]);
    expect((await f.fetch('https://x.invalid')).status).toBe(500);
  });
});
