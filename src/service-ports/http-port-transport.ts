import { randomUUID } from 'node:crypto';
import { CircuitBreaker } from './circuit-breaker';
import { DOMAIN_ANSWER_5XX_CODES, PORT_DEADLINE_HEADER, PortError, PortUnavailableError, portErrorExtra, portPath, wire, type PortDef, type PortName } from './port-contract';
import { callerName, peerUrl, portSecrets, type Env } from './port-config';
import { signPortRequest } from './port-signing';
import { outboundCorrelationHeaders } from '../observability/observability-public';

export interface RetryBudgetOptions { /** token bucket size per port (also the starting level) */ max: number; /** tokens returned by each successful call */ perSuccess: number }
export interface TransportOptions {
  env?: Env; fetchImpl?: typeof fetch; retries?: number; breakerThreshold?: number; breakerResetMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void>;
  /** 0..1 source for full jitter (default Math.random) */ random?: () => number;
  /** per-port retry budget (token bucket): a retry costs 1 token, a success refunds `perSuccess`; empty bucket = no retry, the last error is thrown. `false` disables it. Default { max: 10, perSuccess: 0.1 }. */
  retryBudget?: RetryBudgetOptions | false;
  /** total time one call may take across all attempts and waits; default 2 x the op timeout (was up to 3 x timeout). A number applies to every op. */
  deadlineMs?: number | ((opTimeoutMs: number) => number);
  /** cap on a server-sent Retry-After that is honoured (default 10 000 ms); a longer one ends the retries instead of sleeping */
  maxRetryAfterMs?: number;
  /** 'port' (default, unchanged): one breaker per port. 'op-class': one per port AND class (read | write), so a slow write cannot open the circuit for reads. */
  breakerScope?: 'port' | 'op-class';
  /** Forward x-request-id and traceparent from the current correlation scope (default on; sends nothing when no scope is active). */ propagateCorrelation?: boolean;
}
export type OpClass = 'read' | 'write';
export const DEADLINE_HEADER = PORT_DEADLINE_HEADER;

/** Retry-After as delta-seconds or an HTTP date -> ms (undefined when absent or unparseable; never negative). */
export function parseRetryAfter(v: string | null | undefined, nowMs: number): number | undefined {
  const t = v?.trim(); if (!t) return undefined;
  if (/^\d+$/.test(t)) return Math.min(Number(t), 86_400) * 1000;
  if (!/^[A-Za-z]{3},/.test(t)) return undefined; // HTTP-date only (IMF-fixdate), never a bare number or a year
  const at = Date.parse(t); return Number.isNaN(at) ? undefined : Math.max(0, at - nowMs);
}

/**
 * HTTP adapter: signs, posts, applies the per-op timeout, a per-port circuit breaker and bounded retries. A mutating call is retried ONLY with the same
 * idempotency key (the callee replays the stored result), and never with a new one: the outcome of a timed-out call is unknown.
 * 4xx answers are definitive (PortError, not counted against the breaker); timeout, network, 5xx and 429 are PortUnavailableError.
 */
/** Per-process breaker tuning from the environment (SEPARATION_PORT_BREAKER_THRESHOLD, SEPARATION_PORT_BREAKER_RESET_MS). Anything that is not a positive integer keeps the default, so a typo never disables the breaker. */
const positiveInt = (v: string | undefined, d: number): number => { const n = Number(v); return v !== undefined && /^\d+$/.test(v.trim()) && Number.isSafeInteger(n) && n > 0 ? n : d; };

