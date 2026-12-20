import { validateEvent } from '@kiorly/contracts';

/**
 * Patient identity events from the Clinic (contracts 1.21.0). The contract carries opaque ids, closed codes, counts and timestamps only (never a name, phone, national id, date of birth,
 * address, e-mail or free text). Kiorly acts on three of them (merge, consent revoked and granted: ADR-102, identity-link-events.service) and acknowledges the rest; a valid event's (already minimal) envelope is kept in the receipt; an event that does not
 * match its contract is acknowledged too (never a 4xx/5xx: that would be retried forever) but its data is NOT stored, so an unexpected field can never put PII into the receipt store.
 */
export const PATIENT_IDENTITY_EVENT_TYPES: ReadonlySet<string> = new Set([
  'PatientRegistrationStarted', 'PatientRegistrationCompleted', 'PatientRegistrationFailed',
  'PatientIdentityCreated', 'PatientIdentityVerified', 'PatientIdentityMatched', 'PatientIdentityConflictDetected', 'PatientIdentityMerged',
  'PatientProfileUpdated', 'PatientRecordLinked', 'PatientConsentGranted', 'PatientConsentRevoked', 'PatientRelationshipCreated', 'PatientMigrationCompleted',
]);

/**
 * G-P1-07: what Kiorly does with each Clinic identity event, decided per event (workspace ADR-102). ACTS = routed to behaviour in webhooks.service; ACK_ONLY = acknowledged
 * and contract-validated, nothing on Kiorly changes, for the reason given. A Kiorly account reaches a Clinic patient only through KiorlyPatientLink, and the Passport keeps
 * its own consented profile, so only events that change WHO a link points at or WHETHER data may flow need behaviour.
 */
export const KIORLY_IDENTITY_DISPOSITION: Readonly<Record<string, { kiorex: 'ACTS' | 'ACK_ONLY'; why: string }>> = {
  PatientIdentityMerged: { kiorex: 'ACTS', why: 'links of the merged patient follow the survivor; never across two Kiorly accounts (MERGE_REVIEW)' },
  PatientConsentRevoked: { kiorex: 'ACTS', why: 'MARKETPLACE_SHARING stops every relay of the link and the viewer tokens; RECORD_SHARE_<scope> purges the scope; radiology referrals are cancelled (G-P0-02)' },
  PatientConsentGranted: { kiorex: 'ACTS', why: 'MARKETPLACE_SHARING re-opens a CONSENT_REVOKED link only (never a review state); nothing purged comes back' },
  PatientRegistrationStarted: { kiorex: 'ACK_ONLY', why: 'a front-desk step inside the Clinic; no Kiorly account or link exists or changes' },
  PatientRegistrationCompleted: { kiorex: 'ACK_ONLY', why: 'a Clinic patient record exists; a Kiorly link is made only by the patient (Passport scan or phone evidence), never from this event' },
  PatientRegistrationFailed: { kiorex: 'ACK_ONLY', why: 'nothing was created in the Clinic' },
  PatientIdentityCreated: { kiorex: 'ACK_ONLY', why: 'as PatientRegistrationCompleted: no automatic link from a Clinic id' },
  PatientIdentityVerified: { kiorex: 'ACK_ONLY', why: 'the Clinic level of assurance of its own record; the Kiorly link keeps the evidence it was made with and the Passport its own verification' },
  PatientIdentityMatched: { kiorex: 'ACK_ONLY', why: 'a candidate match inside the Clinic; only a decided merge (PatientIdentityMerged) changes a link' },
  PatientIdentityConflictDetected: { kiorex: 'ACK_ONLY', why: 'opens a review inside the Clinic; its outcome arrives as PatientIdentityMerged or nothing; a link is not parked on a suspicion' },
  PatientProfileUpdated: { kiorex: 'ACK_ONLY', why: 'field names only; Kiorly never mirrors Clinic demographics (the Passport profile is the patient\'s own)' },
  PatientRecordLinked: { kiorex: 'ACK_ONLY', why: 'a Clinic-internal record association; record copies reach Kiorly only through the consented share events' },
  PatientRelationshipCreated: { kiorex: 'ACK_ONLY', why: 'Clinic guardianship; Kiorly dependants and caregivers are granted by the account holder in Kiorly' },
  PatientMigrationCompleted: { kiorex: 'ACK_ONLY', why: 'counts of a Clinic data migration; no person and no link' },
};

export const isPatientIdentityEvent = (type: unknown): boolean => typeof type === 'string' && PATIENT_IDENTITY_EVENT_TYPES.has(type);

/** The envelope to keep in the receipt, and whether it matched the contract. */
export function patientIdentityReceiptPayload(env: { type: string; [k: string]: unknown }): { valid: boolean; payload: unknown; errors?: string[] } {
  const v = validateEvent(env.type, env);
  if (v.valid) return { valid: true, payload: env };
  return { valid: false, errors: ((v as { errors?: string[] }).errors ?? []).slice(0, 2), payload: { eventId: env.eventId, type: env.type, aggregateType: env.aggregateType, data: '[REDACTED: failed contract validation]' } };
}
