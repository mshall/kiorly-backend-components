import type { MessagingAdapter, MsgChannel, OutboundMessage, SendContext, SendResult } from '../messaging.types';

/**
 * Test kit (W64, messaging-hub provider-adapter programme): a provider double whose behaviour is SCRIPTED, so failure handling can be proved without any vendor,
 * network or credential. Not wired into any module and never used at runtime; it only implements the public `MessagingAdapter` contract.
 *
 * One script step is consumed per `send` call; when the script is empty the adapter accepts. `idempotent: true` models a provider that honours the message id as an
 * idempotency key (the same `messageId` returns the same `providerRef` and is counted once in `deliveries`), which is how SES, Meta and the generic gateway behave.
 */
export type ScriptStep =
  | { kind: 'ok' }
  | { kind: 'fail'; error: string; retryable?: boolean; recipientRejected?: boolean; invalidToken?: boolean }
  | { kind: 'throw'; message?: string };

/** Shorthands for the failure classes the hub distinguishes (classifyTransportError in adapters.ts). Codes are the ones common/providers/http.ts really emits, PROVIDER_<code>[_<status>]: a 5xx is PROVIDER_PROVIDER_UNAVAILABLE_503. */
export const step = {
  ok: (): ScriptStep => ({ kind: 'ok' }),
  timeout: (): ScriptStep => ({ kind: 'fail', error: 'PROVIDER_TIMEOUT' }),
  network: (): ScriptStep => ({ kind: 'fail', error: 'PROVIDER_NETWORK' }),
  unavailable: (): ScriptStep => ({ kind: 'fail', error: 'PROVIDER_PROVIDER_UNAVAILABLE_503' }),
  rateLimited: (): ScriptStep => ({ kind: 'fail', error: 'PROVIDER_RATE_LIMITED_429' }),
  unauthorized: (): ScriptStep => ({ kind: 'fail', error: 'PROVIDER_UNAUTHORIZED_401' }),
  recipientRejected: (): ScriptStep => ({ kind: 'fail', error: 'PROVIDER_RECIPIENT_REJECTED', recipientRejected: true }),
  badPayload: (): ScriptStep => ({ kind: 'fail', error: 'TEMPLATE_NOT_APPROVED' }),
  throws: (message = 'boom'): ScriptStep => ({ kind: 'throw', message }),
};

export class ScriptedAdapter implements MessagingAdapter {
  readonly mode = 'mock' as const;
  /** every message the adapter was asked to send, in order */
  readonly calls: OutboundMessage[] = [];
  /** messages the (simulated) provider actually delivered: an idempotent provider counts a repeated message id once */
  deliveries = 0;
  private readonly refs = new Map<string, string>();
  private seq = 0;
  constructor(public readonly channel: MsgChannel, private script: ScriptStep[] = [], private readonly opts: { idempotent?: boolean; refPrefix?: string } = {}) {}

  /** Appends steps to the script (consumed one per call). */
  enqueue(...s: ScriptStep[]): this { this.script.push(...s); return this; }

  async send(m: OutboundMessage, _ctx?: SendContext): Promise<SendResult> {
    this.calls.push(m);
    const s = this.script.shift() ?? step.ok();
    if (s.kind === 'throw') throw new Error(s.message ?? 'boom');
    if (s.kind === 'fail') return { ok: false, providerRef: '', error: s.error, ...(s.retryable !== undefined ? { retryable: s.retryable } : {}), ...(s.recipientRejected ? { recipientRejected: true } : {}), ...(s.invalidToken ? { invalidToken: true } : {}) };
    const key = m.messageId;
    if (this.opts.idempotent && key && this.refs.has(key)) return { ok: true, providerRef: this.refs.get(key)! };
    const ref = `${this.opts.refPrefix ?? 'scripted'}_${++this.seq}`;
    if (key) this.refs.set(key, ref);
    this.deliveries += 1;
    return { ok: true, providerRef: ref };
  }
}

/** A minimal valid message for contract tests (no real address, no patient data). */
export const sampleMessage = (channel: MsgChannel, over: Partial<OutboundMessage> = {}): OutboundMessage => ({
  messageId: 'msg_contract_1', channel, to: channel === 'EMAIL' ? 'person@example.test' : channel === 'PUSH' ? 'tok_example_1' : '+201000000001', templateId: 'contract.sample', locale: 'en', body: 'Hello {name}', ...over,
});
