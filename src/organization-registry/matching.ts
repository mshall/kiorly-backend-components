import type { EntityType } from './identity.types';
import { identifierKey, nameKey } from './normalize';

/** Candidate generation only: pure, so the evaluation on synthetic data runs the exact code the scan runs. A candidate is never a link. */
export interface MatchRecord { id: string; market: string; [field: string]: unknown }
export interface MatchRegistration { entityId: string; market: string; authority: string; valueNorm: string }
export interface CandidatePair { aId: string; bId: string; strength: 'STRONG' | 'WEAK'; reasons: string[] }

/** The legal identifier carried on the record itself. Two different numbers from one authority are two different entities until one is corrected. */
export const legalId = (t: EntityType, r: Record<string, unknown>): [string, string] | null =>
  t === 'ORGANIZATION' ? [String(r.registrationAuthority), identifierKey(String(r.registrationNumber))]
    : t === 'PRACTITIONER' || t === 'FACILITY' ? [String(r.licenceAuthority), identifierKey(String(r.licenceNumber))] : null;

/** The names that make a WEAK candidate. Trading names, owners, phones, addresses and e-mail domains are deliberately not used. */
export const namesOf = (t: EntityType, r: Record<string, unknown>) => (t === 'ORGANIZATION' ? [r.legalName, r.legalNameAr] : [r.nameEn, r.nameAr]).map((n) => nameKey(String(n ?? ''))).filter(Boolean);
export const scopeOf = (t: EntityType, r: Record<string, unknown>) => `${r.market}|${t === 'PRACTITIONER' ? r.specialty : t === 'BRANCH' ? r.organizationId : t === 'WORKFORCE' ? r.category : ''}`;

export function candidatePairs(t: EntityType, rows: MatchRecord[], registrations: MatchRegistration[]): CandidatePair[] {
  const buckets = new Map<string, { reason: string; strength: 'STRONG' | 'WEAK'; ids: Set<string> }>();
  const put = (key: string, reason: string, strength: 'STRONG' | 'WEAK', id: string) => {
    const b = buckets.get(key) ?? { reason, strength, ids: new Set<string>() };
    b.ids.add(id); buckets.set(key, b);
  };
  for (const r of rows) {
    const own = legalId(t, r);
    if (own) put(`id|${r.market}|${own.join('|')}`, 'SAME_IDENTIFIER', 'STRONG', r.id);
    for (const n of namesOf(t, r)) put(`name|${scopeOf(t, r)}|${n}`, 'SAME_NAME', 'WEAK', r.id);
  }
  const live = new Set(rows.map((r) => r.id));
  for (const g of registrations) if (live.has(g.entityId)) put(`id|${g.market}|${g.authority}|${g.valueNorm}`, 'SAME_IDENTIFIER', 'STRONG', g.entityId);
  const found = new Map<string, { aId: string; bId: string; strength: 'STRONG' | 'WEAK'; reasons: Set<string> }>();
  for (const b of buckets.values()) {
    const ids = [...b.ids].sort();
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
      const key = `${ids[i]}|${ids[j]}`;
      const c = found.get(key) ?? { aId: ids[i]!, bId: ids[j]!, strength: b.strength, reasons: new Set<string>() };
      c.reasons.add(b.reason);
      if (b.strength === 'STRONG') c.strength = 'STRONG';
      found.set(key, c);
    }
  }
  return [...found.values()].map((c) => ({ ...c, reasons: [...c.reasons].sort() }));
}
