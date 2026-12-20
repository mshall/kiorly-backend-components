import type { ProviderRate } from '../channel-config/channel-config-public';

// GSM 03.38 basic set and extension table (extension characters count twice).
const GSM_BASIC = new Set([..."@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà"]);
const GSM_EXT = new Set([..."^{}\\[~]|€\f"]);

/** SMS segments for a text: GSM-7 160 single / 153 per part, otherwise UCS-2 70 single / 67 per part (UTF-16 code units). */
export function smsSegments(text: string): number {
  let septets = 0; let gsm = true;
  for (const ch of text) { if (GSM_BASIC.has(ch)) septets += 1; else if (GSM_EXT.has(ch)) septets += 2; else { gsm = false; break; } }
  if (gsm) return septets <= 160 ? 1 : Math.ceil(septets / 153);
  const units = text.length; // UTF-16 code units
  return units <= 70 ? 1 : Math.ceil(units / 67);
}

/** Billable units and cost of one attempt; cost absent when no rate line applies (never invented). */
export function attemptCost(channel: string, text: string, rate: ProviderRate | undefined): { units: number; costMinor: number | null; currency: string | null } {
  const units = channel === 'SMS' ? smsSegments(text) : 1;
  if (!rate) return { units, costMinor: null, currency: null };
  return { units, costMinor: (rate.perMessageMinor ?? 0) + (rate.perUnitMinor ?? 0) * units, currency: rate.currency };
}
