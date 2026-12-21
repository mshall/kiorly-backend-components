import type { WebhookRouteCtx, WebhookRouteEnvelope } from './webhook-routes';

/**
 * Fan-out sinks for the shared patient webhook routes (service separation, rule R3): the shared `patient` module walks the sinks the zones registered on the
 * WebhookRouteRegistry instead of importing imaging, records or diagnostics.
 */
export const SINK_PATIENT_MERGE = 'patient.identity-merged';
/** A zone that owns the merge of its own identity source (the Lab merge is recorded for survivor resolution). The first sink that `handles` the event decides; none: the Clinic link follow-up. */
export interface PatientMergeSink { handles(ctx: WebhookRouteCtx): boolean; onMerged(env: WebhookRouteEnvelope, ctx: WebhookRouteCtx): Promise<string> }

export const SINK_CONSENT_REVOKED = 'patient.consent-revoked';
/** A zone that purges what it relays when the Clinic revokes a consent purpose. The first sink that `handles` the purpose decides; none: IGNORED. */
export interface ConsentRevocationSink {
  handles(purpose: string): boolean;
  onClinicConsentRevoked(a: { patientId: string; purpose: string; clinics: string[]; consentId: string }): Promise<string>;
}
