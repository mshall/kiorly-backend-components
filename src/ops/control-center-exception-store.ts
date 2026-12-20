/**
 * Durable exception lifecycle (Workstream C, 17 Dec 2026). Pure planning of transitions: no Nest, no Prisma, no I/O, no clock reads.
 *
 * Replaces the stateless per-request lifecycle of the exception feed (PR #307, where every record was lost between requests and no action route existed).
 * The persisted record is one row per live exception (dedupeKey = cc:queue:<queueId>); every transition produces an event the service appends to the
 * append-only ControlCenterExceptionEvent table.
 *
 *   OPEN --acknowledge--> ACKNOWLEDGED --resolve--> RESOLVED --verify (a different person)--> VERIFIED (final)
 *   OPEN|ACKNOWLEDGED --dismiss (time-boxed, written justification, not critical-class)--> DISMISSED --window ends--> shown again as OPEN
 *   assign: any non-final state; the assignee must be able to open the underlying queue (checked by the service).
 *
 * Rules kept from the in-memory engine: a critical-class exception cannot be resolved without a verification method and evidence reference, cannot be
 * dismissed, and always needs a verifier different from the resolver. A repeat detection after VERIFIED is a new record, never a reopen of history.
 */
import { DEFAULT_RULES, isCriticalClass, type ExceptionKind, type Severity } from './control-center-exception-map';

export const EXCEPTION_STATES = ['OPEN', 'ACKNOWLEDGED', 'RESOLVED', 'VERIFIED', 'DISMISSED'] as const;
export type ExceptionState = (typeof EXCEPTION_STATES)[number];
export type ExceptionAction = 'ACKNOWLEDGE' | 'ASSIGN' | 'RESOLVE' | 'VERIFY' | 'DISMISS';

export interface StoredException {
  id: string;
  dedupeKey: string;
  queueId: string;
  kind: ExceptionKind;
  severity: Severity;
  state: ExceptionState;
  ownerSub: string | null;
  slaDueAt: Date | null;
  resolvedBy: string | null;
  verificationMethod: string | null;
  verificationEvidenceRef: string | null;
  dismissedUntil: Date | null;
  version: number;
}

export interface ActionInput {
  assigneeSub?: string;
  note?: string;
  verification?: { method?: string; evidenceRef?: string };
  evidenceRef?: string;
  justification?: string;
  until?: string;
}

export type Plan =
  | { ok: true; noop: boolean; toState: ExceptionState; patch: Record<string, unknown>; eventAction: string; note?: string; detail: Record<string, unknown> }
  | { ok: false; status: 400 | 403 | 409; code: string; message: string; field?: string };

const bad = (status: 400 | 403 | 409, code: string, message: string, field?: string): Plan => ({ ok: false, status, code, message, ...(field ? { field } : {}) });
const text = (v: unknown, max: number): string => (typeof v === 'string' ? v.trim().slice(0, max) : '');

/** A dismissal whose window has ended no longer hides the exception: it reads as OPEN again (the stored state is only rewritten by the next action). */
export function effectiveState(r: Pick<StoredException, 'state' | 'dismissedUntil'>, now: Date): ExceptionState {
  return r.state === 'DISMISSED' && (!r.dismissedUntil || r.dismissedUntil.getTime() <= now.getTime()) ? 'OPEN' : r.state;
}

