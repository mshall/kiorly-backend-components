import type { Channel, ChannelAdapter, RenderedMessage, SendOutcome, StatusEvent } from '@kiorly/contracts/notify';
import { normalizeVendorStatus } from '@kiorly/contracts/notify';
import { providerEnv } from '../common/providers/env';
import { messagingKindOf, messagingMapping } from '../common/providers/real-adapters';
import type { MessagingHub } from './messaging.hub';
import type { MsgChannel, OutboundMessage } from './messaging.types';

/** Plain text the legacy MessagingAdapter transports carry for a channel-specific notify body. */
export function flattenBody(m: RenderedMessage): string {
  switch (m.channel) {
    case 'SMS': return (m.body as { text: string }).text;
    case 'EMAIL': return (m.body as { text: string }).text;
    case 'PUSH': return (m.body as { body: string }).body;
    case 'INAPP': return (m.body as { body: string }).body;
    case 'WHATSAPP': { const b = m.body as { text?: string; template?: { vars: Record<string, string> } }; return b.text ?? b.template?.vars.body ?? ''; }
  }
}

/** Named values of a WhatsApp template (everything but the full rendered `body`), the parameters a Meta template is sent with. */
export function whatsappVars(m: RenderedMessage): Record<string, string> | undefined {
  const v = (m.body as { template?: { vars?: Record<string, string> } }).template?.vars;
  if (!v) return undefined;
  const { body: _body, ...rest } = v;
  return rest;
}

/**
 * notify ChannelAdapter over the existing MessagingHub: the hub still owns the MessageLog row, the mock/real adapter choice
 * (SMS_MODE / EMAIL_MODE / WHATSAPP_MODE) and the HTTP vendor mapping, so behaviour in mock and real mode is unchanged.
 * parseWebhook / verify reuse the vendor mapping, with statuses normalized through the shared status model.
 */
export class HubChannelAdapter implements ChannelAdapter {
  constructor(public readonly channel: Exclude<Channel, 'INAPP'>, private readonly hub: Pick<MessagingHub, 'send' | 'channelMode'>) {}
  get mode(): 'mock' | 'real' { return this.hub.channelMode(this.channel as MsgChannel); }

  async send(m: RenderedMessage): Promise<SendOutcome> {
    const r = await this.hub.send({
      messageId: m.metadata?.messageId, channel: this.channel as MsgChannel, sub: m.metadata?.sub, to: m.to,
      templateId: m.metadata?.templateId ?? m.type, locale: m.locale, body: flattenBody(m),
      // W2-MP-CONTENT: what was asked for and which template and translation version produced the text (stored on the MessageLog row)
      ...(m.requestedLocale ? { requestedLocale: m.requestedLocale } : {}), ...(m.templateVersion !== undefined ? { templateVersion: m.templateVersion } : {}),
      ...(m.metadata?.translationVersion ? { translationVersion: Number(m.metadata.translationVersion) } : {}), ...(m.metadata?.translationReview ? { translationReview: m.metadata.translationReview } : {}),
      ...(m.channel === 'WHATSAPP' ? { variables: whatsappVars(m) } : {}),
      ...(m.metadata?.messageClass ? { messageClass: m.metadata.messageClass as OutboundMessage['messageClass'] } : {}), ...(m.metadata?.market ? { market: m.metadata.market } : {}),
      ...(m.metadata?.unsubscribeUrl ? { unsubscribeUrl: m.metadata.unsubscribeUrl } : {}), ...(m.metadata?.conversational === 'true' ? { conversational: true } : {}),
      subject: m.channel === 'EMAIL' ? (m.body as { subject?: string }).subject : m.channel === 'PUSH' ? (m.body as { title?: string }).title : undefined,
    });
    return { ok: r.ok, providerRef: r.providerRef ?? undefined, error: r.error ?? undefined };
  }

  parseWebhook(rawBody: string): StatusEvent[] {
    const kind = messagingKindOf(this.channel);
    if (!kind) return [];
    const out: StatusEvent[] = [];
    for (const e of messagingMapping(kind).parseStatusWebhook(rawBody)) {
      const status = normalizeVendorStatus(this.channel, e.status);
      if (status) out.push({ providerRef: e.providerRef, status, ...(e.error ? { error: e.error } : {}), ...(e.occurredAt ? { occurredAt: e.occurredAt } : {}) });
    }
    return out;
  }

  verify(rawBody: string, headers: Record<string, unknown> = {}): boolean {
    const kind = messagingKindOf(this.channel);
    if (!kind) return false;
    return messagingMapping(kind).verifyWebhook({ secret: providerEnv(kind).webhookSecret, rawBody, headers });
  }
}

/**
 * First-class in-app inbox channel. The inbox IS the engagement `Message` row (channel INAPP, read by GET /inbox), so storing
 * is already done by the caller: this adapter acknowledges it so the layer records an INAPP attempt like any other channel.
 */
export class InboxChannelAdapter implements ChannelAdapter {
  readonly channel = 'INAPP' as const;
  readonly mode = 'real' as const; // always on: there is no mock inbox, the table is the inbox
  async send(m: RenderedMessage): Promise<SendOutcome> { return { ok: true, providerRef: `inapp:${m.metadata?.messageId ?? m.notificationId}` }; }
  parseWebhook(): StatusEvent[] { return []; }
  verify(): boolean { return false; }
}
