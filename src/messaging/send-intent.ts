import type { MessagingAdapter, MsgChannel, OutboundMessage, SendContext, SendResult } from './messaging.types';

/**
 * Send intent (W64): duplicate-send protection for the crash window between "the provider accepted" and "we recorded it".
 *
 * States: PENDING -> SUBMITTING -> ACCEPTED | FAILED | UNKNOWN. The SUBMITTING row is written BEFORE the provider is called. A retry that finds
 * SUBMITTING (the process died mid-call) or UNKNOWN (timeout, network loss, thrown error, unreadable answer) NEVER sends again: it returns
 * SEND_STATE_UNKNOWN (not retryable as is) and waits for reconciliation by the provider's status, a delivery webhook or an operator decision
 * (`resolve`). Same rule as Kiorly Pay: unknown = reconcile, not automatic resend. Only a DEFINITE refusal (FAILED: the provider says it did not take
 * the message) may be sent again.
 *
 * Additive: nothing wires this in yet. The store is a port; the in-memory store is the default and the test double, a database store implements the same port.
 */
export type IntentState = 'PENDING' | 'SUBMITTING' | 'ACCEPTED' | 'FAILED' | 'UNKNOWN';
export interface SendIntent { key: string; state: IntentState; attempts: number; providerRef?: string; error?: string; provider?: string; updatedAt: number }

export interface SendIntentStore {
  get(key: string): Promise<SendIntent | undefined>;
  /**
   * Atomically moves a missing, PENDING or FAILED intent to SUBMITTING (attempts + 1) and returns true; false when the intent is in any other state
   * (ACCEPTED, SUBMITTING or UNKNOWN: somebody else, or an earlier crash, owns it). A database implementation does this with one conditional UPDATE or INSERT.
   */
  begin(key: string, now: number): Promise<boolean>;
  finish(key: string, to: Exclude<IntentState, 'PENDING' | 'SUBMITTING'>, o: { providerRef?: string; error?: string; provider?: string }, now: number): Promise<void>;
}

export class InMemorySendIntentStore implements SendIntentStore {
  readonly rows = new Map<string, SendIntent>();
  async get(key: string) { const r = this.rows.get(key); return r ? { ...r } : undefined; }
  async begin(key: string, now: number) {
    const r = this.rows.get(key);
    if (r && r.state !== 'PENDING' && r.state !== 'FAILED') return false;
    this.rows.set(key, { key, state: 'SUBMITTING', attempts: (r?.attempts ?? 0) + 1, updatedAt: now });
    return true;
  }
  async finish(key: string, to: Exclude<IntentState, 'PENDING' | 'SUBMITTING'>, o: { providerRef?: string; error?: string; provider?: string }, now: number) {
    const r = this.rows.get(key); if (!r) return;
    this.rows.set(key, { ...r, state: to, providerRef: o.providerRef ?? r.providerRef, error: o.error, provider: o.provider ?? r.provider, updatedAt: now });
  }
}

/** Errors after which the provider MAY have taken the message: the answer was lost, late or unreadable. Everything else with ok=false is a definite refusal. */
export const AMBIGUOUS_ERROR = /^PROVIDER_(TIMEOUT|NETWORK|BAD_RESPONSE)|^PROVIDER_ERROR|^SEND_STATE_UNKNOWN/;
export const SEND_STATE_UNKNOWN = 'SEND_STATE_UNKNOWN';

export class IntentGuardedAdapter implements MessagingAdapter {
  readonly mode: 'mock' | 'real';
  readonly channel: MsgChannel;
  constructor(private readonly inner: MessagingAdapter, private readonly store: SendIntentStore, private readonly now: () => number = Date.now) { this.mode = inner.mode; this.channel = inner.channel; }

  async send(m: OutboundMessage, ctx?: SendContext): Promise<SendResult> {
    const key = m.messageId;
    if (!key) return this.inner.send(m, ctx); // no id, no intent: the caller must give one for guarded sends (the hub always does: <communicationId>:<n>)
    const prior = await this.store.get(key);
    if (prior?.state === 'ACCEPTED') return { ok: true, providerRef: prior.providerRef ?? '', provider: prior.provider };
    if (!(await this.store.begin(key, this.now()))) return { ok: false, providerRef: '', error: SEND_STATE_UNKNOWN, retryable: false };
    let r: SendResult;
    try { r = await this.inner.send(m, ctx); } catch { await this.store.finish(key, 'UNKNOWN', { error: 'PROVIDER_ERROR' }, this.now()); return { ok: false, providerRef: '', error: SEND_STATE_UNKNOWN, retryable: false }; }
    if (r.ok) { await this.store.finish(key, 'ACCEPTED', { providerRef: r.providerRef, provider: r.provider }, this.now()); return r; }
    if (AMBIGUOUS_ERROR.test(r.error ?? '')) { await this.store.finish(key, 'UNKNOWN', { error: r.error }, this.now()); return { ...r, error: SEND_STATE_UNKNOWN, retryable: false }; }
    await this.store.finish(key, 'FAILED', { error: r.error, provider: r.provider }, this.now());
    return r;
  }

  /**
   * Reconciliation: a delivery webhook or a status lookup shows the provider took the message (providerRef) or did not. Returns false when there is no unresolved intent.
   * `accepted: false` is an explicit "not sent" decision (provider status or operator) and re-opens the key for one more send.
   */
  async resolve(key: string, o: { accepted: true; providerRef: string; provider?: string } | { accepted: false; reason: string }): Promise<boolean> {
    const r = await this.store.get(key);
    if (!r || (r.state !== 'UNKNOWN' && r.state !== 'SUBMITTING')) return false;
    if (o.accepted) await this.store.finish(key, 'ACCEPTED', { providerRef: o.providerRef, provider: o.provider }, this.now());
    else await this.store.finish(key, 'FAILED', { error: o.reason.slice(0, 120) }, this.now());
    return true;
  }
}
