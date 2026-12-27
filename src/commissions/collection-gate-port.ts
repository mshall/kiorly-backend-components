import type { GateDecision } from './commission-policy';

/**
 * Narrow enforcement port for the commission COLLECTION_MODE counsel gate (P12-16 PR-4 governance/enforcement split).
 * Separate from COUNSEL_GATE_PORT (which is the console status `{ state(market) }` shape) and PAYOUT_ROUTE_GATE_PORT (`blockedReason`).
 */
export const COLLECTION_GATE_PORT = 'COLLECTION_GATE_PORT';
export interface CollectionGatePort {
  /** Gate decision for starting `mode` in `market`; mock mode always allows, real mode fails closed on unavailable/unapproved records. */
  modeDecision(market: string, mode: string): Promise<GateDecision>;
}

export const COLLECTION_GATE_UNBOUND = 'COLLECTION_GATE_UNBOUND';

/**
 * Run-time fail-closed guard mirroring `payoutGateRefusal` (common/counsel-source-binding.ts): in real payment mode, with NEITHER a
 * `CollectionGatePort` NOR a legacy policy gate bound, an absent gate must never mean "nothing is blocked". Mock mode never refuses.
 */
export function collectionGateRefusal(i: { real: boolean; collectionGate?: CollectionGatePort | null; policy?: { gate?: unknown } | null }): string | null {
  if (!i.real) return null;
  const portOk = typeof i.collectionGate?.modeDecision === 'function';
  const policyOk = typeof i.policy?.gate === 'function';
  if (portOk || policyOk) return null;
  return 'COLLECTION_GATE_PORT is not bound (no modeDecision function and no policy.gate function): refusing to run commission collection in real payment mode (an absent gate would mean nothing is blocked)';
}
