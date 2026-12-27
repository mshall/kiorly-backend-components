import { Inject, Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { PgRateLimiter, SlidingWindowLimiter, type RateLimiter } from '../common/rate-limit';
import { addressHash } from '../common/privacy-hash';
import { PrismaService } from '../prisma/prisma.service';
import { ModuleRef } from '@nestjs/core';
import { MessagingHub, failoverOrderFor, isStopKeyword, type FailoverClass, type MsgChannel, type OutboundMessage } from '../messaging/messaging-public';
import {
  DIRECT_SEND_CONVERSATIONAL, DIRECT_SEND_ERROR, DIRECT_SEND_PURPOSE_ORDER, DIRECT_SEND_PURPOSE_CLASS, DirectSendInputError, assertReceiveInboundInput, assertSendDirectInput, assertSendSecureInput, maskSecurityBody,
  toReceiveInboundAnswer, toSendDirectAnswer, toSendSecureAnswer, type DirectSendOp, type SendDirectInput, type SendSecureInput,
} from '../common/ports/direct-send-port';
import { isOpServed, type Env } from '../common/ports/port-config';
import { PortError, type PortCallContext } from './port-contract';
import { PortRegistry } from './port-registry';
import { spendDirectSendBudget } from './direct-send-budget';

export const DIRECT_SEND_LIMITER = 'DIRECT_SEND_LIMITER';
export const DIRECT_SEND_ENV = 'DIRECT_SEND_ENV';

type Addr = { channel: MsgChannel; value: string };
type Walk = { outcome: 'SENT' | 'FAILED' | 'SUPPRESSED'; channel: MsgChannel | null; messageLogId: string | null; retryable: boolean; invalidToken: boolean };
const KIND_CHANNEL = { PHONE_E164: 'WHATSAPP', EMAIL: 'EMAIL', DEVICE_TOKEN: 'PUSH' } as const;
const bad = (field: string) => new DirectSendInputError(400, DIRECT_SEND_ERROR.BAD_INPUT, `invalid ${field}`);

function addressesOf(i: { recipient?: { kind: string; value: string }; targets?: Array<{ channel: string; value: string }> }): Addr[] {
  if (i.targets) return i.targets.map((t) => ({ channel: t.channel as MsgChannel, value: t.value }));
  const ch = KIND_CHANNEL[i.recipient?.kind as keyof typeof KIND_CHANNEL];
  if (!ch || !i.recipient) throw bad('recipient'); // a bare SUB cannot be resolved by the owner: the caller sends a target
  return [{ channel: ch, value: i.recipient.value }];
}

/**
 * Owner handlers of notify.sendDirect, notify.sendSecure and notify.receiveInbound (P12-02-4a part 3, design sections 2 to 4). Each op is registered ONLY when its own owner flag
 * `SEPARATION_PORT_NOTIFY_<OP>_SERVE` is true; otherwise the registry answers 501 `PORT_OP_NOT_WIRED` (default). The hub stays the only sender and the only MessageLog writer: consent,
 * quiet hours and templates are decided upstream by the caller's own layer (the contract carries a rendered body), and a dead push token is reported (`invalidToken`) so the CALLER revokes its own row.
 * Secrecy: no recipient, body, code or token is logged or returned; a SECURITY purpose keeps a masked body in the mock log.
 */
@Injectable()
export class NotifyDirectHandlers implements OnModuleInit {
  private readonly limiter: RateLimiter;
  private readonly env: Env;
  constructor(
    private readonly registry: PortRegistry,
    @Optional() private readonly hub?: MessagingHub,
    @Optional() prisma?: PrismaService,
    @Optional() @Inject(DIRECT_SEND_LIMITER) limiter?: RateLimiter,
    @Optional() @Inject(DIRECT_SEND_ENV) env?: Env,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {
    this.env = env ?? process.env;
    // never a silent in-memory limiter in a served owner: without a database (and without an explicit RATE_LIMIT_STORE=memory) a served op refuses to start
    this.limiter = limiter ?? (this.env.RATE_LIMIT_STORE === 'memory' ? new SlidingWindowLimiter() : prisma ? new PgRateLimiter(prisma as never) : undefined as never);
  }

  onModuleInit() {
    const served = (['sendDirect', 'sendSecure', 'receiveInbound'] as const).filter((op) => isOpServed('notify', op, this.env));
    if (served.includes('sendDirect') || served.includes('sendSecure')) {
      if (!this.limiter) throw new Error('notify direct-send ops are served but no database limiter is available (PrismaService missing); refusing to start with an in-memory limiter');
    }
    if (isOpServed('notify', 'sendDirect', this.env)) this.registry.register('notify', 'sendDirect', (i, ctx) => this.sendDirect(i, ctx));
    if (isOpServed('notify', 'sendSecure', this.env)) this.registry.register('notify', 'sendSecure', (i, ctx) => this.sendSecure(i, ctx));
    if (isOpServed('notify', 'receiveInbound', this.env)) this.registry.register('notify', 'receiveInbound', (i) => this.receiveInbound(i));
  }

  /** The hub is resolved lazily from the application (strict:false): this module never imports MessagingModule, so an owner graph without a database still boots with every op OFF. */
  private hubOrThrow(): MessagingHub {
    let hub = this.hub;
    if (!hub) { try { hub = this.moduleRef?.get(MessagingHub, { strict: false }); } catch { hub = undefined; } }
    if (!hub) throw new PortError(503, DIRECT_SEND_ERROR.UNAVAILABLE, 'messaging unavailable');
    return hub;
  }

  private classOf(purpose: string, requested?: string): FailoverClass {
    const fixed = DIRECT_SEND_PURPOSE_CLASS[purpose as keyof typeof DIRECT_SEND_PURPOSE_CLASS];
    if (typeof fixed === 'string') return fixed as FailoverClass;
    return (fixed as readonly string[]).includes(requested ?? '') ? (requested as FailoverClass) : ((fixed as readonly string[])[0] as FailoverClass);
  }

  /**
   * The channel order of a request, decided BEFORE the budget is spent. The class order is a PRIORITY among the named targets, never a filter on what the caller named (B1, W1002): a named channel outside the class order is tried after the listed ones, PUSH (a device token, not part of the person-channel order) is first and never twice.
   * A purpose with a FIXED order (`DIRECT_SEND_PURPOSE_ORDER`: one-time code, reveal link) stays closed. Zero eligible channels (schema-valid targets refused by channel policy) is a 422 `DIRECT_SEND_NO_ELIGIBLE_CHANNEL`; 400 `DIRECT_SEND_BAD_INPUT` stays for schema-invalid input only. The 422 is a terminal answer: `execIdempotent` stores it as a DONE final answer under the idempotency key (a replay sends nothing and spends nothing), so a caller must treat it as terminal, never as a retry.
   */
  private async planOrder(i: SendDirectInput | SendSecureInput, addrs: Addr[], cls: FailoverClass): Promise<MsgChannel[]> {
    const byChannel = new Set(addrs.map((a) => a.channel));
    const fixedOrder = DIRECT_SEND_PURPOSE_ORDER[i.purpose] as MsgChannel[] | undefined;
    const configured = fixedOrder ?? failoverOrderFor(await this.hubOrThrow().config(i.market), cls);
    const extras = fixedOrder ? [] : [...byChannel].filter((c) => c !== 'PUSH' && !configured.includes(c));
    const order = [...(byChannel.has('PUSH') && !configured.includes('PUSH') ? ['PUSH' as MsgChannel] : []), ...configured, ...extras].filter((c) => byChannel.has(c));
    if (order.length === 0) throw new PortError(422, DIRECT_SEND_ERROR.NO_ELIGIBLE_CHANNEL, 'no eligible channel for this purpose');
    return order;
  }

  /** Walks the planned channel order over the given addresses. The deadline (owner clock) is checked before every attempt: a late call never starts another send. */
  private async walk(i: SendDirectInput | SendSecureInput, addrs: Addr[], cls: FailoverClass, order: MsgChannel[], deadlineAtMs: number | undefined, logBody: string | undefined): Promise<Walk> {
    const hub = this.hubOrThrow();
    const byChannel = new Map(addrs.map((a) => [a.channel, a.value] as const));
    let last: Walk = { outcome: 'FAILED', channel: null, messageLogId: null, retryable: false, invalidToken: false };
    let suppressed = 0, tried = 0;
    for (const channel of order) {
      if (deadlineAtMs !== undefined && Date.now() >= deadlineAtMs) return { ...last, outcome: 'FAILED', retryable: true };
      const msg: OutboundMessage = {
        channel, to: byChannel.get(channel)!, templateId: i.templateId, locale: i.locale, market: i.market, body: i.body ?? '', variables: i.variables, messageClass: cls, ...(DIRECT_SEND_CONVERSATIONAL.includes(i.purpose) ? { conversational: true } : {}),
        ...(i.subject ? { subject: i.subject } : {}), ...(i.sub ? { sub: i.sub } : {}), ...(logBody !== undefined ? { logBody } : {}),
        ...('data' in i && i.data ? { data: i.data } : {}),
      };
      const r = await hub.send(msg) as { ok: boolean; id?: string; error?: string | null; retryable?: boolean; invalidToken?: boolean };
      tried++;
      const id = typeof r.id === 'string' ? r.id : null;
      if (r.ok) return { outcome: 'SENT', channel, messageLogId: id, retryable: false, invalidToken: false };
      if (r.error === 'ADDRESS_SUPPRESSED') suppressed++;
      last = { outcome: 'FAILED', channel, messageLogId: id, retryable: r.retryable === true, invalidToken: r.invalidToken === true };
    }
    return tried > 0 && suppressed === tried ? { ...last, outcome: 'SUPPRESSED', retryable: false } : last;
  }

  /** Every DISTINCT recipient of the request is budgeted (peek all, then spend all): extra targets are never sent unbudgeted. */
  private async spend(op: DirectSendOp, purpose: string, caller: string | undefined, addrs: Addr[]) {
    const [first, ...rest] = [...new Set(addrs.map((a) => addressHash(a.value)))];
    await spendDirectSendBudget(this.limiter, { op, purpose, caller: caller ?? 'all', recipientHash: first!, recipientHashes: rest });
  }

  async sendDirect(raw: unknown, ctx?: PortCallContext) {
    const input = assertSendDirectInput(raw);
    const addrs = addressesOf(input);
    const cls = this.classOf(input.purpose, input.messageClass);
    const order = await this.planOrder(input, addrs, cls); // before the budget: a refused request spends nothing
    await this.spend('sendDirect', input.purpose, ctx?.caller, addrs);
    const w = await this.walk(input, addrs, cls, order, undefined, undefined);
    // a retryable failure must stay retryable: a thrown 502 releases the idempotency key, so the durable retry reaches this handler again (an answer would be stored as final for 24 h). Terminal failures, suppression and a dead token stay answers.
    if (w.outcome === 'FAILED' && w.retryable && !w.invalidToken) throw new PortError(502, DIRECT_SEND_ERROR.RETRYABLE_FAILURE, 'send failed, retry later');
    return toSendDirectAnswer(w);
  }

  async sendSecure(raw: unknown, ctx?: PortCallContext) {
    const input = assertSendSecureInput(raw);
    const addrs = addressesOf(input);
    const cls = this.classOf(input.purpose, input.messageClass);
    const order = await this.planOrder(input, addrs, cls); // before the budget: a refused request spends nothing
    await this.spend('sendSecure', input.purpose, ctx?.caller, addrs);
    const w = await this.walk(input, addrs, cls, order, ctx?.deadlineAtMs, maskSecurityBody(input.purpose, input.body));
    if (w.outcome === 'FAILED' && w.retryable) throw new PortError(502, DIRECT_SEND_ERROR.RETRYABLE_FAILURE, 'send failed, retry later');
    return toSendSecureAnswer(w);
  }

  async receiveInbound(raw: unknown) {
    const input = assertReceiveInboundInput(raw);
    const row = await this.hubOrThrow().receive({
      channel: input.channel, from: input.from,
      ...(input.text !== undefined ? { text: input.text } : {}), ...(input.buttonPayload !== undefined ? { buttonPayload: input.buttonPayload } : {}),
      ...(input.providerRef !== undefined ? { providerRef: input.providerRef } : {}), ...(input.kind !== undefined ? { kind: input.kind } : {}),
      ...(input.contextRef !== undefined ? { contextRef: input.contextRef } : {}), ...(input.market !== undefined ? { market: input.market } : {}),
    }) as { id: string; duplicate?: boolean };
    // `stopHandled` is informational: derived from the keyword alone, not from the hub's suppression outcome
    return toReceiveInboundAnswer({ logId: row.id, duplicate: row.duplicate === true, stopHandled: isStopKeyword(input.text) });
  }
}
