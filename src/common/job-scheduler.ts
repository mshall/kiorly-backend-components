/**
 * In-process job scheduler guard for a single always-on container (AWS_DEV_ENV_PLAN 3.1 gap 2: there is no /internal/jobs/* trigger endpoint; background work is `setInterval` timers
 * inside the services). The ~45 timers stay where they are; this module wraps `setInterval` ONCE at process start (main.ts only, never in tests) and, for timers created by application
 * code (never a library such as pg or express), adds:
 *   - run on start: a timer of one minute or more is also fired once shortly after boot (staggered + jittered), so a deploy or restart never leaves a daily job waiting a full period. Jobs are idempotent
 *     by design (each one is also callable on demand by tests and the ops console).
 *   - tick log: one line per tick of a slow job; a fast poller (outbox, flags) logs its first tick and then one summary line per minute, so the log shows the scheduler is alive without flooding.
 *   - late-tick warning: a tick that arrives more than twice its period late is logged as `LATE` (the sign of CPU throttling or a stalled event loop, e.g. AppRunner without always-allocated CPU).
 *   - heartbeat: one `scheduler heartbeat` line per minute with the number of jobs and the event-loop lag.
 *   - AH-C5 per-job flags (design §3.4/§3.5) evaluated inside the wrapper so the ~35 call sites need no edit:
 *       JOBS_ONLY=a,b             allow-list of scheduler job names (path-derived, e.g. `outbox/outbox.service`); an unlisted job gets a never-firing timer (clearInterval still works)
 *       JOBS_EXCLUDE=x,y          deny-list of scheduler job names
 *       JOBS_RELAY=on|off         named alias for the relay jobs (outbox/outbox.service, prisma/data-split/cross-db-events, service-ports/owner-access-outbox).
 *                                 off = exclude them; on = relays only (plus anything in JOBS_ONLY): "relay on, cron off" and "cron on, relay off" are one line.
 *       JOBS_SINGLETON=a,b        run the job under a JobLeader lease when a JobLeader is configured (configureJobLeader / installJobScheduler(env, { leader }))
 *       JOBS_SINGLETON_TTL_MS     leader lease TTL, default 300000 (renewed at ttl/3)
 *   - unknown names in the lists log WARN and make schedulerConfigHealth() not ready (products fail readiness in production); schedulerSnapshot() pins the derived names.
 * Environment (names only):
 *   JOBS_ENABLED=false         no timer is started by any service (existing switch, unchanged); this module then installs nothing.
 *   JOBS_RUN_ON_START          true|false. Default true in NODE_ENV=production, false elsewhere (local dev stacks keep today's behaviour).
 *   JOBS_RUN_ON_START_DELAY_MS first run-on-start delay, default 15000; each further job waits an extra 400 ms.
 *   JOBS_RUN_ON_START_JITTER_MS extra random delay per job, default 2000 (bounded by the base delay so a small explicit delay stays small).
 *   JOBS_TICK_LOG=false        silences tick lines (late-tick warnings and the heartbeat stay).
 */
import { Logger } from '@nestjs/common';

type Handler = (...args: unknown[]) => unknown;
interface JobStat { name: string; periodMs: number; ticks: number; lastAt: number; sinceLog: number; late: number; enabled: boolean }
export interface JobLeaderLike { runExclusive<T>(name: string, ttlMs: number, fn: () => Promise<T> | T): Promise<{ ran: boolean; result?: T }> }
export interface JobSelection { allowed: boolean; reason?: string }

const FAST_MS = 60_000;
const log = new Logger('scheduler');
const jobs = new Map<string, JobStat>();
let installed = false;
let leader: JobLeaderLike | undefined;
let runtime: { schedule: (name: string, handler: Handler, delay: number, args: unknown[], stat: JobStat, forceSingleton?: boolean) => NodeJS.Timeout } | undefined;
const warnedUnknown = new Set<string>();
const warnedNoLeader = new Set<string>();

/** Names the scheduler derives for the relay timers (file paths without extension); JOBS_RELAY selects these by name. */
export const RELAY_JOB_NAMES: readonly string[] = ['outbox/outbox.service', 'prisma/data-split/cross-db-events', 'service-ports/owner-access-outbox'];

