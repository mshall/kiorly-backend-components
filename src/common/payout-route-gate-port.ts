/**
 * COM-3: how Pay's payout run reaches the funds-flow counsel gate of the commissions module (neither imports the other). In REAL mode a deposit may be paid out only through a payout / settlement route
 * counsel approved for the organisation's market; the port answers with a reason code when it may not. Mock mode and pre-0.43.0/0.46.0 pins treat no registered gate as nothing blocked; in REAL mode on BC >= 0.43.0/0.46.0 PayService refuses boot (assertCounselBoot) and runPayouts with 503 PAYOUT_GATE_UNBOUND (payoutGateRefusal) when the gate is unbound.
 */
export const PAYOUT_ROUTE_GATE_PORT = 'PAYOUT_ROUTE_GATE_PORT';
export interface PayoutRouteGatePort {
  /** Reason code when a deposit paid through `psp` must NOT be paid out for this organisation now, else null. */
  blockedReason(orgRef: string, psp: string): Promise<string | null>;
}
