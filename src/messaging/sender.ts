import type { OutboundMessage } from './messaging.types';

/**
 * ADR-101 step 7: the ACTIVE sender profile of the organisation. E-mail keeps the platform's verified ADDRESS and only gains the approved display name
 * ("Al Nour Clinic via Kiorly" <noreply@...>); SMS uses the approved sender id (registered with the operator before approval). Anything else: the configured sender.
 */
export function senderFor(channel: string, configured: string, sender?: OutboundMessage['sender']): string {
  if (channel === 'EMAIL' && sender?.emailFromName) {
    const addr = /<([^>]+)>/.exec(configured)?.[1] ?? configured.trim();
    if (!addr.includes('@')) return configured;
    return `"${sender.emailFromName.replace(/["\\\r\n<>]/g, '').slice(0, 60)}" <${addr}>`;
  }
  if (channel === 'SMS' && sender?.smsSenderId) return sender.smsSenderId;
  return configured;
}

