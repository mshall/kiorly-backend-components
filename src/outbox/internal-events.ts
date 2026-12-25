import { Logger } from '@nestjs/common';
import { validateEvent } from '@kiorly/contracts';
import { Prisma } from '@kiorly/prisma-client';
import type { PrismaService, Tx } from '../prisma/prisma.service';

/**
 * G-P1-02: Kiorly-owned INTERNAL contract events (contracts 1.12.0 and 1.13.0) that had a registered schema and a real decision point but no emission
 * site. They are written to the Kiorly outbox (target INTERNAL) at the decision point, validated against the contract first (an invalid payload is
 * never written: it would carry something the contract forbids), deduped per aggregate and step. No product subscribes yet: the outbox row is the
 * durable, replayable record, and OutboxService marks it SENT through the record-only handler registered for each type (no dead letters).
 */
export const INTERNAL_CONTRACT_EVENTS = [
  'FraudCaseOpened', 'FraudCaseResolved', 'GrowthRecommendationProposed', 'GrowthRecommendationDecided', 'GrowthJourneyPublished', 'GrowthJourneyKilled',
  'MarketOnboardingStateChanged', 'AssistantConversationEscalated',
  // G-P1-02 (3 Dec 2026): the last three Kiorly-owned events without an emission site
  'PromotionReviewDecided', 'ProductAcquisitionFact', 'LifecycleDecisionRecorded',
  // contracts 1.72.0 (OB-05): provider onboarding lifecycle, emitted by the provider application store (OB-09) and the credential restriction path (OB-18)
  'ProviderApplicationStatusChanged', 'ProviderActivationChanged', 'ProviderCredentialStatusChanged',
] as const;
/** Kiorly-private domain events with no cross-product contract and no subscriber yet: the outbox row is the durable record. Refs only, no identity data. */
export const RECORD_ONLY_EVENTS = ['EmpiMergeApplied', 'EmpiMergeUndone', 'EmpiRecordLinked', 'EmpiRecordUnlinked', 'IdentityRelationshipChanged', 'IdentityCredentialChanged', 'IdentityCreated', 'IdentityVerified', 'IdentityCorrected', 'IdentityMerged', 'IdentityUnmerged', 'IdentityMappingChanged',
  // Surgical V2 revenue assurance: refs only (case id, versions); the audit log and RaTimeline are the history
  'SurgicalAttributionRecorded', 'SurgicalAttributionCorrected', 'SurgicalLeakageAlerted', 'SurgicalFeeStateChanged', 'SurgicalDisputeChanged', 'SurgicalInvestigationResolved',
  // Control Center JIT PAM (R-09): expiry / T-15m warning — mock notify path (outbox only, no live WhatsApp/email)
  'ControlCenterJitExpired', 'ControlCenterJitExpiringSoon',
  // SEC-05 privileged MFA / Break Glass: usage + post-use review — record-only (no live WhatsApp/email)
  'ControlCenterBreakGlassUsed', 'ControlCenterBreakGlassPostUseReview', 'ControlCenterJitElevationUsed',
  // W478 (0.16.2): marketplace Growth events written to the outbox with no subscriber and no handler anywhere. Before the claim scope they went DEAD after 8
  // attempts ("no handler registered"); with the scope (rows without a local handler are left alone) they would sit PENDING forever, so they are record-only.
  'IntegrationRunFailed', 'SeoVitalBudgetBreached', 'growth.slug.upserted.v1', 'growth.slug.removed.v1'] as const;
export type InternalContractEvent = (typeof INTERNAL_CONTRACT_EVENTS)[number];

const log = new Logger('internal-events');

export async function emitInternalEvent(client: Tx | PrismaService, e: { type: InternalContractEvent; aggregateType: string; aggregateId: string; data: Record<string, unknown>; dedupeKey: string }): Promise<boolean> {
  const data = Object.fromEntries(Object.entries(e.data).filter(([, v]) => v !== undefined && v !== null));
  const v = validateEvent(e.type, { eventId: `chk_${e.dedupeKey}`.slice(0, 120), type: e.type, aggregateType: e.aggregateType, aggregateId: e.aggregateId, occurredAt: new Date().toISOString(), data });
  if (!v.valid) { log.error(`${e.type} not emitted: payload fails its contract (${((v as { errors?: string[] }).errors ?? []).slice(0, 2).join('; ')})`); return false; }
  try {
    await client.outboxEvent.create({ data: { type: e.type, aggregateType: e.aggregateType, aggregateId: e.aggregateId, target: 'INTERNAL', payload: data as Prisma.InputJsonValue, dedupeKey: `int:${e.type}:${e.dedupeKey}`.slice(0, 190) } });
    return true;
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return false; // already recorded
    throw err;
  }
}

/** Best effort wrapper for call sites outside a transaction: an emission failure never fails the business action (the audit log row stays the record). */
export const emitInternalEventSafe = (client: Tx | PrismaService, e: Parameters<typeof emitInternalEvent>[1]) => emitInternalEvent(client, e).catch((err: Error) => { log.warn(`${e.type} not emitted: ${err.message}`); return false; });