/** true for a relay timer name, including the `#2` suffix a second timer in the same file gets. */
export function isRelayJobName(name: string): boolean {
  return RELAY_JOB_NAMES.some((n) => name === n || name.startsWith(`${n}#`));
}

/**
 * Job names are derived from the file path of the code that creates the timer, so moving a file silently renames a job (and breaks JOBS_ONLY / JOBS_EXCLUDE / JOBS_RELAY /
 * JOBS_SINGLETON values operators already set). A moved file keeps its previous name here.
 */
const PINNED_JOB_NAMES: Readonly<Record<string, string>> = { 'outbox/data-split/cross-db-events': 'prisma/data-split/cross-db-events' };
export const pinnedJobName = (derived: string): string => PINNED_JOB_NAMES[derived] ?? derived;

/** The application file that created the timer, or null when a library did (node_modules, node: internals). */
function appCaller(): string | null {
  const frames = (new Error().stack ?? '').split('\n').slice(3);
  for (const f of frames) {
    if (/job-scheduler\.(?:js|ts)/.test(f)) continue;
    if (f.includes('node_modules') || f.includes('node:')) return null;
    const m = /[\\/](?:dist|src)[\\/]([^\s:)]+?)\.(?:js|ts)/.exec(f);
    return m ? m[1]!.replace(/\\/g, '/') : null;
  }
  return null;
}

const nameList = (raw: string | undefined): string[] => (raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);

export function schedulerSettings(env: NodeJS.ProcessEnv = process.env) {
  const prod = env.NODE_ENV === 'production';
  const relayRaw = (env.JOBS_RELAY ?? '').trim().toLowerCase();
  const int = (raw: string | undefined, d: number, min = 1) => { const n = Number(raw); return Number.isFinite(n) && n >= min ? Math.floor(n) : d; };
  return {
    enabled: env.JOBS_ENABLED !== 'false',
    runOnStart: env.JOBS_RUN_ON_START === undefined ? prod : env.JOBS_RUN_ON_START === 'true',
    tickLog: env.JOBS_TICK_LOG !== 'false',
    startDelayMs: Math.max(0, Number(env.JOBS_RUN_ON_START_DELAY_MS ?? 15_000) || 15_000),
    startJitterMs: int(env.JOBS_RUN_ON_START_JITTER_MS, 2_000, 0),
    only: nameList(env.JOBS_ONLY),
    exclude: nameList(env.JOBS_EXCLUDE),
    relay: relayRaw === 'on' ? 'on' as const : relayRaw === 'off' ? 'off' as const : undefined,
    singleton: nameList(env.JOBS_SINGLETON),
    singletonTtlMs: int(env.JOBS_SINGLETON_TTL_MS, 300_000, 50),
  };
}

/**
 * Decide whether a job name runs under the current flags.
 *   JOBS_ENABLED=false beats everything (no timer is installed at all; this also covers direct calls).
 *   JOBS_EXCLUDE and JOBS_RELAY=off win over allow-lists.
 *   JOBS_ONLY allow-lists names; JOBS_RELAY=on adds the relay names and, when JOBS_ONLY is empty, makes the list relays-only.
 * Names match exactly as shown by schedulerSnapshot(); a second timer in the same file is `name#2`. JOBS_RELAY treats every `relay-name#N` as its relay.
 */
export function jobSelection(env: NodeJS.ProcessEnv, name: string): JobSelection {
  const s = schedulerSettings(env);
  if (!s.enabled) return { allowed: false, reason: 'JOBS_ENABLED=false' };
  const relay = isRelayJobName(name);
  // exact names, as listed by schedulerSnapshot(): a second timer in the same file is `name#2` and is selected explicitly
  const listed = (list: string[]) => list.includes(name);
  if (s.exclude.length && listed(s.exclude)) return { allowed: false, reason: 'JOBS_EXCLUDE' };
  if (relay && s.relay === 'off') return { allowed: false, reason: 'JOBS_RELAY=off' };
  const onlyExclusive = s.only.length > 0 || s.relay === 'on';
  if (onlyExclusive) {
    if (s.only.length && listed(s.only)) return { allowed: true };
    if (relay && s.relay === 'on') return { allowed: true };
    return { allowed: false, reason: s.only.length ? 'not in JOBS_ONLY' : 'JOBS_RELAY=on allows relays only' };
  }
  return { allowed: true };
}

