/**
 * W65 gap 4: a STARTED attempt is written and committed BEFORE the provider call. If the process dies (or the outcome write fails) between the call and the outcome, the attempt stays STARTED:
 * confirm() refuses to send again (correct, the provider may hold a session) but nothing ever resolves it, so the payment hangs. This sweeper moves STARTED attempts older than a safe
 * threshold to UNKNOWN, where resolveUnknown() asks the ORIGINAL provider (status inquiry) and the 24 h escalation applies.
 *
 * It never resends, never fails an attempt, never routes. Bounded (limit per run), idempotent (conditional update on state = STARTED, so a second run or a concurrent run changes nothing twice),
 * clock injected, OFF unless KX_PAY_STARTED_SWEEPER=true. The threshold has a floor so a slow but live provider call is not swept (provider timeouts are far shorter).
 */
export const startedSweeperOn = (env: NodeJS.ProcessEnv = process.env) => env.KX_PAY_STARTED_SWEEPER === 'true';
export const MIN_STALE_MS = 2 * 60_000;
export const DEFAULT_STALE_MS = 10 * 60_000;
export const DEFAULT_LIMIT = 50;

export interface SweepDb {
  paymentAttempt: {
    findMany(a: { where: Record<string, unknown>; orderBy?: Record<string, string>; take?: number }): Promise<Array<{ id: string; paymentId: string; providerAccountId: string; startedAt: Date }>>;
    updateMany(a: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
  };
  paymentIntent: { updateMany(a: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }> };
  auditLog: { create(a: { data: Record<string, unknown> }): Promise<unknown> };
}
export interface SweepResult { checked: number; swept: number; skipped: number }

export async function sweepStartedAttempts(db: SweepDb, o: { now?: () => Date; staleAfterMs?: number; limit?: number; env?: NodeJS.ProcessEnv } = {}): Promise<SweepResult> {
  const out: SweepResult = { checked: 0, swept: 0, skipped: 0 };
  if (!startedSweeperOn(o.env)) return out; // flag off: nothing is read or written
  const now = (o.now ?? (() => new Date()))();
  const stale = Math.max(MIN_STALE_MS, o.staleAfterMs ?? DEFAULT_STALE_MS);
  const limit = Math.min(Math.max(1, Math.floor(o.limit ?? DEFAULT_LIMIT)), 500);
  const cutoff = new Date(now.getTime() - stale);
  const rows = await db.paymentAttempt.findMany({ where: { state: 'STARTED', startedAt: { lt: cutoff } }, orderBy: { startedAt: 'asc' }, take: limit });
  for (const a of rows) {
    out.checked++;
    // conditional on state = STARTED: if the call finished meanwhile (or another sweeper won), the update matches nothing and we touch nothing else
    const moved = await db.paymentAttempt.updateMany({ where: { id: a.id, state: 'STARTED' }, data: { state: 'UNKNOWN', failureClass: 'UNKNOWN', failureCode: 'STARTED_STALE_SWEPT' } });
    if (!moved.count) { out.skipped++; continue; }
    // the payment is only moved out of PROCESSING; it keeps its provider account so inquiry and webhooks resolve it on the original provider
    await db.paymentIntent.updateMany({ where: { id: a.paymentId, status: 'PROCESSING' }, data: { status: 'UNKNOWN', providerAccountId: a.providerAccountId } });
    await db.auditLog.create({ data: { actor: 'system', action: 'pay.started_attempt_swept', resource: 'PaymentAttempt', resourceId: a.id, metadata: { paymentId: a.paymentId, providerAccountId: a.providerAccountId, startedAt: a.startedAt.toISOString(), staleAfterMs: stale } } });
    out.swept++;
  }
  return out;
}
