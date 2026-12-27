import { randomUUID } from 'node:crypto';
import { decryptField, encryptField } from '../common/crypto';
import { OutboxCancelledError } from '../outbox/outbox-public';
import type { InboundMessage, InboundRelayParticipant } from '../messaging/messaging-public';
import { wouldRoute } from './reply-routing';

/**
 * P12-02-6 (design revision 5, section 3.2): the owner-side HELD relay for provider-webhook inbound messages.
 *
 * `MessagingHub.receive` calls `hold` inside the same transaction that writes the IN row: one outbox row of type `comms.inbound_relay`,
 * dedupeKey = providerRef, `held: true`, `nextAttemptAt` 120 s ahead, and ONLY when the product `marketplace` has a `callbackUrl` configured
 * (never gated on replyRouting). After the window, STOP and replyRouters: a router claim cancels the row as DEAD `ROUTER_CLAIMED` (scrubbed);
 * no claim releases it (`held: false`, nextAttemptAt now). A duplicate providerRef re-runs that release step outside the transaction; a missing
 * row (cut-over) is evaluated with `wouldRoute` and relayed once. The relay handler itself is the sweeper: a row still `held: true` at delivery
 * is re-evaluated with `wouldRoute` (posts only when no router would claim it, otherwise cancels) and is never posted unchecked.
 *
 * PII (N5c): in real mode the row carries `from`/`text` only as field-encrypted ciphertext, decrypted at delivery time at the owner and never
 * shared with the Marketplace. Mock mode may carry plaintext (TEST only). Payload is scrubbed on SENT and on DEAD rows after 7 days.
 */
export const INBOUND_RELAY_TYPE = 'comms.inbound_relay';
export const MESSAGING_INBOUND_RECEIVED = 'MessagingInboundReceived';
export const INBOUND_RELAY_PRODUCT = 'marketplace';
export const INBOUND_RELAY_HOLD_MS = 120_000;
export const INBOUND_RELAY_DEAD_SCRUB_MS = 7 * 24 * 3600_000;
export const ROUTER_CLAIMED_REASON = 'ROUTER_CLAIMED';
/** F2: the explicit bc-side switch, default OFF. Only `true` enables the relay; any other value is a start-up error (value never echoed). */
export const INBOUND_RELAY_ENABLED_FLAG = 'COMMS_INBOUND_RELAY';
export function isInboundRelayEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = (env[INBOUND_RELAY_ENABLED_FLAG] ?? '').trim().toLowerCase();
  if (v === '') return false;
  if (v === 'true') return true;
  if (v === 'false') return false;
  throw new Error(`${INBOUND_RELAY_ENABLED_FLAG} must be true or false`);
}
/** F2 channel scope: the relay feeds the Marketplace booking handler, which listens on WHATSAPP only (`hub.onInbound('WHATSAPP', ...)`). */
export const INBOUND_RELAY_CHANNELS: readonly string[] = ['WHATSAPP'];

export interface InboundRelayMessage extends InboundMessage { logId: string }

export interface InboundRelayPayload {
  product: string;
  eventId: string;
  type: string;
  held: boolean;
  scrubbed?: boolean;
  aggregateType?: string;
  aggregateId?: string;
  /** real mode only: AES-256-GCM ciphertext of the full message (including from/text); never plaintext */
  dataEnc?: string;
  /** mock mode only: the message object */
  data?: InboundRelayMessage;
}

/** The wire message carried in the relay row and posted as the event `data`: the inbound fields plus the IN row id. */
function wireMessage(m: InboundMessage, logId: string): InboundRelayMessage {
  return {
    logId, channel: m.channel, from: m.from,
    ...(m.text !== undefined ? { text: m.text } : {}),
    ...(m.buttonPayload !== undefined ? { buttonPayload: m.buttonPayload } : {}),
    ...(m.providerRef !== undefined ? { providerRef: m.providerRef } : {}),
    ...(m.kind !== undefined ? { kind: m.kind } : {}),
    ...(m.contextRef !== undefined ? { contextRef: m.contextRef } : {}),
    ...(m.occurredAtMs !== undefined ? { occurredAtMs: m.occurredAtMs } : {}),
    ...(m.market !== undefined ? { market: m.market } : {}),
  };
}

