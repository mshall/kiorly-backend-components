import { COMMS_DOC_CHANNELS, type ChannelConfigDoc, type ProviderRate } from './channel-config';

/**
 * Runtime view of the channel document's hub extras (ADR-101): provider order per purpose and the rate card. Set once at boot from a VALID document
 * (bootChannelConfig); empty without a document, so nothing changes until ops configures it. Values are settings, never secrets.
 */
type CommsChannel = 'WHATSAPP' | 'SMS' | 'EMAIL' | 'PUSH' | 'WEB_PUSH';
const DOC_CHANNEL: Partial<Record<CommsChannel, (typeof COMMS_DOC_CHANNELS)[number]>> = { WHATSAPP: 'whatsapp_messages', SMS: 'sms', EMAIL: 'email' };
let current: { purposeOrder: Record<string, Record<string, string[]>>; rates: Record<string, Record<string, ProviderRate>> } = { purposeOrder: {}, rates: {} };

export function setCommsSettings(doc: Pick<ChannelConfigDoc, 'channels'> | null | undefined): void {
  const next = { purposeOrder: {} as Record<string, Record<string, string[]>>, rates: {} as Record<string, Record<string, ProviderRate>> };
  for (const ch of COMMS_DOC_CHANNELS) {
    const e = doc?.channels?.[ch]; if (!e) continue;
    if (e.purposeOrder) next.purposeOrder[ch] = { ...e.purposeOrder };
    if (e.rates) next.rates[ch] = { ...e.rates };
  }
  current = next;
}
/** Provider order for a purpose on a hub channel, or undefined (the channel's own failover order applies). */
export function providerOrderFor(channel: string, purpose: string): string[] | undefined {
  const dc = DOC_CHANNEL[channel as CommsChannel]; return dc ? current.purposeOrder[dc]?.[purpose] : undefined;
}
/** Rate line for (channel, provider), falling back to the channel's `default` line; undefined = cost unknown (never invented). */
export function rateFor(channel: string, provider: string | null | undefined): ProviderRate | undefined {
  const dc = DOC_CHANNEL[channel as CommsChannel]; if (!dc) return undefined;
  const r = current.rates[dc]; if (!r) return undefined;
  return (provider ? r[provider] : undefined) ?? r.default;
}
