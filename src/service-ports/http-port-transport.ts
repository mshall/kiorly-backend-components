import { randomUUID } from 'node:crypto';
import { CircuitBreaker } from './circuit-breaker';
import { DOMAIN_ANSWER_5XX_CODES, PortError, PortUnavailableError, portErrorExtra, portPath, wire, type PortDef, type PortName } from './port-contract';
import { callerName, peerUrl, portSecrets, type Env } from './port-config';
import { signPortRequest } from './port-signing';
import { outboundCorrelationHeaders } from '../observability/correlation';

export interface TransportOptions { env?: Env; fetchImpl?: typeof fetch; retries?: number; breakerThreshold?: number; breakerResetMs?: number; now?: () => number; sleep?: (ms: number) => Promise<void>; /** Forward x-request-id and traceparent from the current correlation scope (default on; sends nothing when no scope is active). */ propagateCorrelation?: boolean }

/**
 * HTTP adapter: signs, posts, applies the per-op timeout, a per-port circuit breaker and bounded retries. A mutating call is retried ONLY with the same
 * idempotency key (the callee replays the stored result), and never with a new one: the outcome of a timed-out call is unknown.
 * 4xx answers are definitive (PortError, not counted against the breaker); timeout, network, 5xx and 429 are PortUnavailableError.
 */
/** Per-process breaker tuning from the environment (SEPARATION_PORT_BREAKER_THRESHOLD, SEPARATION_PORT_BREAKER_RESET_MS). Anything that is not a positive integer keeps the default, so a typo never disables the breaker. */
const positiveInt = (v: string | undefined, d: number): number => { const n = Number(v); return v !== undefined && /^\d+$/.test(v.trim()) && Number.isSafeInteger(n) && n > 0 ? n : d; };

export class HttpPortTransport {
  private readonly breakers = new Map<PortName, CircuitBreaker>();
  constructor(private readonly o: TransportOptions = {}) {}
  breaker(port: PortName) {
    let b = this.breakers.get(port);
    if (!b) this.breakers.set(port, (b = new CircuitBreaker(this.o.breakerThreshold ?? positiveInt((this.o.env ?? process.env).SEPARATION_PORT_BREAKER_THRESHOLD, 5), this.o.breakerResetMs ?? positiveInt((this.o.env ?? process.env).SEPARATION_PORT_BREAKER_RESET_MS, 15_000), this.o.now ?? Date.now)));
    return b;
  }
  async call<T>(def: PortDef, op: string, input: unknown, idempotencyKey?: string): Promise<T> {
    const opDef = def.ops[op];
    if (!opDef) throw new PortError(404, 'PORT_UNKNOWN_OP', `${def.name}.${op}`);
    if (opDef.mutating && !idempotencyKey) throw new PortError(400, 'IDEMPOTENCY_KEY_REQUIRED', `${def.name}.${op} is state-changing`);
    const env = this.o.env ?? process.env;
    const base = peerUrl(def.callee, env), secret = portSecrets(env)[0];
    if (!base || !secret) throw new PortUnavailableError('PORT_NOT_CONFIGURED', `${def.name}: peer URL or pair secret is not configured`);
    const br = this.breaker(def.name);
    const body = JSON.stringify(wire(input ?? {}));
    const path = portPath(def.name, op);
    const f = this.o.fetchImpl ?? fetch;
    const attempts = 1 + (this.o.retries ?? 2);
    const correlation = this.o.propagateCorrelation === false ? {} : outboundCorrelationHeaders(); // empty outside a correlated request
    let last: PortUnavailableError | undefined;
    for (let i = 0; i < attempts; i++) {
      if (!br.allow()) throw new PortUnavailableError('PORT_CIRCUIT_OPEN', `${def.name}: circuit open`);
      const signed = signPortRequest({ caller: callerName(env), secret, method: 'POST', path, body, idempotencyKey, now: (this.o.now ?? Date.now)(), nonce: randomUUID() }); // fresh nonce and timestamp per attempt
      try {
        const res = await f(`${base}${path}`, { method: 'POST', headers: { ...correlation, ...signed.headers, 'content-type': 'application/json', accept: 'application/json' }, body, signal: AbortSignal.timeout(opDef.timeoutMs) });
        const text = await res.text();
        let data: unknown; try { data = text ? JSON.parse(text) : undefined; } catch { data = undefined; }
        const domain = res.status >= 500 && (data as { domain?: unknown } | undefined)?.domain === true && DOMAIN_ANSWER_5XX_CODES.includes(String((data as { code?: unknown }).code)); // the owner's own domain answer, not a transport failure
        if (!domain && ((res.status >= 500 && res.status !== 501) || res.status === 429)) throw new PortUnavailableError('PORT_5XX', `HTTP ${res.status}`);
        if (res.status >= 400) { br.success(); const d = data as { code?: string; extra?: unknown } | undefined; const code = d?.code; throw new PortError(res.status, code ?? 'PORT_REJECTED', code, portErrorExtra(d?.extra), domain || undefined); }
        br.success();
        return (data as { result?: T } | undefined)?.result as T;
      } catch (e) {
        if (e instanceof PortError && !(e instanceof PortUnavailableError)) throw e;
        const err = e instanceof PortUnavailableError ? e : new PortUnavailableError(e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError') ? 'PORT_TIMEOUT' : 'PORT_NETWORK', (e as Error).message);
        br.failure(); last = err;
        if (i < attempts - 1) await (this.o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))))(Math.min(2000, 150 * 2 ** i));
      }
    }
    throw last!;
  }
}