/** eventId is stable per provider message (plaintext provider message id is allowed; it is not contact data). */
export const inboundRelayEventId = (m: { providerRef?: string }): string => (m.providerRef ? `inbound:${m.providerRef}` : randomUUID());
/** dedupeKey = providerRef; without one (dev inbound) the IN row id keeps the row unique. */
export const inboundRelayDedupeKey = (m: { providerRef?: string }, logId: string): string => m.providerRef ?? `inbound-relay:${logId}`;

export function encodeInboundRelayPayload(m: InboundMessage & { logId: string }, opts: { held: boolean; mode: 'mock' | 'real'; eventId?: string }): InboundRelayPayload {
  const msg = wireMessage(m, m.logId);
  const base = {
    product: INBOUND_RELAY_PRODUCT, eventId: opts.eventId ?? inboundRelayEventId(m), type: MESSAGING_INBOUND_RECEIVED,
    held: opts.held, aggregateType: 'MessageLog', aggregateId: m.logId,
  };
  return opts.mode === 'real' ? { ...base, dataEnc: encryptField(JSON.stringify(msg)) } : { ...base, data: msg };
}

/** Decrypt at delivery time (owner only). A scrubbed payload has nothing to decode. */
export function decodeInboundRelayPayload(payload: InboundRelayPayload | null | undefined): InboundRelayMessage | null {
  if (!payload || payload.scrubbed === true) return null;
  if (typeof payload.dataEnc === 'string') return JSON.parse(decryptField(payload.dataEnc)) as InboundRelayMessage;
  if (payload.data && typeof payload.data === 'object') return payload.data;
  return null;
}

/** Everything sensitive is removed; only routing metadata survives (eventId/type/product/aggregateId). */
export function scrubInboundRelayPayload(payload: InboundRelayPayload): InboundRelayPayload {
  return {
    product: payload.product ?? INBOUND_RELAY_PRODUCT, eventId: payload.eventId, type: payload.type ?? MESSAGING_INBOUND_RECEIVED,
    held: false, scrubbed: true, ...(payload.aggregateId ? { aggregateType: payload.aggregateType ?? 'MessageLog', aggregateId: payload.aggregateId } : {}),
  } as InboundRelayPayload;
}

export interface InboundRelayDeps {
  prisma: any;
  modeOf: (channel: string) => 'mock' | 'real';
  /** CommsService's signed POST to the product callback URL; receives the decrypted message at delivery time. */
  post?: (m: InboundRelayMessage, meta: { eventId: string; product: string }) => Promise<void>;
  /** Test seam; default = the real `wouldRoute` read decision. */
  decide?: (m: InboundMessage) => Promise<{ claim: boolean }>;
  now?: () => number;
  holdMs?: number;
  deadScrubAfterMs?: number;
  /** F2: creation gate, default ON inside the service; CommsService passes the `COMMS_INBOUND_RELAY` boot value and only registers the hub participant when it is true. */
  enabled?: () => boolean;
  logger?: { warn(msg: string): void; log?(msg: string): void };
}

export class InboundRelayService implements InboundRelayParticipant {
  private readonly now: () => number;
  private readonly holdMs: number;
  private readonly deadScrubAfterMs: number;
  private readonly enabled: () => boolean;
  /** F1: cursor carried across ticks so a long run of already-scrubbed DEAD rows can never starve the unscubbed ones behind it. */
  private scrubCursor?: string;
  private warnedNoCallback = false;