/** Configure the JobLeader used for JOBS_SINGLETON jobs (one shared instance over the service's Prisma client). */
export function configureJobLeader(l?: JobLeaderLike): void { leader = l; }

/** Names in JOBS_ONLY / JOBS_EXCLUDE / JOBS_SINGLETON that no registered timer has (relay names are always considered known). */
export function unknownSchedulerNames(env: NodeJS.ProcessEnv = process.env, known: Iterable<string> = jobs.keys()): string[] {
  const s = schedulerSettings(env);
  const names = new Set<string>(RELAY_JOB_NAMES);
  for (const k of known) { names.add(k); if (k.includes('#')) names.add(k.split('#')[0]!); }
  return [...new Set([...s.only, ...s.exclude, ...s.singleton])].filter((n) => !names.has(n));
}

/** Log WARN once per unknown configured job name (called on heartbeat and available to readiness wiring). Returns all unknown names. */
export function reportUnknownSchedulerNames(env: NodeJS.ProcessEnv = process.env): string[] {
  const unknown = unknownSchedulerNames(env);
  for (const n of unknown) {
    if (warnedUnknown.has(n)) continue;
    warnedUnknown.add(n);
    log.warn(`job scheduler: unknown job name "${n}" in JOBS_ONLY/JOBS_EXCLUDE/JOBS_SINGLETON (names are the path-derived names shown by schedulerSnapshot(); a rename silently changes a flag)`);
  }
  return unknown;
}

/** Readiness input: unknown configured names make it not ready in production (WARN only elsewhere). Products expose this on their health route. */
export function schedulerConfigHealth(env: NodeJS.ProcessEnv = process.env): { unknown: string[]; ready: boolean; enabled: boolean } {
  const unknown = unknownSchedulerNames(env);
  return { unknown, ready: env.NODE_ENV !== 'production' || unknown.length === 0, enabled: schedulerSettings(env).enabled };
}

