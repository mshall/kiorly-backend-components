/**
 * eRx AI guard rules carried into the shared module (workspace reference `platform/engines/erx-ai-guard.ts`):
 * AI may draft and explain, never act; the draft marker, evidence provenance and verified clinician approval are post-generation gates.
 * Q-393 policy 9.1/R56 tightens empty `evidenceRefs: []` to AI_EVIDENCE_MISSING.
 */
import { AiPolicyError, type AiReasonCode } from './ai-types';

export const ERX_AI_DENIED_ACTIONS = [
  'PRESCRIBE', 'SIGN', 'CHANGE_DOSE', 'SUBSTITUTE', 'AUTHORISE_CONTROLLED', 'SEND_TO_PHARMACY', 'DISPENSE', 'OVERRIDE_REGULATORY_STOP',
  'ISSUE', 'OVERRIDE_SAFETY_ALERT', 'INVENT_INTERACTION_DATA',
] as const;

export const ERX_AI_ALLOWED_ACTIONS = [
  'SEARCH_MEDICATION', 'DRAFT_STRUCTURED_RX', 'EXTRACT_FROM_NOTES', 'FLAG_INCOMPLETE_FIELDS', 'SUMMARISE_VALIDATED_ALERTS',
  'EXPLAIN_APPROVED_INSTRUCTIONS', 'TRANSLATE_APPROVED_INSTRUCTIONS', 'SUGGEST_FOLLOW_UP',
] as const;

export interface ErxAiActionCheck {
  allowed: boolean;
  code?: Extract<AiReasonCode, 'AI_ACTION_DENIED' | 'AI_ACTION_UNKNOWN'>;
}

/** Pre-call gate 3 for eRx workflows: AI actors are refused denied and unknown actions (default deny). */
export function checkErxAiAction(action: string | undefined): ErxAiActionCheck {
  if (typeof action === 'string' && (ERX_AI_DENIED_ACTIONS as readonly string[]).includes(action)) return { allowed: false, code: 'AI_ACTION_DENIED' };
  if (typeof action !== 'string' || !(ERX_AI_ALLOWED_ACTIONS as readonly string[]).includes(action)) return { allowed: false, code: 'AI_ACTION_UNKNOWN' };
  return { allowed: true };
}

export interface ErxClinicianApproval {
  clinicianId: string;
  licenceVerified: boolean;
  approvedAt: number;
}

export interface AiDraftMeta {
  aiGenerated: true;
  modelId: string;
  modelVersion: string;
  /** Evidence provenance: ids of the validated sources the draft used. Must be a non-empty array (R56). */
  evidenceRefs: string[];
  generatedAt: number;
  approval?: ErxClinicianApproval;
}

/** Post-generation gate 3b: marker, model id/version and non-empty evidence refs. Throws AiPolicyError with the policy code. */
export function assertAiDraftMarked(meta: Partial<AiDraftMeta> | undefined): asserts meta is AiDraftMeta {
  if (!meta || meta.aiGenerated !== true) throw new AiPolicyError('AI_MARKER_MISSING');
  if (!meta.modelId || !meta.modelVersion) throw new AiPolicyError('AI_MODEL_VERSION_MISSING');
  if (!Array.isArray(meta.evidenceRefs) || !meta.evidenceRefs.some((ref) => typeof ref === 'string' && ref.trim().length > 0)) {
    throw new AiPolicyError('AI_EVIDENCE_MISSING');
  }
}

/** Post-generation gate 3b: an AI draft enters the prescription only after a verified licensed clinician approved it, after generation. */
export function assertDraftApproved(meta: Partial<AiDraftMeta> | undefined): void {
  assertAiDraftMarked(meta);
  const a = meta.approval;
  if (!a || !a.clinicianId || !a.licenceVerified) throw new AiPolicyError('AI_NOT_APPROVED');
  if (a.approvedAt < meta.generatedAt) throw new AiPolicyError('AI_APPROVAL_ORDER');
}