  constructor(private readonly deps: InboundRelayDeps) {
    this.now = deps.now ?? Date.now;
    this.holdMs = deps.holdMs ?? INBOUND_RELAY_HOLD_MS;
    this.deadScrubAfterMs = deps.deadScrubAfterMs ?? INBOUND_RELAY_DEAD_SCRUB_MS;
    this.enabled = deps.enabled ?? (() => true);
  }

  private get prisma() { return this.deps.prisma; }
  /** F2: true only for the channels the Marketplace receiver handles (WHATSAPP). */
  handles(channel: string): boolean { return INBOUND_RELAY_CHANNELS.includes(channel); }
  private decide(m: InboundMessage): Promise<{ claim: boolean }> {
    return this.deps.decide ? this.deps.decide(m) : wouldRoute(this.prisma, m, { now: this.now() });
  }

  /** The relay exists only when the product `marketplace` has a callbackUrl at the owner; missing = count-only warning, row still recorded. */
  private async relayReady(db: any): Promise<boolean> {
    const conf = await db.commsProductConfig.findUnique({ where: { product: INBOUND_RELAY_PRODUCT }, select: { callbackUrl: true } });
    const ok = !!conf?.callbackUrl;
    if (!ok && !this.warnedNoCallback) {
      this.warnedNoCallback = true;
      this.deps.logger?.warn(`inbound relay not configured: product ${INBOUND_RELAY_PRODUCT} has no callbackUrl (count-only; the IN row is recorded and not relayed)`);
    }
    return ok;
  }

  private async insertRelay(db: any, m: InboundMessage, logId: string, held: boolean): Promise<void> {
    const payload = encodeInboundRelayPayload({ ...m, logId }, { held, mode: this.deps.modeOf(m.channel) });
    await db.outboxEvent.createMany({
      data: [{
        type: INBOUND_RELAY_TYPE, aggregateType: 'MessageLog', aggregateId: logId, target: `PRODUCT:${INBOUND_RELAY_PRODUCT}`,
        payload: payload as any, status: 'PENDING', dedupeKey: inboundRelayDedupeKey(m, logId),
        nextAttemptAt: new Date(this.now() + (held ? this.holdMs : 0)),
      }],
      skipDuplicates: true,
    });
  }

  /** Inside receive's IN-row transaction. */
  async hold(tx: any, m: InboundMessage, row: { id: string }): Promise<void> {
    if (!this.handles(m.channel) || !this.enabled()) return;
    if (!(await this.relayReady(tx))) return;
    await this.insertRelay(tx, m, row.id, true);
  }

  private async cancel(id: string, reason: string): Promise<void> {
    const row = await this.prisma.outboxEvent.findUnique({ where: { id } });
    if (!row) return;
    await this.prisma.outboxEvent.updateMany({
      where: { id, status: { in: ['PENDING', 'FAILED'] } },
      data: { status: 'DEAD', lastError: reason, payload: scrubInboundRelayPayload(row.payload as InboundRelayPayload) as any, nextAttemptAt: new Date(this.now()) },
    });
  }

  private async release(row: any): Promise<void> {
    const payload = row.payload as InboundRelayPayload;
    if (!payload?.held) return;
    await this.prisma.outboxEvent.updateMany({ where: { id: row.id, status: { in: ['PENDING', 'FAILED'] } }, data: { payload: { ...payload, held: false } as any, nextAttemptAt: new Date(this.now()) } });
  }

  async afterRouters(m: InboundMessage, row: { id: string }, claimed: boolean): Promise<void> {
    const relay = await this.prisma.outboxEvent.findUnique({ where: { dedupeKey: inboundRelayDedupeKey(m, row.id) } });
    if (!relay) return;
    const payload = relay.payload as InboundRelayPayload;
    if (relay.status === 'SENT' || relay.status === 'DEAD') return;
    // A router claim always wins (a concurrent duplicate may already have released the HELD row: the claim still cancels it before delivery).
    if (claimed) await this.cancel(relay.id, ROUTER_CLAIMED_REASON); else await this.release(relay);
  }

