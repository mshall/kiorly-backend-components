import { createHash } from 'node:crypto';
import { auditChain } from '@kiorly/engines';
import type { StoredPeriod } from './types';

/**
 * Org-level consolidation read model (design A-16; consumer side of the contract). Pure. Entity ledgers roll up PER CURRENCY, never mixed. Consolidation is refused until every
 * child is at least soft-closed, and the stored snapshot carries each source's fingerprint so a later reader can prove what was consolidated.
 */
export interface ConsolidationSource { ledgerId: string; period: Pick<StoredPeriod, 'id' | 'state' | 'label' | 'kind'>; fingerprint: string | null; totals: Array<{ currency: string; debitMinor: number; creditMinor: number }> }
export type ConsolidationResult =
  | { ok: true; snapshot: { orgId: string; label: string; kind: StoredPeriod['kind']; totalsByCurrency: Record<string, { debitMinor: number; creditMinor: number }>; sources: Array<{ ledgerId: string; periodId: string; state: string; fingerprint: string }>; fingerprint: string } }
  | { ok: false; code: 'NO_SOURCES' | 'CHILD_NOT_CLOSED' | 'SOURCE_NOT_FROZEN' | 'MIXED_PERIOD_KIND' | 'MIXED_PERIOD_LABEL'; ledgerIds: string[] };
const CLOSED = new Set(['SOFT_CLOSED', 'UNDER_REVIEW', 'HARD_CLOSED', 'RECLOSED']);

export function consolidate(orgId: string, sources: readonly ConsolidationSource[]): ConsolidationResult {
  if (sources.length === 0) return { ok: false, code: 'NO_SOURCES', ledgerIds: [] };
  const kinds = new Set(sources.map((s) => s.period.kind)); const labels = new Set(sources.map((s) => s.period.label));
  if (kinds.size > 1) return { ok: false, code: 'MIXED_PERIOD_KIND', ledgerIds: sources.map((s) => s.ledgerId) };
  if (labels.size > 1) return { ok: false, code: 'MIXED_PERIOD_LABEL', ledgerIds: sources.map((s) => s.ledgerId) };
  const open = sources.filter((s) => !CLOSED.has(s.period.state));
  if (open.length) return { ok: false, code: 'CHILD_NOT_CLOSED', ledgerIds: open.map((s) => s.ledgerId).sort() };
  const unfrozen = sources.filter((s) => !s.fingerprint);
  if (unfrozen.length) return { ok: false, code: 'SOURCE_NOT_FROZEN', ledgerIds: unfrozen.map((s) => s.ledgerId).sort() };
  const totalsByCurrency: Record<string, { debitMinor: number; creditMinor: number }> = {};
  for (const s of sources) for (const t of s.totals) { const c = (totalsByCurrency[t.currency] ??= { debitMinor: 0, creditMinor: 0 }); c.debitMinor += t.debitMinor; c.creditMinor += t.creditMinor; }
  const refs = sources.map((s) => ({ ledgerId: s.ledgerId, periodId: s.period.id, state: s.period.state, fingerprint: s.fingerprint as string })).sort((a, b) => (a.ledgerId < b.ledgerId ? -1 : a.ledgerId > b.ledgerId ? 1 : 0));
  const sortedTotals = Object.fromEntries(Object.entries(totalsByCurrency).sort(([a], [b]) => (a < b ? -1 : 1)));
  const fingerprint = createHash('sha256').update(auditChain.stableJson([orgId, [...kinds][0], [...labels][0], refs.map((r) => [r.ledgerId, r.periodId, r.fingerprint]), sortedTotals])).digest('hex');
  return { ok: true, snapshot: { orgId, label: [...labels][0]!, kind: [...kinds][0]!, totalsByCurrency: sortedTotals, sources: refs, fingerprint } };
}
