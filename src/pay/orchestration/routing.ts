import { createHash } from 'node:crypto';
import { eligibility, type EligibilityVerdict } from './control-plane';
import type { PayControlPlaneDoc, PaymentContext, ProviderAccount, RoutingRule, RoutingStrategy } from './types';

/**
 * Kiorly Pay routing engine (mandate section 14). Pure and deterministic: hard constraints first (eligibility, kill switches, merchant accounts, restrictions), then ONE strategy orders
 * what is left. The decision lists every candidate with its reasons, the rule and strategy used, the document version and a shadow ordering, so it can be stored, explained and replayed.
 * No AI or ML: success rates are counted outcomes, costs are configured fees (an account with an unknown fee is never claimed cheaper).
 */

export interface RouteStats { [providerAccountId: string]: { attempts: number; successes: number } | undefined }
export interface RouteInput {
  doc: PayControlPlaneDoc; configVersion: number; ctx: PaymentContext;
  suspended?: Set<string>;
  /** Accounts linked to the paying merchant (null = the platform's own accounts serve this payment). */
  merchantAccountIds?: Set<string> | null;
  /** Merchant preference order (merchant-owned accounts first, etc.). */
  merchantPreference?: string[];
  stats?: RouteStats;
  /** Accounts that already failed for THIS payment with a failover-safe class (never one whose outcome is unknown). */
  exclude?: Set<string>;
  /** Accounts the runtime cannot serve (adapter missing or at another version than the document names), with the reason. */
  blocked?: Map<string, string>;
  /** Manual override by ops: this account if it is eligible, else the normal route. */
  forceAccountId?: string;
}
export interface RouteCandidate extends EligibilityVerdict { score?: number; rank?: number }
export interface RouteDecision {
  configVersion: number; policyLabel: string; ruleId: string | null; strategy: RoutingStrategy; canary: boolean; override: boolean;
  chosen: string | null; ordered: string[]; candidates: RouteCandidate[]; shadow?: { strategy: RoutingStrategy; ordered: string[] };
  /** Why nothing was chosen, when nothing was. */
  rejection?: 'NO_ELIGIBLE_ACCOUNT';
}

const bucket = (key: string, salt: string) => parseInt(createHash('sha256').update(`${salt}:${key}`).digest('hex').slice(0, 8), 16) / 0xffffffff;

export function matchRule(rules: RoutingRule[], ctx: PaymentContext, merchantId?: string): RoutingRule | null {
  // the most specific matching rule wins; ties go to the earlier rule
  let best: RoutingRule | null = null; let bestN = -1;
  for (const r of rules) {
    const m = r.match ?? {};
    const ok = (m.country === undefined || m.country === ctx.country) && (m.currency === undefined || m.currency === ctx.currency) && (m.method === undefined || m.method === ctx.method) && (m.product === undefined || m.product === ctx.product) && (m.merchantId === undefined || m.merchantId === merchantId);
    const n = Object.values(m).filter((x) => x !== undefined).length;
    if (ok && n > bestN) { best = r; bestN = n; }
  }
  return best;
}

function order(strategy: RoutingStrategy, eligible: ProviderAccount[], i: RouteInput, rule: RoutingRule | null): { ordered: string[]; scores: Map<string, number> } {
  const scores = new Map<string, number>();
  const byPriority = (a: ProviderAccount, b: ProviderAccount) => { const o = rule?.order ?? []; const ia = o.indexOf(a.id), ib = o.indexOf(b.id); if (ia !== ib) return (ia < 0 ? 1e6 : ia) - (ib < 0 ? 1e6 : ib); return (a.priority ?? 100) - (b.priority ?? 100) || a.id.localeCompare(b.id); };
  const degradedLast = (a: ProviderAccount, b: ProviderAccount) => (a.lifecycle === 'DEGRADED' ? 1 : 0) - (b.lifecycle === 'DEGRADED' ? 1 : 0);
  let list = [...eligible];
  switch (strategy) {
    case 'PRIORITY': list.sort((a, b) => degradedLast(a, b) || byPriority(a, b)); break;
    case 'MERCHANT_PREFERENCE': { const pref = i.merchantPreference ?? []; list.sort((a, b) => degradedLast(a, b) || ((pref.indexOf(a.id) < 0 ? 1e6 : pref.indexOf(a.id)) - (pref.indexOf(b.id) < 0 ? 1e6 : pref.indexOf(b.id))) || byPriority(a, b)); break; }
    case 'SUCCESS_RATE': {
      const min = i.doc.routing.minSuccessSamples ?? 20;
      for (const a of list) { const s = i.stats?.[a.id]; scores.set(a.id, s && s.attempts >= min ? s.successes / s.attempts : -1); }
      list.sort((a, b) => degradedLast(a, b) || (scores.get(b.id)! - scores.get(a.id)!) || byPriority(a, b)); break; // too few samples = no claim, priority decides
    }
    case 'COST': {
      for (const a of list) { const c = a.cost; scores.set(a.id, c && c.fixedMinor !== null && c.percentBps !== null ? c.fixedMinor + Math.ceil((i.ctx.amountMinor * c.percentBps) / 10_000) : Number.POSITIVE_INFINITY); }
      list.sort((a, b) => degradedLast(a, b) || (scores.get(a.id)! - scores.get(b.id)!) || byPriority(a, b)); break; // unknown fee = never ranked as cheaper
    }
    case 'WEIGHTED': {
      const w = rule?.weights ?? Object.fromEntries(list.map((a) => [a.id, a.weight ?? 0]));
      const pool = list.filter((a) => (w[a.id] ?? 0) > 0);
      const total = pool.reduce((s, a) => s + (w[a.id] ?? 0), 0);
      const first: ProviderAccount[] = [];
      if (total > 0) { let x = bucket(i.ctx.bucketKey, `w:${rule?.id ?? 'default'}`) * total; for (const a of pool.sort((p, q) => p.id.localeCompare(q.id))) { x -= w[a.id] ?? 0; if (x < 0) { first.push(a); break; } } }
      for (const a of list) scores.set(a.id, w[a.id] ?? 0);
      list = [...first, ...list.filter((a) => !first.includes(a)).sort((a, b) => degradedLast(a, b) || byPriority(a, b))]; break;
    }
  }
  return { ordered: list.map((a) => a.id), scores };
}

