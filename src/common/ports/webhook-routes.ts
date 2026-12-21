import { Global, Injectable, Module } from '@nestjs/common';

/**
 * Inbound webhook routing port (service separation, rule R3): the shared WebhooksService owns signature checks, de-duplication, receipts and the inbox runner, and
 * knows NO zone module. Each zone registers the event types it handles here (dependency inversion); the service only looks a type up.
 * Behaviour is the one the former switch had: the first match decides the outcome string, an unregistered type is `IGNORED`.
 */
export interface WebhookRouteEnvelope { type: string; aggregateId?: string; eventId?: string; tenantId?: string; occurredAt?: string; data?: Record<string, any> }
export interface WebhookRouteCtx { registrationId: string | null; source?: string; identityValid?: boolean }
/** Outcome vocabulary of the receiver: APPLIED | IGNORED | UNKNOWN_BOOKING | SCOPE_MISMATCH | a zone-specific string passed through unchanged. */
export type WebhookRouteHandler = (env: WebhookRouteEnvelope, ctx: WebhookRouteCtx) => Promise<string> | string;
/** A side effect that runs around the primary handler of the same event type (`before` the primary, or `after` it, lower `order` first). It owns its error handling exactly as the former inline code did. */
export type WebhookRouteObserver = (env: WebhookRouteEnvelope, ctx: WebhookRouteCtx) => Promise<void> | void;

@Injectable()
export class WebhookRouteRegistry {
  private readonly exact = new Map<string, WebhookRouteHandler>();
  private readonly prefixes: Array<{ prefix: string; handler: WebhookRouteHandler }> = [];
  private readonly observers = new Map<string, Array<{ phase: 'before' | 'after'; order: number; seq: number; fn: WebhookRouteObserver }>>();
  private readonly sinkMap = new Map<string, unknown[]>();
  private readonly permitted = new Map<string, Set<string>>();
  private seq = 0;

  /** The primary handler of one or more event types. A type has exactly one primary handler: a second registration is a programming error and fails at boot. */
  on(types: string | Iterable<string>, handler: WebhookRouteHandler): this {
    for (const t of typeof types === 'string' ? [types] : types) {
      if (this.exact.has(t)) throw new Error(`webhook route "${t}" already has a handler`);
      this.exact.set(t, handler);
    }
    return this;
  }
  /** Case-insensitive prefix match (for example `telehealth.`), tried after the exact types. */
  onPrefix(prefix: string, handler: WebhookRouteHandler): this { this.prefixes.push({ prefix: prefix.toLowerCase(), handler }); return this; }
  observe(types: string | Iterable<string>, phase: 'before' | 'after', fn: WebhookRouteObserver, order = 0): this {
    for (const t of typeof types === 'string' ? [types] : types) {
      const l = this.observers.get(t) ?? []; l.push({ phase, order, seq: this.seq++, fn }); this.observers.set(t, l);
    }
    return this;
  }
  /** A named fan-out list of zone adapters that a SHARED handler walks (for example the consent-revocation sinks). */
  addSink<T>(name: string, sink: T): this { const l = this.sinkMap.get(name) ?? []; l.push(sink); this.sinkMap.set(name, l); return this; }
  sinks<T>(name: string): T[] { return (this.sinkMap.get(name) ?? []) as T[]; }

  /** Event types a RESTRICTED signed source (the receiver names which: radiology, dental) may send. Each zone adds the types it owns; a type nobody permits is refused 403 (fail closed). */
  permitSourceEvents(source: string, types: Iterable<string>): this { const s = this.permitted.get(source) ?? new Set<string>(); for (const t of types) s.add(t); this.permitted.set(source, s); return this; }
  sourcePermits(source: string, type: string): boolean { return this.permitted.get(source)?.has(type) ?? false; }

  has(type: string): boolean { return this.find(type) !== undefined; }
  registeredTypes(): string[] { return [...this.exact.keys()].sort(); }
  private find(type: string): WebhookRouteHandler | undefined {
    return this.exact.get(type) ?? this.prefixes.find((p) => type.toLowerCase().startsWith(p.prefix))?.handler;
  }

  async route(env: WebhookRouteEnvelope, ctx: WebhookRouteCtx): Promise<string> {
    const obs = (this.observers.get(env.type) ?? []).slice().sort((a, b) => a.order - b.order || a.seq - b.seq);
    for (const o of obs.filter((x) => x.phase === 'before')) await o.fn(env, ctx);
    const h = this.find(env.type);
    const outcome = h ? await h(env, ctx) : 'IGNORED'; // unknown / v2 events: acknowledged for forward compatibility
    for (const o of obs.filter((x) => x.phase === 'after')) await o.fn(env, ctx);
    return outcome;
  }
}

/** Global so a zone module can register without importing the webhooks module (the arrow points from the zone to the shared kernel only). */
@Global()
@Module({ providers: [WebhookRouteRegistry], exports: [WebhookRouteRegistry] })
export class WebhookRoutingModule {}
