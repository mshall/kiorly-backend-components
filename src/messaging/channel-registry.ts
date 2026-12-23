import type { OutboundMessage, SendContext, SendResult } from './messaging.types';

/**
 * Open channel registry (W64). Channels are REGISTERED adapters keyed by a string id, so a new channel (in-app, RCS, voice ...) is added by registering an adapter,
 * not by editing the closed `MSG_CHANNELS` tuple. Existing adapters register unchanged (`registerLegacy`): nothing about SMS, e-mail, WhatsApp or push behaviour changes.
 * Additive and not wired in yet.
 */
export type ChannelId = string;
export type HubMessage = Omit<OutboundMessage, 'channel'> & { channel: ChannelId };
export interface HubAdapter { readonly channel: ChannelId; readonly mode: 'mock' | 'real'; send(m: HubMessage, ctx?: SendContext): Promise<SendResult> }

const ID = /^[A-Z][A-Z0-9_]{1,30}$/;

export class ChannelRegistry {
  private readonly map = new Map<ChannelId, HubAdapter>();
  register(a: HubAdapter, o: { replace?: boolean } = {}): this {
    if (!ID.test(a.channel)) throw new Error(`invalid channel id ${a.channel}`);
    if (this.map.has(a.channel) && !o.replace) throw new Error(`channel ${a.channel} already registered`);
    this.map.set(a.channel, a); return this;
  }
  /** An existing MessagingAdapter (channel typed as the closed tuple) registers as it is. */
  registerLegacy(a: { channel: ChannelId; mode: 'mock' | 'real'; send(m: OutboundMessage, ctx?: SendContext): Promise<SendResult> }, o: { replace?: boolean } = {}): this { return this.register(a as unknown as HubAdapter, o); }
  has(c: ChannelId) { return this.map.has(c); }
  get(c: ChannelId) { return this.map.get(c); }
  channels(): ChannelId[] { return [...this.map.keys()]; }
  /** Unknown channel is a result, not an exception: the router treats it as "channel unavailable" and moves on. */
  async send(m: HubMessage, ctx?: SendContext): Promise<SendResult> {
    const a = this.map.get(m.channel);
    if (!a) return { ok: false, providerRef: '', error: 'CHANNEL_NOT_REGISTERED', retryable: false };
    try { return await a.send(m, ctx); } catch { return { ok: false, providerRef: '', error: 'PROVIDER_ERROR' }; }
  }
}

/** Where an in-app message goes: the product's own inbox store. The hub never keeps the text. */
export interface InAppSink { deliver(i: { messageId: string; to: string; templateId: string; subject?: string; body: string; data: Record<string, string | number | boolean> }): Promise<{ ref: string }> }

/**
 * IN_APP as a hub channel. `to` is an opaque user reference (never a phone or e-mail). Idempotent on messageId (the sink must upsert on it). The data payload is
 * reduced to short scalar values (ids, flags), so a nested object or a long free-text value cannot ride along.
 */
export class InAppAdapter implements HubAdapter {
  readonly channel = 'IN_APP'; readonly mode = 'real' as const;
  constructor(private readonly sink: InAppSink) {}
  async send(m: HubMessage): Promise<SendResult> {
    if (!m.messageId) return { ok: false, providerRef: '', error: 'IN_APP_MESSAGE_ID_REQUIRED', retryable: false };
    if (!m.to || m.to.includes('@') || /^\+?\d{7,}$/.test(m.to)) return { ok: false, providerRef: '', error: 'IN_APP_RECIPIENT_MUST_BE_USER_REF', retryable: false, recipientRejected: true };
    const data: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(m.data ?? {})) if ((typeof v === 'string' && v.length <= 80) || typeof v === 'number' || typeof v === 'boolean') data[k] = v;
    try { const r = await this.sink.deliver({ messageId: m.messageId, to: m.to, templateId: m.templateId, subject: m.subject, body: m.body, data }); return { ok: true, providerRef: r.ref, provider: 'in-app' }; }
    catch { return { ok: false, providerRef: '', error: 'PROVIDER_ERROR' }; }
  }
}

/** Provider selection precedence: tenant > country (market) > default. */
export interface ProviderLayer { providers?: string[] }
export interface ProviderSelectionInput {
  channel: ChannelId; tenantId?: string; market?: string;
  tenants?: Record<string, Record<ChannelId, ProviderLayer | undefined> | undefined>;
  markets?: Record<string, Record<ChannelId, ProviderLayer | undefined> | undefined>;
  defaults: string[];
  /** The approved provider catalogue: a tenant or market layer naming anything else is ignored (reported in `ignored`), so a tenant can only choose among approved providers. */
  allowed?: readonly string[];
}
export interface ProviderSelection { providers: string[]; source: 'tenant' | 'market' | 'default'; ignored: string[] }

export function resolveProviderOrder(i: ProviderSelectionInput): ProviderSelection {
  const ignored: string[] = [];
  const clean = (list?: string[]) => { const ok = (list ?? []).filter((p) => !i.allowed || i.allowed.includes(p)); for (const p of list ?? []) if (i.allowed && !i.allowed.includes(p)) ignored.push(p); return [...new Set(ok)]; };
  const t = i.tenantId ? clean(i.tenants?.[i.tenantId]?.[i.channel]?.providers) : [];
  if (t.length) return { providers: t, source: 'tenant', ignored };
  const m = i.market ? clean(i.markets?.[i.market.toUpperCase()]?.[i.channel]?.providers) : [];
  if (m.length) return { providers: m, source: 'market', ignored };
  return { providers: [...i.defaults], source: 'default', ignored };
}