export function route(i: RouteInput): RouteDecision {
  const merchantId = i.ctx.merchantId;
  const candidates: RouteCandidate[] = i.doc.providerAccounts.map((a) => {
    const v = eligibility(i.doc, a, i.ctx, { suspended: i.suspended, merchantAccountIds: i.merchantAccountIds });
    if (i.exclude?.has(a.id)) { v.eligible = false; v.reasons.push('FAILED_FOR_THIS_PAYMENT'); }
    const why = i.blocked?.get(a.id); if (why) { v.eligible = false; v.reasons.push(why); }
    return v;
  });
  const eligible = i.doc.providerAccounts.filter((a) => candidates.find((c) => c.providerAccountId === a.id)!.eligible);
  const rule = matchRule(i.doc.routing.rules, i.ctx, merchantId);
  const strategy: RoutingStrategy = rule?.strategy ?? i.doc.routing.defaultStrategy;
  let { ordered, scores } = order(strategy, eligible, i, rule);
  let canary = false; let override = false;
  if (i.forceAccountId && ordered.includes(i.forceAccountId)) { ordered = [i.forceAccountId, ...ordered.filter((x) => x !== i.forceAccountId)]; override = true; }
  else if (rule?.canary && ordered.includes(rule.canary.providerAccountId) && bucket(i.ctx.bucketKey, `c:${rule.id}`) * 100 < rule.canary.percent) { ordered = [rule.canary.providerAccountId, ...ordered.filter((x) => x !== rule.canary!.providerAccountId)]; canary = true; }
  ordered.forEach((id, n) => { const c = candidates.find((x) => x.providerAccountId === id)!; c.rank = n + 1; const s = scores.get(id); if (s !== undefined && Number.isFinite(s)) c.score = s; });
  const shadow = i.doc.routing.shadowStrategy && i.doc.routing.shadowStrategy !== strategy ? { strategy: i.doc.routing.shadowStrategy, ordered: order(i.doc.routing.shadowStrategy, eligible, i, rule).ordered } : undefined;
  return { configVersion: i.configVersion, policyLabel: i.doc.routing.label, ruleId: rule?.id ?? null, strategy, canary, override, chosen: ordered[0] ?? null, ordered, candidates, ...(shadow ? { shadow } : {}), ...(ordered.length ? {} : { rejection: 'NO_ELIGIBLE_ACCOUNT' as const }) };
}

/** Simulation (dry run): the decisions a document WOULD make for a set of contexts, compared with the current document. Nothing is sent and nothing is stored. */
export function simulate(current: RouteInput['doc'], proposed: RouteInput['doc'], contexts: PaymentContext[], base: Omit<RouteInput, 'doc' | 'ctx' | 'configVersion'> = {}) {
  return contexts.map((ctx) => {
    const a = route({ ...base, doc: current, ctx, configVersion: 0 }); const b = route({ ...base, doc: proposed, ctx, configVersion: 0 });
    return { ctx: { country: ctx.country, currency: ctx.currency, method: ctx.method, product: ctx.product, amountMinor: ctx.amountMinor, merchantId: ctx.merchantId }, current: a.chosen, proposed: b.chosen, changed: a.chosen !== b.chosen, proposedRejection: b.rejection ?? null };
  });
}
