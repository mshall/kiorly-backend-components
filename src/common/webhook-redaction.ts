// Receipt redaction for inbound webhooks: shared kernel (the receiver stores a redacted envelope; clinical content never reaches the receipt). Moved verbatim from RecordsService.
/**
 * Booking status events (the Clinic's booking feed): ids, statuses, the booking source, times, attribution flags and the cancellation reason. The receipt keeps exactly the
 * contract keys, so a key a sender adds beyond the contract never reaches the receipt store (G01 S12 R004 defence in depth; handlers still see the full envelope).
 */
export const BOOKING_STATUS_EVENT_TYPES: readonly string[] = ['APPOINTMENT_CONFIRMED', 'APPOINTMENT_RESCHEDULED', 'CANCELLED_BY_CLINIC', 'CANCELLED_BY_PATIENT', 'CHECKED_IN', 'CHECK_IN_REVERTED', 'COMPLETED', 'NO_SHOW'];
export const BOOKING_STATUS_EVENT_KEYS: readonly string[] = [
  'appointmentId', 'clinicId', 'clinicianId', 'externalReference', 'aggregateId', 'aggregateType', 'version', 'previousStatus', 'nextStatus', 'cancelledBy', 'depositRefundable',
  'bookingSource', 'source', 'acquisitionOrigin', 'startsAt', 'endsAt', 'checkedInAt', 'completedAt', 'isNewPatientAtBooking', 'cancellationReason',
];

/** Receipts keep metadata only: clinical content is stripped before the payload is persisted. */
export function redactWebhookEnvelope(env: any) {
  const d = env?.data;
  if (!d) return env;
  // Clinic telehealth: the patient join URL carries a bearer token: never stored in the receipt
  if (/^telehealth\./i.test(env.type) || d.telehealth) {
    const strip = (o: any) => (o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k, /^(joinUrl|patientJoinUrl|token)$/i.test(k) && v ? '[REDACTED]' : v])) : o);
    return { ...env, data: { ...strip(d), ...(d.telehealth ? { telehealth: strip(d.telehealth) } : {}) } };
  }
  // Rev 2.3: addresses, coordinates and phones never reach the receipt store (the contract schemas forbid them; this is defence in depth)
  if (/^(HOME_VISIT_|SAFETY_ALERT_|CARE_PLAN_)/.test(env.type)) return { ...env, data: Object.fromEntries(Object.entries(d).filter(([k]) => !/^(visitAddress|address|line1|lat|lng|latitude|longitude|geostamp|phone|mobile|email)$/i.test(k))) };
  // KNLAB01: demographics, identifiers and tube labels are relayed to the lab and never stored in the receipt
  if (env.type === 'LabOrderPlaced') return { ...env, data: { ...d, consentToken: d.consentToken ? '[REDACTED]' : undefined, patient: d.patient ? '[REDACTED]' : undefined, identifiersChecked: d.identifiersChecked ? '[REDACTED]' : undefined, nurseCollection: d.nurseCollection ? { collectedAt: d.nurseCollection.collectedAt, samples: d.nurseCollection.samples ? d.nurseCollection.samples.length : 0 } : undefined } };
  // contracts 1.17.0: the one lab event with values. Values, consent token and the verify reference never reach the receipt store.
  if (env.type === 'LabStructuredResultsShared') return { ...env, data: { reportId: d.reportId, orderId: d.orderId, reportVersion: d.reportVersion, performingLab: d.performingLab ? { labId: d.performingLab.labId } : undefined, consentToken: d.consentToken ? '[REDACTED]' : undefined, verifyRef: d.verifyRef ? '[REDACTED]' : undefined, patientRef: '[REDACTED]', items: Array.isArray(d.items) ? d.items.length : 0 } };
  if (env.type === 'VISIT_SUMMARY_SHARED') return { ...env, data: { ...d, summary: d.summary ? { encounterId: d.summary.encounterId, clinicId: d.summary.clinicId, signedAt: d.summary.signedAt, soap: '[REDACTED]' } : undefined } };
  // eRx relay: the hand-off carries drug lines, the prescriber and the patient's consent token: the receipt keeps ids and a line count only (the relay holds the payload encrypted, and only until the pharmacy acknowledged it)
  if (env.type === 'PrescriptionIssued') return { ...env, data: { prescriptionId: d.prescriptionId, encounterId: d.encounterId, clinicId: d.clinicId, version: d.version, issuedAt: d.issuedAt, items: Array.isArray(d.items) ? d.items.length : 0, consentToken: d.consentToken ? '[REDACTED]' : undefined, patientRef: '[REDACTED]', prescriber: d.prescriber ? '[REDACTED]' : undefined, prescriberId: d.prescriberId ? '[REDACTED]' : undefined } };
  if (BOOKING_STATUS_EVENT_TYPES.includes(env.type)) return { ...env, data: Object.fromEntries(Object.entries(d).filter(([k]) => BOOKING_STATUS_EVENT_KEYS.includes(k))) };
  if (env.type === 'PRESCRIPTION_SHARED') return { ...env, data: { ...d, items: d.items ? '[REDACTED]' : undefined } };
  return env;
}
