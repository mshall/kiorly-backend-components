import { approvedTargets, decideNextAttempt, validateFailoverPolicy, type ApprovedFailoverPolicy, type AttemptVerdict, type AttemptView, type FailureClass, type PaymentAttemptStatus } from '@kiorly/pay-contract';

/**
 * W65 gap 3: the orchestrator's seam to the contract's approved-failover policy. The policy is DATA in the control-plane document (`failoverPolicy`, maker-checker like the rest);
 * absent = no failover at all. Pure: no storage, no provider call.
 */
export interface AttemptRow { id: string; providerId: string; providerAccountId: string; state: string; failureClass?: string | null; idempotencyKey: string; resolvedBy?: string | null }

/** DB attempt states to the contract's attempt statuses. Fail closed: a state we do not recognise is UNKNOWN (blocks every other provider). A created session (SUCCEEDED) is still PENDING: the payer can pay it. */
export function attemptViews(rows: readonly AttemptRow[]): AttemptView[] {
  const status = (s: string): PaymentAttemptStatus => (s === 'STARTED' ? 'SUBMITTED' : s === 'PENDING' || s === 'SUCCEEDED' ? 'PENDING' : s === 'FAILED' ? 'FAILED' : s === 'CANCELED' ? 'CANCELED' : 'UNKNOWN');
  return rows.map((r) => ({ attemptId: r.id, providerId: r.providerId, providerAccountId: r.providerAccountId, status: status(r.state), ...(r.failureClass ? { failureClass: r.failureClass as FailureClass } : {}), idempotencyKey: r.idempotencyKey, ...(r.resolvedBy === 'INQUIRY' ? { resolvedByInquiry: true } : {}) }));
}

export const failoverPolicyOf = (doc: { failoverPolicy?: ApprovedFailoverPolicy }): ApprovedFailoverPolicy | undefined => doc.failoverPolicy;
export const failoverPolicyProblems = (p: unknown, accountIds: readonly string[]): string[] => {
  if (p === undefined) return [];
  if (!p || typeof p !== 'object' || !Array.isArray((p as ApprovedFailoverPolicy).pairs)) return ['/failoverPolicy must be an object with a pairs array'];
  const pol = p as ApprovedFailoverPolicy;
  return [...validateFailoverPolicy(pol).map((x) => `/failoverPolicy/${x}`), ...pol.pairs.flatMap((x, i) => [x.from, x.to].filter((a) => !accountIds.includes(a)).map((a) => `/failoverPolicy/pairs/${i} names an unknown provider account ${a}`))];
};

/** After a failure that proves the provider did nothing: which accounts may take the payment next (empty = no failover is approved, the payment fails with nothing charged). */
export function failoverTargets(policy: ApprovedFailoverPolicy | undefined, from: string, scope: { country: string; method: string }, cls: FailureClass, tried: readonly string[]): string[] {
  return approvedTargets(policy, from, scope, cls).filter((t) => !tried.includes(t));
}

/** The full payment-level check, run again right before a failover call (defence in depth: history is read from the database, not from the loop's memory). */
export function failoverVerdict(policy: ApprovedFailoverPolicy | undefined, rows: readonly AttemptRow[], wantedAccountId: string, scope: { country: string; method: string }): AttemptVerdict {
  return decideNextAttempt(attemptViews(rows), wantedAccountId, { ...(policy ? { policy } : {}), scope });
}
