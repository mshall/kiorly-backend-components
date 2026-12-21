import { providerEnv } from '../common/providers/env';
import { newMessageId, smtpConfigFromEnv, smtpSend, SmtpError, type SmtpConfig, type SmtpMessage } from '../common/providers/vendors/smtp';
import { effectiveMessagingConfig } from './messaging-config';
import { senderFor } from './sender';
import type { MessagingAdapter, OutboundMessage, SendContext, SendResult } from './messaging.types';

export interface SmtpAdapterDeps { env?: Record<string, string | undefined>; send?: (c: SmtpConfig, m: SmtpMessage) => Promise<{ providerRef: string }> }

/**
 * EMAIL_PROVIDER=smtp: authenticated SMTP submission (see common/providers/vendors/smtp.ts). Same rules as the HTTP e-mail path: marketing mail never leaves without a one-click
 * unsubscribe (RFC 8058 headers), transactional mail never carries them, the channel can be disabled by configuration, and error codes are the stored short codes the hub already understands.
 * SMTP reports acceptance only (SENT): there is no delivery webhook, so DELIVERED / READ never arrive for this provider.
 */
export class SmtpEmailAdapter implements MessagingAdapter {
  readonly mode = 'real' as const;
  readonly channel = 'EMAIL' as const;
  constructor(private readonly deps: SmtpAdapterDeps = {}) {}
  async send(m: OutboundMessage, ctx?: SendContext): Promise<SendResult> {
    const env = this.deps.env ?? process.env;
    const cfg = ctx?.config ?? effectiveMessagingConfig(undefined, m.market);
    const fail = (error: string, extra: Partial<SendResult> = {}): SendResult => ({ ok: false, providerRef: '', error, provider: 'smtp', ...extra });
    if (cfg.channels?.EMAIL?.enabled === false) return fail('CHANNEL_DISABLED', { retryable: false });
    const marketing = m.messageClass === 'MARKETING';
    if (marketing && !m.unsubscribeUrl) return fail('EMAIL_UNSUBSCRIBE_MISSING', { retryable: false });
    const from = senderFor('EMAIL', (cfg.channels?.EMAIL?.senderId || providerEnv('EMAIL', env).senderId).trim(), m.sender);
    const domain = from.split('@')[1]?.replace(/[>\s].*$/, '') ?? 'localhost';
    const unsub = cfg.channels?.EMAIL?.unsubscribe;
    const headers: Record<string, string> = { ...(m.sender?.replyTo ? { 'Reply-To': m.sender.replyTo } : {}), ...(marketing ? { 'List-Unsubscribe': `<${m.unsubscribeUrl}>${unsub?.mailto ? `, <mailto:${unsub.mailto}>` : ''}`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } : {}) };
    const msg: SmtpMessage = { from, to: m.to, subject: m.subject ?? 'Kiorly', text: m.body, ...(m.html ? { html: m.html } : {}), messageId: newMessageId(domain), headers };
    try {
      const r = await (this.deps.send ?? smtpSend)(smtpConfigFromEnv(env), msg);
      return { ok: true, providerRef: r.providerRef, provider: 'smtp' };
    } catch (e) {
      if (e instanceof SmtpError) return fail(e.code ? `PROVIDER_SMTP_${e.code}` : `PROVIDER_${e.stage === 'TIMEOUT' || e.stage === 'CONNECT_TIMEOUT' ? 'TIMEOUT' : 'NETWORK'}`, { retryable: e.retryable, ...(e.recipientRejected ? { recipientRejected: true } : {}) });
      return fail('PROVIDER_BAD_RESPONSE', { retryable: false });
    }
  }
}