  async onDuplicate(m: InboundMessage, row: { id: string }): Promise<void> {
    if (!this.handles(m.channel) || !this.enabled()) return;
    const dedupeKey = inboundRelayDedupeKey(m, row.id);
    const relay = await this.prisma.outboxEvent.findUnique({ where: { dedupeKey } });
    if (relay) {
      const payload = relay.payload as InboundRelayPayload;
      if (!payload?.held || relay.status === 'SENT' || relay.status === 'DEAD') return;
      if ((await this.decide(m)).claim) await this.cancel(relay.id, ROUTER_CLAIMED_REASON); else await this.release(relay);
      return;
    }
    // Cut-over: a message recorded before the relay existed is evaluated with wouldRoute and relayed once when no router would claim it.
    if ((await this.decide(m)).claim) return;
    if (!(await this.relayReady(this.prisma))) return;
    await this.insertRelay(this.prisma, m, row.id, false);
  }

  /** Outbox handler for `INBOUND_RELAY_TYPE`: the sweeper. A HELD row is re-evaluated; only a released row is posted unchecked. */
  async deliver(event: { id: string; payload: unknown }): Promise<void> {
    const payload = event.payload as InboundRelayPayload;
    if (!payload || payload.scrubbed === true) return; // already delivered and scrubbed: a redelivery is a no-op
    const m = decodeInboundRelayPayload(payload);
    if (!m) throw new Error('inbound relay payload has no message');
    if (!this.handles(m.channel)) { // F2: never post a channel the receiver does not handle (e.g. EMAIL) to the booking callback
      await this.cancel(event.id, 'CHANNEL_NOT_RELAYED');
      throw new OutboxCancelledError('CHANNEL_NOT_RELAYED');
    }
    if (payload.held === true) {
      const decision = await this.decide(m);
      if (decision.claim) {
        await this.cancel(event.id, ROUTER_CLAIMED_REASON);
        throw new OutboxCancelledError(ROUTER_CLAIMED_REASON);
      }
    }
    if (!this.deps.post) throw new Error('inbound relay post is not configured');
    await this.deps.post(m, { eventId: payload.eventId, product: payload.product ?? INBOUND_RELAY_PRODUCT });
    await this.prisma.outboxEvent.updateMany({ where: { id: event.id }, data: { payload: scrubInboundRelayPayload(payload) as any } });
  }

  /**
   * Periodic scrub of DEAD relay rows older than 7 days (called from CommsService.tick); returns the number scrubbed.
   * F1 (PII at rest): ROUTER_CLAIMED rows are already scrubbed and can dominate DEAD, so this pages over ALL old DEAD rows in
   * `id` order with a cursor and a persistent cross-tick position; a 200-row page of already-scrubbed rows can never starve an
   * unscubbed row behind it.
   */
  async scrubDead(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - this.deadScrubAfterMs);
    const PAGE = 200;
    const MAX_PAGES = 100; // up to 20k rows per tick; the cursor persists for the next tick when the cap is hit
    let cursor = this.scrubCursor;
    let exhausted = false;
    let n = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const rows = await this.prisma.outboxEvent.findMany({
        where: { type: INBOUND_RELAY_TYPE, status: 'DEAD', createdAt: { lt: cutoff } },
        orderBy: { id: 'asc' }, take: PAGE,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (rows.length === 0) { exhausted = true; break; }
      for (const r of rows) {
        const payload = r.payload as InboundRelayPayload;
        if (payload?.scrubbed === true) continue;
        await this.prisma.outboxEvent.updateMany({ where: { id: r.id, status: 'DEAD' }, data: { payload: scrubInboundRelayPayload(payload) as any } });
        n++;
      }
      cursor = rows[rows.length - 1].id;
      if (rows.length < PAGE) { exhausted = true; break; }
    }
    this.scrubCursor = exhausted ? undefined : cursor;
    return n;
  }
}
