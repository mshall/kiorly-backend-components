/**
 * T13 (AH-C5 design §3.4/§3.5): per-job scheduler flags on the existing setInterval wrapper.
 * Fresh module instance per test (jest.resetModules) because installJobScheduler wraps the process once; timers created from THIS file get the
 * path-derived name `common/job-scheduler-flags.unit.spec` (and `#2`, `#3` for further timers), the outbox helper gets `outbox/outbox.service`.
 */
import type { JobLeaderLike } from './job-scheduler';
import { startOutboxRelayTimer } from '../outbox/outbox.service';

type SchedulerModule = typeof import('./job-scheduler');
const SPEC_JOB = 'common/job-scheduler-flags.unit.spec';
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const baseEnv = (over: Record<string, string> = {}): NodeJS.ProcessEnv => ({ NODE_ENV: 'production', JOBS_TICK_LOG: 'false', JOBS_RUN_ON_START_DELAY_MS: '5', JOBS_RUN_ON_START_JITTER_MS: '0', ...over });

function freshScheduler(): { sched: SchedulerModule; Logger: typeof import('@nestjs/common').Logger } {
  jest.resetModules();
  const sched = require('./job-scheduler') as SchedulerModule;
  const { Logger } = require('@nestjs/common') as typeof import('@nestjs/common');
  return { sched, Logger };
}

describe('T13: scheduler per-job flags (pure selection)', () => {
  it('schedulerSettings parses JOBS_ONLY / JOBS_EXCLUDE / JOBS_RELAY / JOBS_SINGLETON and defaults', () => {
    const { sched } = freshScheduler();
    expect(sched.schedulerSettings({ NODE_ENV: 'production' })).toMatchObject({ enabled: true, runOnStart: true, tickLog: true, only: [], exclude: [], relay: undefined, singleton: [], singletonTtlMs: 300_000 });
    expect(sched.schedulerSettings({ JOBS_ONLY: 'a, b,,c', JOBS_EXCLUDE: 'x,y', JOBS_RELAY: 'OFF', JOBS_SINGLETON: 's1,s2', JOBS_SINGLETON_TTL_MS: '1234', JOBS_ENABLED: 'false' }))
      .toMatchObject({ enabled: false, only: ['a', 'b', 'c'], exclude: ['x', 'y'], relay: 'off', singleton: ['s1', 's2'], singletonTtlMs: 1234 });
  });

  it('JOBS_ENABLED=false beats everything (JOBS_RELAY=on and JOBS_ONLY included)', () => {
    const { sched } = freshScheduler();
    for (const name of ['outbox/outbox.service', 'prisma/data-split/cross-db-events', 'service-ports/owner-access-outbox', 'common/some.cron']) {
      expect(sched.jobSelection({ JOBS_ENABLED: 'false', JOBS_RELAY: 'on', JOBS_ONLY: name }, name)).toEqual({ allowed: false, reason: 'JOBS_ENABLED=false' });
    }
  });

  it('JOBS_ONLY allow-lists by exact name and JOBS_EXCLUDE denies', () => {
    const { sched } = freshScheduler();
    expect(sched.jobSelection({ JOBS_ONLY: 'common/a,common/b' }, 'common/a')).toEqual({ allowed: true });
    expect(sched.jobSelection({ JOBS_ONLY: 'common/a,common/b' }, 'common/c')).toEqual({ allowed: false, reason: 'not in JOBS_ONLY' });
    // a second timer in the same file has its own snapshot name `common/a#2` and is selected explicitly
    expect(sched.jobSelection({ JOBS_ONLY: 'common/a' }, 'common/a#2')).toEqual({ allowed: false, reason: 'not in JOBS_ONLY' });
    expect(sched.jobSelection({ JOBS_ONLY: 'common/a,common/a#2' }, 'common/a#2')).toEqual({ allowed: true });
    expect(sched.jobSelection({ JOBS_EXCLUDE: 'common/a' }, 'common/a')).toEqual({ allowed: false, reason: 'JOBS_EXCLUDE' });
    expect(sched.jobSelection({ JOBS_EXCLUDE: 'common/a' }, 'common/a#2')).toEqual({ allowed: true });
    expect(sched.jobSelection({ JOBS_EXCLUDE: 'common/a' }, 'common/b')).toEqual({ allowed: true });
    expect(sched.jobSelection({ JOBS_ONLY: 'common/a', JOBS_EXCLUDE: 'common/a' }, 'common/a')).toEqual({ allowed: false, reason: 'JOBS_EXCLUDE' });
  });

  it('JOBS_RELAY=off excludes the three relay jobs and allows cron jobs; JOBS_RELAY=on allows relays only unless JOBS_ONLY adds jobs', () => {
    const { sched } = freshScheduler();
    const relays = ['outbox/outbox.service', 'outbox/outbox.service#2', 'prisma/data-split/cross-db-events', 'prisma/data-split/cross-db-events#2', 'service-ports/owner-access-outbox'];
    for (const name of relays) {
      expect(sched.jobSelection({ JOBS_RELAY: 'off' }, name)).toEqual({ allowed: false, reason: 'JOBS_RELAY=off' });
      expect(sched.jobSelection({ JOBS_RELAY: 'on' }, name)).toEqual({ allowed: true });
      expect(sched.jobSelection({ JOBS_RELAY: 'on', JOBS_ONLY: 'common/cron' }, name)).toEqual({ allowed: true });
      expect(sched.jobSelection({ JOBS_RELAY: 'off', JOBS_ONLY: name }, name)).toEqual({ allowed: false, reason: 'JOBS_RELAY=off' });
    }
    expect(sched.jobSelection({ JOBS_RELAY: 'off' }, 'common/cron')).toEqual({ allowed: true });
    expect(sched.jobSelection({ JOBS_RELAY: 'on' }, 'common/cron')).toEqual({ allowed: false, reason: 'JOBS_RELAY=on allows relays only' });
    expect(sched.jobSelection({ JOBS_RELAY: 'on', JOBS_ONLY: 'common/cron' }, 'common/cron')).toEqual({ allowed: true });
    expect(sched.jobSelection({ JOBS_RELAY: 'on', JOBS_EXCLUDE: 'common/cron' }, 'common/cron')).toEqual({ allowed: false, reason: 'JOBS_EXCLUDE' });
  });
});

