import type { ProductAdapter } from '../sdk/adapter';
import { OPERATION_IDS, OPERATIONS, type OperationId } from '../sdk/operations';
import { createHarness, type Harness } from '../sdk/sandbox/harness';
import type { SandboxPassportPort } from '../sdk/sandbox/passport-port';
import { CONTRACT_VERSION, SDK_VERSION } from '../sdk/version';
import { ALL_CHECKS, type Check, type CheckResult } from './checks';

export type AdapterFactory = (pp: SandboxPassportPort) => { adapter: ProductAdapter; local: unknown };
export interface ProductReport {
  product: string; adapterVersion: string; result: 'PASS' | 'FAIL'; checks: CheckResult[];
  exclusions: { capability: string; reason: string; evidence: string; reviewedBy: string; reviewedAt: string }[];
  counts: { pass: number; fail: number; notApplicable: number; declaredOnly: number };
}
export interface CompatReport { sdkVersion: string; contractVersion: string; generatedAt: string; label: 'FIXTURE_TESTED'; note: string; products: ProductReport[]; overall: 'PASS' | 'FAIL' }

/** A fresh sandbox per check, so one check can never hide another's failure. A check whose required operations are all validly excluded is NOT_APPLICABLE (not a pass). */
export async function certify(factory: AdapterFactory, opts: { checks?: Check[]; mutate?: (a: ProductAdapter) => void } = {}): Promise<ProductReport> {
  const probe = createHarness((pp) => { const r = factory(pp); opts.mutate?.(r.adapter); return r; }, { seed: true });
  const results: CheckResult[] = [];
  for (const c of opts.checks ?? ALL_CHECKS) {
    const base = { id: c.id, title: c.title, kind: c.kind, evidence: c.evidence } as const;
    if (c.needs?.length && c.needs.some((o: OperationId) => !probe.adapter.capabilities[o]?.supported && OPERATIONS[o].conditional)) { results.push({ ...base, status: 'NOT_APPLICABLE', detail: `excluded: ${c.needs.join(', ')}` }); continue; }
    const h: Harness = createHarness((pp) => { const r = factory(pp); opts.mutate?.(r.adapter); return r; });
    try { await c.run(h); results.push({ ...base, status: 'PASS' }); }
    catch (e) { results.push({ ...base, status: 'FAIL', detail: e instanceof Error ? e.message : String(e) }); }
  }
  const a = probe.adapter;
  const exclusions = OPERATION_IDS.filter((o) => a.capabilities[o] && !a.capabilities[o].supported).map((o) => { const c = a.capabilities[o] as Extract<typeof a.capabilities[OperationId], { supported: false }>; return { capability: o, reason: c.reason, evidence: c.evidence, reviewedBy: c.reviewedBy, reviewedAt: c.reviewedAt }; });
  const counts = { pass: results.filter((r) => r.status === 'PASS').length, fail: results.filter((r) => r.status === 'FAIL').length, notApplicable: results.filter((r) => r.status === 'NOT_APPLICABLE').length, declaredOnly: results.filter((r) => r.evidence === 'declared' && r.status === 'PASS').length };
  return { product: String(a.product), adapterVersion: a.adapterVersion, result: counts.fail === 0 ? 'PASS' : 'FAIL', checks: results, exclusions, counts };
}

export async function compatReport(factories: Record<string, AdapterFactory>, now: () => Date = () => new Date()): Promise<CompatReport> {
  const products: ProductReport[] = [];
  for (const f of Object.values(factories)) products.push(await certify(f));
  return { sdkVersion: SDK_VERSION, contractVersion: CONTRACT_VERSION, generatedAt: now().toISOString(), label: 'FIXTURE_TESTED', note: 'Sandbox fixtures with in-memory product ports. Not a hosted result. Capability exclusions are REVIEW_PENDING until each product owner signs them. serviceCatalog, marketplaceReadiness and guides are declared evidence only.', products, overall: products.every((p) => p.result === 'PASS') ? 'PASS' : 'FAIL' };
}

export function toMarkdown(r: CompatReport): string {
  const L: string[] = [`# Passport SDK compatibility report`, '', `SDK ${r.sdkVersion} | contract ${r.contractVersion} | ${r.generatedAt} | overall **${r.overall}** | label ${r.label}`, '', `> ${r.note}`, '', '| Product | Result | Pass | Fail | N/A | Declared-only | Exclusions |', '|---|---|---|---|---|---|---|'];
  for (const p of r.products) L.push(`| ${p.product} | ${p.result} | ${p.counts.pass} | ${p.counts.fail} | ${p.counts.notApplicable} | ${p.counts.declaredOnly} | ${p.exclusions.map((e) => e.capability).join(', ') || 'none'} |`);
  for (const p of r.products) {
    L.push('', `## ${p.product} ${p.adapterVersion}`);
    for (const c of p.checks) L.push(`- ${c.status === 'PASS' ? 'PASS' : c.status === 'FAIL' ? 'FAIL' : 'N/A '} ${c.id} (${c.evidence}) ${c.title}${c.detail ? ` — ${c.detail}` : ''}`);
    for (const e of p.exclusions) L.push(`- EXCLUDED ${e.capability}: ${e.reason}; evidence ${e.evidence}; review ${e.reviewedBy} ${e.reviewedAt}`);
  }
  return L.join('\n') + '\n';
}
/** Fixture helpers for the negative proof: remove a required capability and the certification must fail. */
export const removeOperation = (op: OperationId) => (a: ProductAdapter) => { delete a.handlers[op]; };
export const removeIntegration = (cap: keyof ProductAdapter['integration']) => (a: ProductAdapter) => { delete (a.integration as Record<string, unknown>)[cap]; };
export const excludeRequired = (op: OperationId) => (a: ProductAdapter) => { a.capabilities[op] = { supported: false, reason: 'test', evidence: 'test', reviewedBy: 'test', reviewedAt: '2026-12-18' }; delete a.handlers[op]; };
