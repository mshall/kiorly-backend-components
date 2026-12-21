import type { Schema } from '../sdk/schema';

/**
 * PASSPORT_NETWORK_02 s21: the thirteen canonical Passport events the Messaging Hub carries. Each names its producer, schema version, minimal payload,
 * purpose, dedupe key, correlation, consumer and failure policy. Where an existing contract event already exists it is an ALIAS of the canonical name (no second event).
 */
export type MessageClass = 'TRANSACTIONAL' | 'SECURITY' | 'PROMOTIONAL';
export interface FailurePolicy { maxAttempts: number; backoffMs: number[]; onExhausted: 'DEAD_LETTER' }
export interface HubEventDef {
  type: string; aliases: string[]; producers: string[]; schemaVersion: string; purpose: string; messageClass: MessageClass;
  payload: Schema; /** fields that make one logical occurrence; revision orders corrections */ dedupeFields: string[];
  consumer: 'MESSAGING_HUB'; failure: FailurePolicy; /** exempt from quiet hours (security and time-critical) */ urgent: boolean;
  /** the recipient's own contact consent class that must be ACTIVE at delivery */ consentClass: 'SERVICE' | 'MARKETING';
}
const std: FailurePolicy = { maxAttempts: 5, backoffMs: [30_000, 120_000, 600_000, 3_600_000], onExhausted: 'DEAD_LETTER' };
const base: Schema = {
  orgRef: { type: 'string', required: true, maxLength: 64 }, recipientRef: { type: 'string', required: true, maxLength: 64, description: 'Passport subject or account reference; the Hub resolves the address, producers never send one' },
  entityRef: { type: 'string', required: true, maxLength: 64 }, revision: { type: 'integer', required: true, min: 1, max: 100000 },
};
const def = (d: Omit<HubEventDef, 'consumer' | 'failure' | 'schemaVersion' | 'urgent' | 'consentClass'> & Partial<Pick<HubEventDef, 'failure' | 'urgent' | 'consentClass'>>): HubEventDef =>
  ({ consumer: 'MESSAGING_HUB', failure: d.failure ?? std, schemaVersion: '1', urgent: d.urgent ?? false, consentClass: d.consentClass ?? 'SERVICE', ...d });