describe('T13: scheduler wrapper behaviour, snapshot and config health', () => {
  const saved = globalThis.setInterval;
  afterEach(() => { globalThis.setInterval = saved; jest.restoreAllMocks(); });

  it('selects by name: allowed jobs run on start, excluded jobs get a never-firing timer, schedulerSnapshot pins the path-derived names', async () => {
    const { sched } = freshScheduler();
    const env = baseEnv({ JOBS_ONLY: `${SPEC_JOB},outbox/outbox.service,outbox/outbox.service#2` });
    let allowed = 0, excluded = 0, relay1 = 0, relay2 = 0;
    try {
      expect(sched.installJobScheduler(env)).toEqual({ installed: true });
      // two timers from this spec file: `SPEC_JOB` and `SPEC_JOB#2`
      const tAllowed = setInterval(() => { allowed++; }, 60_000);
      const tExcluded = setInterval(() => { excluded++; }, 60_000);
      // two relay timers created by the outbox helper: `outbox/outbox.service` and `outbox/outbox.service#2`
      const tRelay1 = startOutboxRelayTimer(() => { relay1++; }, 60_000);
      const tRelay2 = startOutboxRelayTimer(() => { relay2++; }, 60_000);
      await sleep(950); // spec job at +5 ms, relay job 1 at +405 ms, relay job 2 at +805 ms (400 ms stagger)
      expect([allowed, excluded, relay1, relay2]).toEqual([1, 0, 1, 1]); // run-on-start fired the three allowed jobs once; the excluded one never
      const snap = sched.schedulerSnapshot();
      expect(snap.map((j) => j.name)).toEqual([SPEC_JOB, `${SPEC_JOB}#2`, 'outbox/outbox.service', 'outbox/outbox.service#2']);
      expect(snap.map((j) => j.enabled)).toEqual([true, false, true, true]);
      expect(snap.every((j) => j.periodMs === 60_000)).toBe(true);
      expect(() => clearInterval(tExcluded)).not.toThrow(); // module clearInterval keeps working on the never-firing timer
      clearInterval(tAllowed); clearInterval(tRelay1); clearInterval(tRelay2);
    } finally { globalThis.setInterval = saved; }
  });

  it('JOBS_RELAY=off suppresses the relay timer (cron still runs); JOBS_RELAY=on runs only the relay timer', async () => {
    {
      const { sched } = freshScheduler();
      const env = baseEnv({ JOBS_RELAY: 'off' });
      let cron = 0, relay = 0;
      try {
        expect(sched.installJobScheduler(env)).toEqual({ installed: true });
        const tCron = setInterval(() => { cron++; }, 60_000);
        const tRelay = startOutboxRelayTimer(() => { relay++; }, 60_000);
        await sleep(80);
        expect([cron, relay]).toEqual([1, 0]);
        const snap = sched.schedulerSnapshot();
        expect(snap.find((j) => j.name === 'outbox/outbox.service')?.enabled).toBe(false);
        expect(snap.find((j) => j.name === SPEC_JOB)?.enabled).toBe(true);
        clearInterval(tCron); clearInterval(tRelay);
      } finally { globalThis.setInterval = saved; }
    }
    {
      const { sched } = freshScheduler();
      const env = baseEnv({ JOBS_RELAY: 'on' });
      let cron = 0, relay = 0;
      try {
        expect(sched.installJobScheduler(env)).toEqual({ installed: true });
        const tCron = setInterval(() => { cron++; }, 60_000);
        const tRelay = startOutboxRelayTimer(() => { relay++; }, 60_000);
        await sleep(80);
        expect([cron, relay]).toEqual([0, 1]);
        clearInterval(tCron); clearInterval(tRelay);
      } finally { globalThis.setInterval = saved; }
    }
  });

  it('unknown names in the lists log WARN once and make schedulerConfigHealth not ready in production', async () => {
    const { sched, Logger } = freshScheduler();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const env = baseEnv({ JOBS_ONLY: `${SPEC_JOB},ghost/job`, JOBS_EXCLUDE: 'phantom/job', JOBS_RUN_ON_START: 'false' });
    try {
      expect(sched.installJobScheduler(env)).toEqual({ installed: true });
      const t = setInterval(() => undefined, 60_000);
      const unknown = sched.reportUnknownSchedulerNames(env);
      expect(unknown).toEqual(['ghost/job', 'phantom/job']);
      const calls = warn.mock.calls.length;
      expect(calls).toBe(2);
      const text = warn.mock.calls.map((c: unknown[]) => c.map(String).join(' ')).join('\n');
      expect(text).toContain('ghost/job');
      expect(text).toContain('phantom/job');
      expect(sched.reportUnknownSchedulerNames(env)).toEqual(['ghost/job', 'phantom/job']);
      expect(warn.mock.calls.length).toBe(calls); // warned once
      expect(sched.schedulerConfigHealth(env)).toEqual({ unknown: ['ghost/job', 'phantom/job'], ready: false, enabled: true });
      expect(sched.schedulerConfigHealth({ ...env, NODE_ENV: 'development' })).toMatchObject({ unknown: ['ghost/job', 'phantom/job'], ready: true });
      // relay names are known names even when this process has no timer for that relay yet
      expect(sched.unknownSchedulerNames({ JOBS_ONLY: 'outbox/outbox.service,prisma/data-split/cross-db-events,service-ports/owner-access-outbox' }, [SPEC_JOB])).toEqual([]);
      clearInterval(t);
    } finally { globalThis.setInterval = saved; }
  });

  it('registerJob uses an explicit name independent of the caller path and respects the flags', async () => {
    const { sched } = freshScheduler();
    let runs = 0;
    try {
      expect(sched.installJobScheduler(baseEnv())).toEqual({ installed: true });
      const reg = sched.registerJob({ name: 'explicit.job', intervalMs: 60_000, run: () => { runs++; } }, baseEnv());
      expect(reg.enabled).toBe(true);
      await sleep(80);
      expect(runs).toBe(1);
      expect(sched.schedulerSnapshot().some((j) => j.name === 'explicit.job' && j.periodMs === 60_000 && j.enabled)).toBe(true);
      expect(sched.schedulerSnapshot().some((j) => j.name === SPEC_JOB)).toBe(false);
      clearInterval(reg.timer);
    } finally { globalThis.setInterval = saved; }
    {
      const { sched: sched2 } = freshScheduler();
      let excludedRuns = 0;
      try {
        const env = baseEnv({ JOBS_EXCLUDE: 'explicit.job' });
        expect(sched2.installJobScheduler(env)).toEqual({ installed: true });
        const reg = sched2.registerJob({ name: 'explicit.job', intervalMs: 60_000, run: () => { excludedRuns++; } }, env);
        expect(reg.enabled).toBe(false);
        await sleep(60);
        expect(excludedRuns).toBe(0);
        expect(sched2.schedulerSnapshot().find((j) => j.name === 'explicit.job')?.enabled).toBe(false);
        clearInterval(reg.timer);
      } finally { globalThis.setInterval = saved; }
    }
  });

  it('JOBS_SINGLETON runs the tick under the configured JobLeader lease; without a leader it warns once and still runs', async () => {
    {
      const { sched } = freshScheduler();
      const calls: Array<{ name: string; ttl: number }> = [];
      const runExclusive = jest.fn(async (name: string, ttl: number, fn: () => Promise<unknown> | unknown) => ({ ran: true, result: await fn() }));
      const leader: JobLeaderLike = { runExclusive: runExclusive as unknown as JobLeaderLike['runExclusive'] };
      const env = baseEnv({ JOBS_SINGLETON: SPEC_JOB, JOBS_SINGLETON_TTL_MS: '1234' });
      let runs = 0;
      try {
        expect(sched.installJobScheduler(env, { leader })).toEqual({ installed: true });
        const t = setInterval(() => { runs++; }, 60_000);
        await sleep(90);
        expect(runs).toBe(1);
        expect(runExclusive).toHaveBeenCalledTimes(1);
        const [name, ttl] = runExclusive.mock.calls[0] as unknown as [string, number];
        calls.push({ name, ttl });
        expect(calls).toEqual([{ name: SPEC_JOB, ttl: 1234 }]);
        expect(sched.schedulerSnapshot().find((j) => j.name === SPEC_JOB)?.ticks).toBe(1);
        clearInterval(t);
      } finally { globalThis.setInterval = saved; }
    }
    {
      const { sched, Logger } = freshScheduler();
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      let runs = 0;
      try {
        expect(sched.installJobScheduler(baseEnv({ JOBS_SINGLETON: SPEC_JOB }))).toEqual({ installed: true });
        const t = setInterval(() => { runs++; }, 60_000);
        await sleep(80);
        expect(runs).toBe(1);
        expect(warn.mock.calls.map((c: unknown[]) => c.map(String).join(' ')).join('\n')).toContain('no JobLeader configured');
        clearInterval(t);
      } finally { globalThis.setInterval = saved; }
    }
  });
});
