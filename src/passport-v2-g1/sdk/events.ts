import type { Schema } from './schema';
/** SDK webhook event contracts. Minimal payloads: identifiers and codes only, never clinical content, never names or contact data. */
export interface SdkEventDef { type: string; schemaVersion: string; summary: string; payload: Schema }
const base: Schema = { subjectRef: { type: 'string', required: true, maxLength: 64 }, orgRef: { type: 'string', required: true, maxLength: 64 } };
const ev = (type: string, summary: string, extra: Schema): SdkEventDef => ({ type, schemaVersion: '1', summary, payload: { ...base, ...extra } });
export const SDK_EVENTS: Readonly<Record<string, SdkEventDef>> = Object.fromEntries([
  ev('patient.registered', 'A local registration was confirmed', { localRef: { type: 'string', required: true, maxLength: 64 } }),
  ev('patient.link.confirmed', 'A local record was linked to a Passport subject', { linkId: { type: 'string', required: true } }),
  ev('patient.invited', 'An activation invitation was queued', { invitationId: { type: 'string', required: true } }),
  ev('consent.requested', 'Access was requested from the patient', { requestId: { type: 'string', required: true }, purpose: { type: 'string', required: true } }),
  ev('document.requested', 'A document was requested through consent', { requestId: { type: 'string', required: true }, documentKind: { type: 'string', required: true } }),
  ev('document.released', 'A document was released (id only, no content)', { documentId: { type: 'string', required: true }, recipient: { type: 'string', required: true } }),
  ev('verification.completed', 'An identity verification finished', { verificationId: { type: 'string', required: true }, outcome: { type: 'string', required: true } }),
  ev('arrival.recorded', 'Arrival was recorded', { reference: { type: 'string', required: true } }),
  ev('payment.requested', 'A payment request exists (amount in the payment system, not here)', { paymentRequestId: { type: 'string', required: true } }),
  ev('portal.launched', 'A portal launch was issued', { launchId: { type: 'string', required: true } }),
  ev('identity.conflict.resolved', 'An identity conflict was resolved', { conflictId: { type: 'string', required: true }, decision: { type: 'string', required: true } }),
].map((e) => [e.type, e]));
export const SDK_EVENT_TYPES = Object.keys(SDK_EVENTS);

export interface WebhookEnvelope { id: string; type: string; schemaVersion: string; createdAt: string; correlationId: string; data: Record<string, unknown> }
