/**
 * Operator-facing lifecycle state of one payment integration. The state is derived ONLY from evidence the server holds; nothing is "healthy" because it is configured.
 *
 *  NOT_CONFIGURED         real mode is off (mock) or secrets / required variables are missing, so nothing real can run
 *  DISABLED               fully configured but switched off (PAYMENT_ENABLED_PSPS / settings)
 *  CONFIGURED             enabled and complete; no sandbox evidence yet (the local signature self-test is NOT sandbox evidence)
 *  SANDBOX_TESTED         sandbox mode and the authenticated read-only probe to the vendor sandbox succeeded in this check
 *  LIVE_APPROVAL_REQUIRED live mode (or live keys) without the two-person INTEGRATION_MODES approval: no live money can move
 *  AVAILABLE              live mode, approved, complete, probe succeeded in this check, circuit closed
 *  DEGRADED               enabled and complete but the circuit breaker is not closed, the probe failed, the self-test failed or problems are reported
 */
export type IntegrationState = 'NOT_CONFIGURED' | 'CONFIGURED' | 'SANDBOX_TESTED' | 'AVAILABLE' | 'DEGRADED' | 'DISABLED' | 'LIVE_APPROVAL_REQUIRED';
export interface StateInput {
  real: boolean; enabled: boolean; ready: boolean; mode: 'sandbox' | 'live';
  selfTestOk: boolean; breakerState: string | null; liveProbe: { ok: boolean } | null; liveApproved: boolean; hardProblems: number;
}
export function deriveIntegrationState(i: StateInput): { state: IntegrationState; evidence: string } {
  if (!i.real) return { state: 'NOT_CONFIGURED', evidence: 'Payments run in mock mode: no vendor is contacted.' };
  if (!i.enabled) return { state: i.ready ? 'DISABLED' : 'NOT_CONFIGURED', evidence: i.ready ? 'Configured but not enabled.' : 'Not enabled and secrets or variables are missing.' };
  if (!i.ready) return { state: 'NOT_CONFIGURED', evidence: 'Required secrets or variables are missing.' };
  if (i.breakerState && i.breakerState !== 'CLOSED') return { state: 'DEGRADED', evidence: `Circuit breaker is ${i.breakerState}.` };
  if (!i.selfTestOk) return { state: 'DEGRADED', evidence: 'The local signature self-test failed.' };
  if (i.hardProblems > 0) return { state: 'DEGRADED', evidence: 'Configuration problems are reported.' };
  if (!i.liveApproved) return i.mode === 'live' ? { state: 'LIVE_APPROVAL_REQUIRED', evidence: 'Live mode is configured but INTEGRATION_MODES does not approve it as real.' } : { state: 'CONFIGURED', evidence: 'Complete; any vendor call (sandbox included) still needs the INTEGRATION_MODES approval.' };
  if (i.liveProbe && !i.liveProbe.ok) return { state: 'DEGRADED', evidence: 'The authenticated vendor probe failed.' };
  if (i.mode === 'live') return i.liveProbe?.ok ? { state: 'AVAILABLE', evidence: 'Approved, complete and the vendor probe succeeded in this check.' } : { state: 'CONFIGURED', evidence: 'Approved and complete; run the live probe to show AVAILABLE.' };
  return i.liveProbe?.ok ? { state: 'SANDBOX_TESTED', evidence: 'The authenticated sandbox probe succeeded in this check.' } : { state: 'CONFIGURED', evidence: 'Complete; no sandbox evidence in this check (run the live probe).' };
}