export function installJobScheduler(env: NodeJS.ProcessEnv = process.env, opts?: { leader?: JobLeaderLike }): { installed: boolean; reason?: string } {
  const s = schedulerSettings(env);
  if (!s.enabled) { log.log('JOBS_ENABLED=false: no background job runs in this process'); return { installed: false, reason: 'disabled' }; }
  if (installed) return { installed: false, reason: 'already' };
  installed = true;
  if (opts?.leader) leader = opts.leader;
  const realSetInterval = globalThis.setInterval as unknown as (...a: unknown[]) => NodeJS.Timeout;
  const realSetTimeout = globalThis.setTimeout as unknown as (...a: unknown[]) => NodeJS.Timeout;
  let stagger = 0;

  const schedule = (name: string, handler: Handler, delay: number, args: unknown[], stat: JobStat, forceSingleton = false): NodeJS.Timeout => {
    const decision = jobSelection(env, name);
    stat.enabled = decision.allowed;
    jobs.set(name, stat);
    if (!decision.allowed) {
      // never-firing timer: module clearInterval keeps working, handler is never called, no run-on-start, no tick log
      const dead = realSetInterval(() => undefined, 2 ** 31 - 1);
      dead.unref?.();
      return dead;
    }
    const singleton = forceSingleton || s.singleton.includes(name) || (name.includes('#') && s.singleton.includes(name.split('#')[0]!));
    const tick = (origin: 'interval' | 'start') => {
      const now = Date.now();
      if (origin === 'interval' && now - stat.lastAt > stat.periodMs * 2 + 1000) { stat.late++; log.warn(`LATE tick ${name}: ${Math.round((now - stat.lastAt) / 1000)}s since the last one, period ${Math.round(stat.periodMs / 1000)}s (CPU throttled or event loop stalled?)`); }
      stat.lastAt = now; stat.ticks++; stat.sinceLog++;
      if (s.tickLog) {
        if (stat.periodMs >= FAST_MS || stat.ticks === 1) log.log(`tick ${name} (${origin}, every ${Math.round(stat.periodMs / 1000)}s, #${stat.ticks})`);
      }
      if (singleton && leader) {
        const ld = leader;
        void Promise.resolve(ld.runExclusive(name, s.singletonTtlMs, () => Promise.resolve(handler(...args) as never)))
          .then((r) => { if (!r.ran) log.log(`job ${name}: singleton lease held elsewhere, tick skipped`); })
          .catch((e) => log.warn(`singleton job ${name} failed: ${(e as Error).message}`));
        return;
      }
      if (singleton && !leader && !warnedNoLeader.has(name)) { warnedNoLeader.add(name); log.warn(`JOBS_SINGLETON ${name}: no JobLeader configured; the job runs without a lease`); }
      (handler as Handler)(...args);
    };
    const timer = realSetInterval(() => tick('interval'), delay, ...args);
    if (s.runOnStart && stat.periodMs >= FAST_MS) {
      const jitter = s.startJitterMs > 0 ? Math.floor(Math.random() * Math.min(s.startJitterMs, Math.max(0, s.startDelayMs))) : 0;
      const t = realSetTimeout(() => { try { tick('start'); } catch (e) { log.warn(`run-on-start ${name} failed: ${(e as Error).message}`); } }, s.startDelayMs + 400 * stagger++ + jitter);
      t.unref?.();
    }
    return timer;
  };
  runtime = { schedule };

  globalThis.setInterval = ((handler: unknown, delay?: number, ...args: unknown[]) => {
    const caller = typeof handler === 'function' && typeof delay === 'number' && delay >= 250 ? appCaller() : null;
    const where = caller ? pinnedJobName(caller) : null;
    if (!where) return realSetInterval(handler, delay, ...args);
    let name = where; for (let i = 2; jobs.has(name); i++) name = `${where}#${i}`;
    const stat: JobStat = { name, periodMs: delay!, ticks: 0, lastAt: Date.now(), sinceLog: 0, late: 0, enabled: true };
    return schedule(name, handler as Handler, delay!, args, stat);
  }) as unknown as typeof setInterval;

  // heartbeat and per-minute summary of the fast pollers; also measures event-loop lag (a throttled container shows it here first)
  let expected = Date.now() + 60_000;
  const hb = realSetInterval(() => {
    const now = Date.now(); const lagMs = Math.max(0, now - expected); expected = now + 60_000;
    const fast = [...jobs.values()].filter((j) => j.periodMs < FAST_MS && j.sinceLog > 0);
    const summary = fast.map((j) => `${j.name}=${j.sinceLog}`).join(' '); for (const j of fast) j.sinceLog = 0;
    const late = [...jobs.values()].reduce((a, j) => a + j.late, 0);
    log.log(`heartbeat: ${jobs.size} timers, loop lag ${lagMs}ms, late ticks so far ${late}${s.tickLog && summary ? `; fast ticks last minute: ${summary}` : ''}`);
    reportUnknownSchedulerNames(env);
    expected = Date.now() + 60_000;
  }, 60_000);
  hb.unref?.();
  log.log(`job scheduler installed: run-on-start ${s.runOnStart ? `on (first after ${s.startDelayMs} ms)` : 'off'}, tick log ${s.tickLog ? 'on' : 'off'}`);
  return { installed: true };
}

/**
 * Register a job with an EXPLICIT name that does not depend on the caller's file path (AH-C5 design §3.4). Uses the same flags, run-on-start, tick log
 * and JobLeader lease as wrapped timers. Call after installJobScheduler (main.ts); when the scheduler is not installed the job does not start.
 */
export function registerJob(job: { name: string; intervalMs: number; singleton?: boolean; run: () => unknown | Promise<unknown> }, env: NodeJS.ProcessEnv = process.env): { timer: NodeJS.Timeout; enabled: boolean } {
  const intervalMs = Math.max(1, Math.floor(Number(job.intervalMs) || 0));
  if (!runtime) {
    const t = setTimeout(() => undefined, 2 ** 31 - 1); t.unref?.();
    return { timer: t as unknown as NodeJS.Timeout, enabled: false };
  }
  const stat: JobStat = { name: job.name, periodMs: intervalMs, ticks: 0, lastAt: Date.now(), sinceLog: 0, late: 0, enabled: true };
  const timer = runtime.schedule(job.name, () => job.run(), intervalMs, [], stat, job.singleton === true);
  return { timer, enabled: jobSelection(env, job.name).allowed };
}

export const schedulerSnapshot = () => [...jobs.values()].map((j) => ({ name: j.name, periodMs: j.periodMs, ticks: j.ticks, late: j.late, enabled: j.enabled }));
