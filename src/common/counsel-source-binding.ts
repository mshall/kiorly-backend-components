/**
 * AH-C2 P12-22 PR-2 / P12-23 (finding F-4): the boot assertion that a Pay owner in REAL mode has a counsel record source bound.
 *
 * Lives in `common/` because Pay and the commissions module do not import each other (COM-3); the port itself (`CounselRecordSource`, `ReplicaCounselRecordSource`) stays in `commissions/`.
 * Pure and value-blind: it decides on shapes and mode only. It never reads, sets or defaults a counsel value (class F).
 *
 * Why the kind is checked: `PAYOUT_ROUTE_GATE_PORT` and `COUNSEL_RECORD_SOURCE` are `@Optional`, and "absent" used to mean "nothing is blocked". A bare shape check (an object with a `read`
 * function and a string `sourceKind`) would let any stub satisfy the assertion, so in real mode the `sourceKind` must be one the owner composition is expected to bind.
 */
export const COUNSEL_RECORD_SOURCE = 'COUNSEL_RECORD_SOURCE';

/** The only source kind accepted in real mode today: the owner's own replica snapshot. A new kind is added here deliberately, with its own review. */
export const EXPECTED_COUNSEL_SOURCE_KINDS: readonly string[] = ['REPLICA'];

/** Structural "is a source": an object with a `read` function and a non-empty string `sourceKind`. Says nothing about WHICH kind. */
export function isCounselSourceShape(source: unknown): source is { sourceKind: string; read: (...a: never[]) => unknown } {
  return !!source && typeof (source as { read?: unknown }).read === 'function' && typeof (source as { sourceKind?: unknown }).sourceKind === 'string' && (source as { sourceKind: string }).sourceKind.length > 0;
}

export interface CounselBootInput {
  /** `cfg().pspMode === 'real'`. */
  real: boolean;
  /** The bound `PAYOUT_ROUTE_GATE_PORT`, if any. */
  routeGate: unknown;
  /** The bound `COUNSEL_RECORD_SOURCE`, if any. */
  source: unknown;
  /** Defaults to `EXPECTED_COUNSEL_SOURCE_KINDS`. */
  expectedKinds?: readonly string[];
}

export type CounselBootDecision = { ok: true; warning: string | null } | { ok: false; problem: string };

const gateShaped = (g: unknown): boolean => !!g && typeof (g as { blockedReason?: unknown }).blockedReason === 'function';

/**
 * Real mode: BOTH the payout gate and a counsel source of an expected kind must be bound, otherwise not ok (the caller refuses to boot).
 * Mock / test mode: always ok (behaviour unchanged); a warning text is returned when something is missing so the caller can log it once.
 */
export function counselBootDecision(i: CounselBootInput): CounselBootDecision {
  const expected = i.expectedKinds ?? EXPECTED_COUNSEL_SOURCE_KINDS;
  const missing: string[] = [];
  if (!gateShaped(i.routeGate)) missing.push('PAYOUT_ROUTE_GATE_PORT is not bound');
  if (!isCounselSourceShape(i.source)) missing.push('COUNSEL_RECORD_SOURCE is not bound');
  else if (!expected.includes(i.source.sourceKind)) missing.push(`COUNSEL_RECORD_SOURCE has sourceKind "${i.source.sourceKind}", expected one of ${expected.join(', ')}`);
  if (!missing.length) return { ok: true, warning: null };
  const text = missing.join('; ');
  if (!i.real) return { ok: true, warning: `counsel gate: ${text} (mock mode: nothing is blocked; real mode would refuse to boot)` };
  return { ok: false, problem: `counsel gate: ${text}. Refusing to boot in real payment mode: with no counsel source a payout run would pay out with no counsel check (F-4).` };
}

/** Throws in real mode when the counsel gate is not properly bound; returns the warning (or null) otherwise. */
export function assertCounselBoot(i: CounselBootInput): string | null {
  const d = counselBootDecision(i);
  if (!d.ok) throw new Error(d.problem);
  return d.warning;
}

/**
 * P12-23 residual C-a (W862/W863): the RUN-time guard. `onModuleInit` is not the only way a `PayService` comes to exist (a test module, a manual `new`, a framework that skips lifecycle hooks), so
 * `runPayouts` must not rely on the boot assertion alone. In REAL mode a payout run with no bound payout route gate would treat "no gate" as "nothing blocked" and pay out unchecked (F-4).
 * Mock / test mode: never refuses (behaviour unchanged). Value-blind: decides on mode and shape only; reads no counsel value.
 */
export const PAYOUT_GATE_UNBOUND = 'PAYOUT_GATE_UNBOUND';
export function payoutGateRefusal(i: { real: boolean; routeGate: unknown }): string | null {
  if (!i.real || gateShaped(i.routeGate)) return null;
  return 'PAYOUT_ROUTE_GATE_PORT is not bound: refusing to run payouts in real payment mode (an absent gate would mean nothing is blocked)';
}
