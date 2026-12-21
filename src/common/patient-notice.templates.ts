import { NOTICE_CATALOGUE, NOTICE_KINDS, type PatientNoticeKind } from './patient-notice.catalogue';

/**
 * The nine patient notices as engagement templates (same shape as GrowthTemplate). Registered additively in engagement/templates.ts, so the one sender path (EngagementService ->
 * notify layer -> Messaging Hub) applies unchanged: consent, quiet hours, language fallback, MACHINE_DRAFT gate for fr and es, PHI guard, message log. No parameters: the text is
 * generic and the opaque reference rides in the message row, not in the text.
 */
export const PATIENT_NOTICE_TEMPLATES = Object.fromEntries(NOTICE_KINDS.map((k) => {
  const d = NOTICE_CATALOGUE[k];
  return [k, { templateId: `TODO_NEEDS_HUMAN_${k.toLowerCase()}`, reminder: d.reminder, messageClass: 'TRANSACTIONAL' as const, copyReview: 'PENDING' as const, en: d.en, ar: d.ar }];
})) as Record<PatientNoticeKind, { templateId: string; reminder: boolean; messageClass: 'TRANSACTIONAL'; copyReview: 'PENDING'; en: string; ar: string }>;

export const PATIENT_NOTICE_COPY = Object.fromEntries(NOTICE_KINDS.map((k) => [k, { fr: NOTICE_CATALOGUE[k].fr, es: NOTICE_CATALOGUE[k].es }])) as Record<PatientNoticeKind, { fr: string; es: string }>;
export { NOTICE_KINDS, type PatientNoticeKind };
