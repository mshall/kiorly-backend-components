/**
 * Test kit of the flag snapshot consumer: a fake clock, a scripted fetch, snapshot builders and a harness. Exported for products that adopt the
 * consumer and want the same fixtures in their own contract tests (`@kiorly/platform/flag-snapshot/flag-snapshot.testkit.testutil`).
 */
import { signSnapshot } from '@kiorly/contracts';
import { flagSnapshotConfig } from './flag-snapshot.config';
import { FlagSnapshotConsumer, type FlagSnapshotConsumerOptions } from './flag-snapshot.consumer';
import { MemoryFlagSnapshotStore } from './flag-snapshot.store';
import type { FlagSnapshot, FlagSnapshotConsumerConfig, FlagSnapshotStore, SnapshotFlag } from './flag-snapshot.types';

export const TEST_SECRET = 'unit-test-flags-secret';
export const TEST_PRODUCT = 'kiorly-testproduct';
export const TEST_URL = 'https://control-plane.invalid';
export const T0 = Date.parse('2026-12-25T00:00:00.000Z');
export const MIN = 60_000;
export const HOUR = 60 * MIN;

export class FakeClock {
  t = T0;
  now = (): number => this.t;
  advance(ms: number): void {
    this.t += ms;
  }
}

export function flag(key: string, over: Partial<SnapshotFlag> = {}): SnapshotFlag {
  return { key, class: 'Module', scopes: ['global', 'market', 'org'], dependsOn: [], launchLocked: false, gateSatisfied: true, values: {}, ...over };
}

/** A correctly signed snapshot (use `sign: false` for an unsigned body, `secret` for a wrong-secret one). */
export function snap(version: number, flags: SnapshotFlag[] = [], o: { product?: string; secret?: string; sign?: boolean; generatedAt?: string } = {}): FlagSnapshot {
  const body = { product: o.product ?? TEST_PRODUCT, version, generatedAt: o.generatedAt ?? new Date(T0).toISOString(), flags };
  return { ...body, signature: o.sign === false ? '' : signSnapshot(o.secret ?? TEST_SECRET, body as unknown as Record<string, unknown>) } as FlagSnapshot;
}

export type FetchStep = Response | Error | (() => Response | Promise<Response>);
export interface FetchCall {
  url: string;
  headers: Record<string, string>;
}

export function ok(body: unknown, etag?: string): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: etag ? { etag } : {} });
}
export const notModified = (): Response => new Response(null, { status: 304 });
export const status = (code: number): Response => new Response('{}', { status: code });

/** Scripted fetch: each call consumes one step; with no step left it answers 500. */
export function fakeFetch(steps: FetchStep[] = []): { fetch: typeof fetch; calls: FetchCall[]; steps: FetchStep[] } {
  const calls: FetchCall[] = [];
  const f = async (url: unknown, init?: { headers?: Record<string, string>; signal?: AbortSignal }): Promise<Response> => {
    calls.push({ url: String(url), headers: { ...(init?.headers ?? {}) } });
    const s = steps.shift();
    if (s === undefined) return status(500);
    if (s instanceof Error) throw s;
    if (typeof s === 'function') {
      // honour the abort signal like a real fetch: a step that never settles is cut off by the consumer's timeout
      const aborted = new Promise<never>((_, reject) => {
        if (init?.signal?.aborted) reject(init.signal.reason);
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
      return Promise.race([Promise.resolve(s()), aborted]);
    }
    return s;
  };
  return { fetch: f as unknown as typeof fetch, calls, steps };
}

export interface Harness {
  c: FlagSnapshotConsumer;
  clock: FakeClock;
  store: FlagSnapshotStore;
  fx: ReturnType<typeof fakeFetch>;
  logs: string[];
  config: FlagSnapshotConsumerConfig;
}

export function harness(o: { config?: Partial<FlagSnapshotConsumerConfig>; store?: FlagSnapshotStore; steps?: FetchStep[]; options?: Partial<FlagSnapshotConsumerOptions> } = {}): Harness {
  const clock = new FakeClock();
  const store = o.store ?? new MemoryFlagSnapshotStore();
  const fx = fakeFetch(o.steps ?? []);
  const logs: string[] = [];
  let n = 0;
  const config = flagSnapshotConfig({ product: TEST_PRODUCT, controlPlaneUrl: TEST_URL, secret: TEST_SECRET, ...(o.config ?? {}) });
  const c = new FlagSnapshotConsumer({
    store,
    config,
    runtime: { fetch: fx.fetch, now: clock.now, newNonce: () => `nonce-${++n}`, log: (level, message) => logs.push(`${level}: ${message}`) },
    isMfaGated: (k) => k === 'mfa.flag',
    isLaunchLockedDefault: (k) => k === 'code.locked',
    coldOrdinary: (k) => k.startsWith('ordinary.'),
    ...(o.options ?? {}),
  });
  return { c, clock, store, fx, logs, config };
}