export function planTransition(r: StoredException, action: ExceptionAction, actorSub: string, input: ActionInput, now: Date, cfg = DEFAULT_RULES): Plan {
  const state = effectiveState(r, now);
  const critical = isCriticalClass(r.kind, r.severity);
  switch (action) {
    case 'ACKNOWLEDGE': {
      if (state === 'ACKNOWLEDGED') return { ok: true, noop: true, toState: 'ACKNOWLEDGED', patch: {}, eventAction: 'ACKNOWLEDGED', detail: {} };
      if (state !== 'OPEN') return bad(409, 'BAD_TRANSITION', `Cannot acknowledge an exception in state ${state}`);
      return { ok: true, noop: false, toState: 'ACKNOWLEDGED', patch: { state: 'ACKNOWLEDGED', acknowledgedBy: actorSub, acknowledgedAt: now, dismissedUntil: null }, eventAction: 'ACKNOWLEDGED', note: text(input.note, 500) || undefined, detail: {} };
    }
    case 'ASSIGN': {
      const a = text(input.assigneeSub, 200);
      if (!a) return bad(400, 'ASSIGNEE_REQUIRED', 'assigneeSub is required', 'assigneeSub');
      if (state === 'RESOLVED' || state === 'VERIFIED') return bad(409, 'BAD_TRANSITION', `Cannot assign an exception in state ${state}`);
      if (r.ownerSub === a) return { ok: true, noop: true, toState: state, patch: {}, eventAction: 'ASSIGNED', detail: { assigneeSub: a } };
      // Taking an owner implies someone is working it: OPEN moves to ACKNOWLEDGED.
      const patch: Record<string, unknown> = { ownerSub: a };
      let to: ExceptionState = state;
      if (state === 'OPEN' || state === 'DISMISSED') { to = 'ACKNOWLEDGED'; Object.assign(patch, { state: 'ACKNOWLEDGED', acknowledgedBy: actorSub, acknowledgedAt: now, dismissedUntil: null }); }
      return { ok: true, noop: false, toState: to, patch, eventAction: 'ASSIGNED', note: text(input.note, 500) || undefined, detail: { assigneeSub: a, previousOwnerSub: r.ownerSub } };
    }
    case 'RESOLVE': {
      if (state === 'RESOLVED' || state === 'VERIFIED') return bad(409, 'BAD_TRANSITION', `Exception is already ${state}`);
      const method = text(input.verification?.method, 200); const ev = text(input.verification?.evidenceRef, 500);
      if (critical && (!method || !ev)) return bad(409, 'VERIFICATION_REQUIRED', 'A critical exception needs a verification method and evidence reference before it can be resolved');
      return { ok: true, noop: false, toState: 'RESOLVED', patch: { state: 'RESOLVED', resolvedBy: actorSub, resolvedAt: now, resolutionNote: text(input.note, 1000) || null, verificationMethod: method || null, verificationEvidenceRef: ev || null, dismissedUntil: null }, eventAction: 'RESOLVED', note: text(input.note, 1000) || undefined, detail: { critical, verificationRequired: critical } };
    }
    case 'VERIFY': {
      if (state !== 'RESOLVED') return bad(409, 'BAD_TRANSITION', `Only a RESOLVED exception can be verified (state ${state})`);
      if (r.resolvedBy === actorSub) return bad(403, 'VERIFIER_MUST_DIFFER_FROM_RESOLVER', 'The verifier must differ from the resolver');
      const ev = text(input.evidenceRef, 500);
      if (!ev) return bad(409, 'VERIFICATION_REQUIRED', 'Verification evidence is required', 'evidenceRef');
      return { ok: true, noop: false, toState: 'VERIFIED', patch: { state: 'VERIFIED', verifiedBy: actorSub, verifiedAt: now, verificationEvidenceRef: ev }, eventAction: 'VERIFIED', note: ev, detail: {} };
    }
    case 'DISMISS': {
      const j = text(input.justification, 2000);
      if (j.length < cfg.minJustificationChars) return bad(400, 'JUSTIFICATION_REQUIRED', `A justification of at least ${cfg.minJustificationChars} characters is required`, 'justification');
      if (critical) return bad(403, 'CRITICAL_CANNOT_BE_SUPPRESSED', 'A critical exception cannot be dismissed');
      if (state === 'RESOLVED' || state === 'VERIFIED') return bad(409, 'BAD_TRANSITION', `Cannot dismiss an exception in state ${state}`);
      const until = Date.parse(String(input.until ?? ''));
      if (!Number.isFinite(until) || until <= now.getTime() || until - now.getTime() > cfg.maxSuppressionMs) return bad(400, 'SUPPRESSION_WINDOW_INVALID', 'until must be in the future and within the maximum window', 'until');
      return { ok: true, noop: false, toState: 'DISMISSED', patch: { state: 'DISMISSED', dismissedBy: actorSub, dismissedAt: now, dismissedUntil: new Date(until), dismissalReason: j }, eventAction: 'DISMISSED', note: j, detail: { until: new Date(until).toISOString() } };
    }
  }
}
