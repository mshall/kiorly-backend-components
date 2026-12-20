/**
 * CLOSE-020 — merge signed product adoption-signals into OPS-02 facts (never invent workflows).
 */
import type { AdoptionVertical, ProductAdoptionFacts } from './control-center-product-adoption';
import {
  pickAdoptionSignal,
  standaloneFactsFromSignal,
  type ValidatedAdoptionSnapshot,
} from './partner-read-contracts';
import type { BillingVertical } from './billing-read-contracts';
import type { PartnerReadKind } from './partner-read-contracts';

const VERTICAL_HINT: Record<AdoptionVertical, BillingVertical> = {
  CLINIC: 'CLINIC',
  NURSE: 'NURSING',
  PHARMACY: 'PHARMACY',
  LAB: 'LAB',
  RADIOLOGY: 'RADIOLOGY',
  DENTAL: 'DENTAL',
};

const KIND_OF: Record<AdoptionVertical, PartnerReadKind> = {
  CLINIC: 'clinic',
  NURSE: 'clinic',
  PHARMACY: 'pharmacy',
  LAB: 'lab',
  RADIOLOGY: 'radiology',
  DENTAL: 'dental',
};

export type PartnerAdoptionRead = { kind: PartnerReadKind; ok: boolean; data?: ValidatedAdoptionSnapshot };

/** Enrich one org's adoption facts when a signed product read answered for its vertical door. */
export function enrichProductAdoptionWithPartnerSignals(
  facts: ProductAdoptionFacts,
  reads: readonly PartnerAdoptionRead[],
): ProductAdoptionFacts {
  const v = facts.vertical;
  if (!v) return facts;
  const kind = KIND_OF[v];
  const hit = reads.find((r) => r.kind === kind && r.ok && r.data);
  if (!hit?.data) return facts;
  const signal = pickAdoptionSignal(hit.data.signals, { orgRef: facts.orgRef }, VERTICAL_HINT[v]);
  const standalone = standaloneFactsFromSignal(signal);
  return {
    ...facts,
    firstStandaloneWorkflowAt: standalone.firstStandaloneWorkflowAt,
    standaloneWorkflowsInWindow: standalone.standaloneWorkflowsInWindow,
    standaloneWorkflowKind: standalone.standaloneWorkflowKind,
    // D-65: keep the window the partner reported the count for, so a 90-day count is never
    // presented as a 30-day count by the canonical active-usage evaluation.
    standaloneWindowDays: signal?.windowDays ?? null,
  };
}

export function adoptionReadsToPartnerPayload(
  outcomes: Array<{ kind: PartnerReadKind; ok: boolean; data?: ValidatedAdoptionSnapshot }>,
): PartnerAdoptionRead[] {
  return outcomes.map((o) => ({ kind: o.kind, ok: o.ok, data: o.data }));
}