export class HttpPortTransport {
  private readonly breakers = new Map<string, CircuitBreaker>();
  private readonly budgets = new Map<PortName, number>();
  constructor(private readonly o: TransportOptions = {}) {}
  private get scope(): 'port' | 'op-class' { return this.o.breakerScope ?? ((this.o.env ?? process.env).SEPARATION_PORT_BREAKER_SCOPE === 'op-class' ? 'op-class' : 'port'); }
  /** Remaining retry tokens of a port (health/diagnostics). */
  retryTokens(port: PortName): number { return this.budgets.get(port) ?? (this.o.retryBudget === false ? Infinity : (this.o.retryBudget?.max ?? 10)); }
  private takeRetry(port: PortName): boolean {
    if (this.o.retryBudget === false) return true;
    const t = this.retryTokens(port); if (t < 1) return false;
    this.budgets.set(port, t - 1); return true;
  }
  private refund(port: PortName) {
    if (this.o.retryBudget === false) return;
    const b = this.o.retryBudget ?? { max: 10, perSuccess: 0.1 };
    this.budgets.set(port, Math.min(b.max, this.retryTokens(port) + b.perSuccess));
  }
  breaker(port: PortName, cls?: OpClass) {
    const key = this.scope === 'op-class' && cls ? `${port}:${cls}` : port;
    let b = this.breakers.get(key);
    if (!b) this.breakers.set(key, (b = new CircuitBreaker(this.o.breakerThreshold ?? positiveInt((this.o.env ?? process.env).SEPARATION_PORT_BREAKER_THRESHOLD, 5), this.o.breakerResetMs ?? positiveInt((this.o.env ?? process.env).SEPARATION_PORT_BREAKER_RESET_MS, 15_000), this.o.now ?? Date.now)));
    return b;
  }
  async call<T>(def: PortDef, op: string, input: unknown, idempotencyKey?: string): Promise<T> {
    const opDef = def.ops[op];
    if (!opDef) throw new PortError(404, 'PORT_UNKNOWN_OP', `${def.name}.${op}`);
    if (opDef.mutating && !idempotencyKey) throw new PortError(400, 'IDEMPOTENCY_KEY_REQUIRED', `${def.name}.${op} is state-changing`);
    const env = this.o.env ?? process.env;
    const base = peerUrl(def.callee, env), secret = portSecrets(env)[0];
    if (!base || !secret) throw new PortUnavailableError('PORT_NOT_CONFIGURED', `${def.name}: peer URL or pair secret is not configured`);
    const br = this.breaker(def.name, opDef.mutating ? 'write' : 'read');
    const nowFn = this.o.now ?? Date.now, rnd = this.o.random ?? Math.random;
    const total = typeof this.o.deadlineMs === 'function' ? this.o.deadlineMs(opDef.timeoutMs) : (this.o.deadlineMs ?? opDef.timeoutMs * 2);
    const startedAt = nowFn(), deadline = startedAt + Math.max(1, total);
    const maxRetryAfter = this.o.maxRetryAfterMs ?? 10_000;
    const body = JSON.stringify(wire(input ?? {}));
    const path = portPath(def.name, op);
    const f = this.o.fetchImpl ?? fetch;
    const attempts = 1 + Math.max(0, opDef.retries ?? this.o.retries ?? 2); // an op may pin retries (0 = one request, no Retry-After wait)
    const correlation = this.o.propagateCorrelation === false ? {} : outboundCorrelationHeaders(); // empty outside a correlated request
    let last: PortUnavailableError | undefined;
    for (let i = 0; i < attempts; i++) {
      let hintMs: number | undefined;
      const remaining = deadline - nowFn();
      if (i > 0 && remaining <= 0) break;
      if (!br.allow()) throw new PortUnavailableError('PORT_CIRCUIT_OPEN', `${def.name}: circuit open`);
      const signed = signPortRequest({ caller: callerName(env), secret, method: 'POST', path, body, idempotencyKey, now: (this.o.now ?? Date.now)(), nonce: randomUUID() }); // fresh nonce and timestamp per attempt
      const attemptMs = Math.max(1, Math.min(opDef.timeoutMs, remaining));
      try {
        const res = await f(`${base}${path}`, { method: 'POST', headers: { ...correlation, ...signed.headers, 'content-type': 'application/json', accept: 'application/json', [DEADLINE_HEADER]: String(Math.round(attemptMs)) }, body, signal: AbortSignal.timeout(attemptMs) });
        const text = await res.text();
        let data: unknown; try { data = text ? JSON.parse(text) : undefined; } catch { data = undefined; }
        const domain = res.status >= 500 && (data as { domain?: unknown } | undefined)?.domain === true && DOMAIN_ANSWER_5XX_CODES.includes(String((data as { code?: unknown }).code)); // the owner's own domain answer, not a transport failure
        if (!domain && ((res.status >= 500 && res.status !== 501) || res.status === 429)) {
          if (res.status === 429 || res.status === 503) hintMs = parseRetryAfter(res.headers?.get?.('retry-after'), nowFn());
          throw new PortUnavailableError('PORT_5XX', `HTTP ${res.status}`);
        }
        // the callee still runs the first call with this key: UNCERTAIN, retry with the SAME key (the peer is healthy, so no breaker failure)
        if (res.status === 409 && idempotencyKey && (data as { code?: string } | undefined)?.code === 'REQUEST_IN_FLIGHT') throw new PortUnavailableError('PORT_IN_FLIGHT', `${def.name}.${op}: first call with this key still running (outcome uncertain)`);
        if (res.status >= 400) { br.success(); const d = data as { code?: string; extra?: unknown } | undefined; const code = d?.code; throw new PortError(res.status, code ?? 'PORT_REJECTED', code, portErrorExtra(d?.extra), domain || undefined); }
        br.success(); this.refund(def.name);
        return (data as { result?: T } | undefined)?.result as T;
      } catch (e) {
        if (e instanceof PortError && !(e instanceof PortUnavailableError)) throw e;
        const err = e instanceof PortUnavailableError ? e : new PortUnavailableError(e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'PORT_TIMEOUT' : 'PORT_NETWORK', (e as Error).message);
        if (err.code === 'PORT_IN_FLIGHT') br.success(); else br.failure();
        last = err;
        if (i >= attempts - 1) break;
        if (hintMs !== undefined && hintMs > maxRetryAfter) break; // the peer asked for longer than we are willing to wait
        const delay = Math.max(Math.floor(rnd() * Math.min(2000, 150 * 2 ** i)), hintMs ?? 0); // full jitter, never earlier than Retry-After
        if (nowFn() + delay >= deadline) break; // no time left for another attempt
        if (!this.takeRetry(def.name)) break; // port retry budget spent: fail fast instead of amplifying an outage
        await (this.o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(delay);
      }
    }
    throw last!;
  }
}
