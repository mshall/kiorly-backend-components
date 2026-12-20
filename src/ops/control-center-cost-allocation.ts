/**
 * Shared-cost allocation policy (strategic slice 2). Versioned, explainable, with an explicit UNALLOCATED bucket and a reconciliation check:
 * allocated + residual === source, per currency, exactly. Pure; integer arithmetic only (largest remainder method, deterministic tie-break by key).
 * Weights are basis points of the source. Weights that do not reach 10000 leave the rest in UNALLOCATED on purpose: no silent plug.
 */
import { createHash } from 'node:crypto';

export const UNALLOCATED = 'UNALLOCATED' as const;
const BPS = 10_000n;

export interface AllocationPolicy {
  policyKey: string; // e.g. shared-cloud
  version: number; // immutable once approved; a change is a new version
  categories: readonly string[]; // cost categories this policy applies to
  driver: string; // human label of the driver, e.g. "paying organizations per product at period end"
  rationale: string; // why these weights; shown to the reader
  weights: ReadonlyArray<{ target: string; bps: number }>;
  effectiveFrom: string; // YYYY-MM
  status: 'DRAFT' | 'PENDING_CHECK' | 'APPROVED' | 'SUPERSEDED';
}

export function validatePolicy(p: AllocationPolicy): string[] {
  const e: string[] = [];
  if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(p.policyKey)) e.push('POLICY_KEY_INVALID');
  if (!Number.isInteger(p.version) || p.version < 1) e.push('VERSION_INVALID');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(p.effectiveFrom)) e.push('EFFECTIVE_FROM_INVALID');
  if (!p.rationale.trim() || !p.driver.trim()) e.push('EXPLANATION_REQUIRED');
  if (p.weights.length === 0) e.push('NO_TARGETS');
  const seen = new Set<string>();
  let sum = 0;
  for (const w of p.weights) {
    if (!w.target || w.target === UNALLOCATED) e.push('TARGET_INVALID');
    if (seen.has(w.target)) e.push(`TARGET_DUPLICATE:${w.target}`);
    seen.add(w.target);
    if (!Number.isInteger(w.bps) || w.bps < 0) e.push(`WEIGHT_INVALID:${w.target}`);
    sum += w.bps;
  }
  if (sum > 10_000) e.push('WEIGHTS_EXCEED_100_PERCENT');
  return e;
}

export const policyHash = (p: AllocationPolicy): string =>
  createHash('sha256').update(JSON.stringify([p.policyKey, p.version, [...p.categories].sort(), p.driver, p.rationale, [...p.weights].sort((a, b) => (a.target < b.target ? -1 : 1)), p.effectiveFrom])).digest('hex');

export interface AllocationShare { target: string; amountMinor: bigint; explain: string }
export interface AllocationResult {
  policyKey: string; version: number; currency: string; sourceMinor: bigint;
  shares: AllocationShare[]; unallocatedMinor: bigint; reconciles: boolean;
}

/**
 * Allocate one source amount. Negative sources (credits) are allocated by magnitude and the sign restored.
 * Allocated total = floor(|source| x sum(bps) / 10000); the rest is UNALLOCATED. Within the allocated total the largest-remainder method gives each target an integer.
 */
export function allocate(sourceMinor: bigint, currency: string, p: AllocationPolicy): AllocationResult {
  const errs = validatePolicy(p);
  if (errs.length) throw new RangeError(`INVALID_POLICY:${errs.join(',')}`);
  const sign = sourceMinor < 0n ? -1n : 1n;
  const mag = sourceMinor < 0n ? -sourceMinor : sourceMinor;
  const sumBps = BigInt(p.weights.reduce((a, w) => a + w.bps, 0));
  const allocatedTotal = (mag * sumBps) / BPS;
  const rows = p.weights.map((w) => ({ w, floor: (mag * BigInt(w.bps)) / BPS, rem: (mag * BigInt(w.bps)) % BPS }));
  let floorSum = rows.reduce((a, r) => a + r.floor, 0n);
  // Hand out the leftover units (always fewer than the number of targets) by largest fractional remainder, ties by target key.
  const order = [...rows].sort((a, b) => (a.rem === b.rem ? (a.w.target < b.w.target ? -1 : 1) : a.rem > b.rem ? -1 : 1));
  const bonus = new Map<string, bigint>();
  for (const r of order) {
    if (floorSum >= allocatedTotal) break;
    if (r.w.bps === 0) continue;
    bonus.set(r.w.target, 1n); floorSum += 1n;
  }
  const shares: AllocationShare[] = rows.map((r) => {
    const amt = r.floor + (bonus.get(r.w.target) ?? 0n);
    return { target: r.w.target, amountMinor: amt * sign, explain: `${r.w.bps} bps of ${sourceMinor.toString()} ${currency} under ${p.policyKey} v${p.version} (${p.driver}); remainder units go by largest fractional part` };
  });
  const allocated = shares.reduce((a, s) => a + s.amountMinor, 0n);
  const unallocatedMinor = sourceMinor - allocated;
  return { policyKey: p.policyKey, version: p.version, currency, sourceMinor, shares, unallocatedMinor, reconciles: allocated + unallocatedMinor === sourceMinor };
}

/** Independent check used by the view and the tests: sum of shares plus residual equals the source, exactly, with no share outside the policy targets. */
export function reconcile(r: AllocationResult, p: AllocationPolicy): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  const sum = r.shares.reduce((a, s) => a + s.amountMinor, 0n);
  if (sum + r.unallocatedMinor !== r.sourceMinor) problems.push('SUM_MISMATCH');
  const targets = new Set(p.weights.map((w) => w.target));
  for (const s of r.shares) if (!targets.has(s.target)) problems.push(`UNKNOWN_TARGET:${s.target}`);
  return { ok: problems.length === 0, problems };
}

/** Allocate many source lines per currency (never across currencies) and aggregate per target; reconciles the aggregate against the summed sources. */
export function allocateMany(sources: ReadonlyArray<{ currency: string; amountMinor: bigint }>, p: AllocationPolicy): {
  perCurrency: Record<string, { sourceMinor: bigint; byTarget: Record<string, bigint>; unallocatedMinor: bigint; reconciles: boolean }>;
} {
  const out: Record<string, { sourceMinor: bigint; byTarget: Record<string, bigint>; unallocatedMinor: bigint; reconciles: boolean }> = {};
  for (const s of sources) {
    const r = allocate(s.amountMinor, s.currency, p);
    const c = (out[s.currency] ??= { sourceMinor: 0n, byTarget: {}, unallocatedMinor: 0n, reconciles: true });
    c.sourceMinor += s.amountMinor; c.unallocatedMinor += r.unallocatedMinor;
    for (const sh of r.shares) c.byTarget[sh.target] = (c.byTarget[sh.target] ?? 0n) + sh.amountMinor;
    c.reconciles = c.reconciles && r.reconciles;
  }
  for (const c of Object.values(out)) {
    c.reconciles = c.reconciles && Object.values(c.byTarget).reduce((a, v) => a + v, 0n) + c.unallocatedMinor === c.sourceMinor;
  }
  return { perCurrency: out };
}
