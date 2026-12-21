import { COMMS_PURPOSES, plannedChain, type CommsChannel } from '@kiorly/contracts';

/**
 * ADR-101 routing engine, the pure part (steps 4 to 6): consent and suppression, the chain, quiet hours. No Nest, no database: the service gathers the
 * facts (addresses, suppression rows, quiet-hours ends) and this function decides. Steps 1 to 3 (authorise, validate, idempotency) are in the service;
 * step 7 (rate) and 8 (send with fallback) drive MessagingHub per attempt; step 9 reports.
 */
export interface Suppression { channel: CommsChannel | 'ALL'; reason: 'STOP' | 'BOUNCE' | 'COMPLAINT' }
export interface RouteInput {
  purpose: string;
  restriction?: readonly string[];
  preferred?: readonly string[];
  addresses: Partial<Record<CommsChannel, boolean>>;
  suppressions: readonly Suppression[];
  /** epoch ms until which the channel is in quiet hours (null = not quiet) */
  quietUntil: (channel: CommsChannel) => number | null;
  /** channels the hub cannot use now (disabled, provider unconfigured, template not approved) */
  unavailable?: readonly CommsChannel[];
  notBefore?: number;
  now: number;
}
export type RouteDecision =
  | { kind: 'SEND'; chain: CommsChannel[] }
  | { kind: 'SCHEDULED'; chain: CommsChannel[]; at: number }
  | { kind: 'SUPPRESSED'; reason: 'RECIPIENT_OPTED_OUT' | 'ADDRESS_SUPPRESSED' | 'NO_ROUTE' };

export const purposeClass = (purpose: string): string => COMMS_PURPOSES.find((p) => p.code === purpose)?.class ?? 'TRANSACTIONAL';
const respectsQuiet = (purpose: string) => COMMS_PURPOSES.find((p) => p.code === purpose)?.quietHours === 'RESPECT';

export function route(i: RouteInput): RouteDecision {
  const cls = purposeClass(i.purpose);
  const essential = cls === 'SECURITY' || cls === 'SAFETY';
  let chain = plannedChain(i.purpose, { channels: i.restriction, preferred: i.preferred });
  const withAddress = chain.filter((c) => i.addresses[c]);
  if (!withAddress.length) return { kind: 'SUPPRESSED', reason: 'NO_ROUTE' };
  // a hard bounce or a complaint removes the address for every class; a STOP removes it except for SECURITY and SAFETY
  const blocked = (c: CommsChannel, reasons: Suppression['reason'][]) => i.suppressions.some((s) => (s.channel === c || s.channel === 'ALL') && reasons.includes(s.reason));
  const hard = withAddress.filter((c) => !blocked(c, ['BOUNCE', 'COMPLAINT']));
  if (!hard.length) return { kind: 'SUPPRESSED', reason: 'ADDRESS_SUPPRESSED' };
  const consented = essential ? hard : hard.filter((c) => !blocked(c, ['STOP']));
  if (!consented.length) return { kind: 'SUPPRESSED', reason: 'RECIPIENT_OPTED_OUT' };
  chain = consented.filter((c) => !(i.unavailable ?? []).includes(c));
  if (!chain.length) return { kind: 'SUPPRESSED', reason: 'NO_ROUTE' };
  if (cls === 'MARKETING') chain = chain.slice(0, 1); // never falls back
  let at = i.notBefore && i.notBefore > i.now ? i.notBefore : 0;
  if (respectsQuiet(i.purpose)) { const q = i.quietUntil(chain[0]!); if (q && q > Math.max(i.now, at)) at = q; }
  return at > i.now ? { kind: 'SCHEDULED', chain, at } : { kind: 'SEND', chain };
}