export const HUB_EVENTS: readonly HubEventDef[] = [
  def({ type: 'patient.invited', aliases: ['PatientInvited'], producers: ['CLINIC', 'PHARMACY', 'LAB', 'DENTAL', 'RADIOLOGY', 'NURSING', 'PASSPORT'], purpose: 'Invite a person to activate their own Passport (transactional, never promotional)', messageClass: 'TRANSACTIONAL', payload: { ...base, invitationRef: { type: 'string', required: true, maxLength: 64 } }, dedupeFields: ['orgRef', 'recipientRef', 'entityRef'] }),
  def({ type: 'passport.activated', aliases: ['PassportActivated'], producers: ['PASSPORT'], purpose: 'Confirm the person activated their Passport', messageClass: 'TRANSACTIONAL', payload: { ...base }, dedupeFields: ['recipientRef', 'entityRef'] }),
  def({ type: 'patient.link.requested', aliases: ['PatientLinkRequested'], producers: ['PASSPORT', 'CLINIC', 'PHARMACY', 'LAB', 'DENTAL', 'RADIOLOGY', 'NURSING'], purpose: 'Ask the person to confirm a link between a local record and their Passport', messageClass: 'SECURITY', urgent: true, payload: { ...base, linkRef: { type: 'string', required: true, maxLength: 64 } }, dedupeFields: ['orgRef', 'recipientRef', 'entityRef'] }),
  def({ type: 'patient.link.confirmed', aliases: ['PatientRecordLinked'], producers: ['PASSPORT'], purpose: 'Tell the person a link now exists', messageClass: 'TRANSACTIONAL', payload: { ...base, linkRef: { type: 'string', required: true, maxLength: 64 } }, dedupeFields: ['orgRef', 'recipientRef', 'entityRef'] }),
  def({ type: 'consent.requested', aliases: ['ConsentRequested'], producers: ['PASSPORT', 'CLINIC', 'LAB', 'DENTAL', 'RADIOLOGY', 'NURSING', 'PHARMACY'], purpose: 'Ask the person to decide on an access request', messageClass: 'TRANSACTIONAL', payload: { ...base, requestRef: { type: 'string', required: true, maxLength: 64 } }, dedupeFields: ['orgRef', 'recipientRef', 'entityRef'] }),
  def({ type: 'consent.revoked', aliases: ['PatientConsentRevoked'], producers: ['PASSPORT'], purpose: 'Confirm the person withdrew access', messageClass: 'SECURITY', urgent: true, payload: { ...base, grantRef: { type: 'string', required: true, maxLength: 64 } }, dedupeFields: ['recipientRef', 'entityRef'] }),
  def({ type: 'document.available', aliases: ['DocumentAvailable'], producers: ['CLINIC', 'LAB', 'DENTAL', 'RADIOLOGY', 'PHARMACY'], purpose: 'Tell the person a document is ready in their Passport (no title, no content)', messageClass: 'TRANSACTIONAL', payload: { ...base, documentRef: { type: 'string', required: true, maxLength: 64 } }, dedupeFields: ['orgRef', 'recipientRef', 'entityRef'] }),
  def({ type: 'appointment.confirmed', aliases: ['APPOINTMENT_CONFIRMED', 'AppointmentConfirmed'], producers: ['CLINIC', 'DENTAL', 'LAB', 'RADIOLOGY', 'NURSING', 'MARKETPLACE'], purpose: 'Confirm a booking (time and place come from the booking, not from the event)', messageClass: 'TRANSACTIONAL', payload: { ...base, startsAt: { type: 'iso-datetime', required: true } }, dedupeFields: ['orgRef', 'recipientRef', 'entityRef'] }),
  def({ type: 'payment.received', aliases: ['PaymentReceived', 'DentalPaymentRecorded', 'LabPaymentRecorded'], producers: ['CLINIC', 'PHARMACY', 'LAB', 'DENTAL', 'RADIOLOGY', 'NURSING', 'KIORLY_PAY'], purpose: 'Acknowledge a payment (no amount line items, no service names)', messageClass: 'TRANSACTIONAL', payload: { ...base, paymentRef: { type: 'string', required: true, maxLength: 64 } }, dedupeFields: ['orgRef', 'recipientRef', 'entityRef'] }),
  def({ type: 'referral.completed', aliases: ['ReferralCompleted'], producers: ['CLINIC', 'LAB', 'DENTAL', 'RADIOLOGY', 'NURSING'], purpose: 'Tell the person a referred service was completed', messageClass: 'TRANSACTIONAL', payload: { ...base, referralRef: { type: 'string', required: true, maxLength: 64 } }, dedupeFields: ['orgRef', 'recipientRef', 'entityRef'] }),
  def({ type: 'result.released', aliases: ['LabResultReleased', 'ResultReleased'], producers: ['LAB', 'RADIOLOGY', 'CLINIC'], purpose: 'Tell the person a result was released (never what it says)', messageClass: 'TRANSACTIONAL', payload: { ...base, resultRef: { type: 'string', required: true, maxLength: 64 } }, dedupeFields: ['orgRef', 'recipientRef', 'entityRef'] }),
  def({ type: 'followup.due', aliases: ['FollowupDue'], producers: ['CLINIC', 'DENTAL', 'NURSING', 'LAB', 'RADIOLOGY'], purpose: 'Remind the person a follow-up is due (no reason)', messageClass: 'TRANSACTIONAL', payload: { ...base, dueOn: { type: 'iso-date', required: true } }, dedupeFields: ['orgRef', 'recipientRef', 'entityRef'] }),
  def({ type: 'marketplace.invitation.available', aliases: ['MarketplaceInvitationAvailable'], producers: ['MARKETPLACE'], purpose: 'Offer, never impose, voluntary Marketplace enrolment; optional and promotional', messageClass: 'PROMOTIONAL', consentClass: 'MARKETING', failure: { maxAttempts: 2, backoffMs: [3_600_000], onExhausted: 'DEAD_LETTER' }, payload: { ...base, invitationRef: { type: 'string', required: true, maxLength: 64 } }, dedupeFields: ['recipientRef', 'entityRef'] }),
];
const byName = new Map<string, HubEventDef>(); for (const d of HUB_EVENTS) { byName.set(d.type, d); for (const a of d.aliases) byName.set(a, d); }
export const resolveHubEvent = (name: string): HubEventDef | undefined => byName.get(name);
export const HUB_EVENT_TYPES = HUB_EVENTS.map((d) => d.type);

/** Keys that must never appear anywhere in a Hub payload: contact data and clinical content. */
export const FORBIDDEN_PAYLOAD_KEYS = ['name', 'fullName', 'phone', 'email', 'address', 'diagnosis', 'result', 'resultValue', 'value', 'medication', 'drug', 'icd', 'notes', 'note', 'body', 'text', 'amount', 'serviceName', 'testName', 'title', 'reason'] as const;
