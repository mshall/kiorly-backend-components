/**
 * CLOSE-030 OPS-06 support domain queues + escalation (pure).
 */
import { normalizeSupportPriority } from '../ops/ops-public';

export const SUPPORT_QUEUES = [
  'BOOKING', 'PAYMENT', 'PHARMACY', 'LAB', 'IMAGING', 'PROVIDER_ONBOARDING', 'ACCOUNT', 'IDENTITY', 'TECHNICAL', 'GENERAL',
] as const;
export type SupportQueue = (typeof SUPPORT_QUEUES)[number];

const PREFIX_QUEUE: ReadonlyArray<readonly [string, SupportQueue]> = [
  ['kx_bk_', 'BOOKING'],
  ['pay_', 'PAYMENT'],
  ['kx_ph_', 'PHARMACY'],
  ['kx_lab_', 'LAB'],
  ['kx_img_', 'IMAGING'],
  ['kx_po_', 'PROVIDER_ONBOARDING'],
  ['acct_', 'ACCOUNT'],
  ['idp_', 'IDENTITY'],
];

export function normalizeSupportQueue(raw: unknown): SupportQueue {
  const q = String(raw ?? 'GENERAL').toUpperCase();
  return (SUPPORT_QUEUES as readonly string[]).includes(q) ? (q as SupportQueue) : 'GENERAL';
}

export function inferQueueFromReference(ref: string | null | undefined): SupportQueue {
  const r = (ref ?? '').trim();
  if (!r) return 'GENERAL';
  for (const [pfx, q] of PREFIX_QUEUE) if (r.startsWith(pfx)) return q;
  if (/booking|appointment/i.test(r)) return 'BOOKING';
  if (/payment|refund|payout/i.test(r)) return 'PAYMENT';
  return 'GENERAL';
}

export function escalationTierOf(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1;
  return Math.min(3, Math.max(1, Math.floor(n)));
}

/** Tier ≥ 2 forces HIGH priority for SLA boards. */
export function escalationPatch(tier: number, currentPriority?: string) {
  const escalationTier = escalationTierOf(tier);
  const priority = escalationTier >= 2 ? 'HIGH' : normalizeSupportPriority(currentPriority);
  return { escalationTier, priority, escalatedAt: new Date().toISOString() };
}