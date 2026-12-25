import { BOOKING_STATUS_EVENT_KEYS, BOOKING_STATUS_EVENT_TYPES, redactWebhookEnvelope } from './webhook-redaction';

describe('booking status event receipts keep the contract keys only', () => {
  const contract = {
    appointmentId: 'appt-synth', clinicId: 'clinic-synth', previousStatus: 'CONFIRMED', nextStatus: 'COMPLETED', bookingSource: 'MARKETPLACE', acquisitionOrigin: 'MARKETPLACE',
    isNewPatientAtBooking: true, checkedInAt: '2027-01-12T09:02:00.000Z', completedAt: '2027-01-12T09:28:00.000Z', cancellationReason: 'synthetic reason',
  };
  const extra = { patientName: 'Synthetic Person', phone: '+201000000001', diagnosisCode: 'SYNTH-DX', notes: 'synthetic note' };

  it.each(BOOKING_STATUS_EVENT_TYPES)('%s: a key outside the contract is dropped, every contract key is kept', (type) => {
    const out = redactWebhookEnvelope({ eventId: 'e1', type, data: { ...contract, ...extra } });
    expect(Object.keys(out.data).sort()).toEqual(Object.keys(contract).sort());
    expect(JSON.stringify(out)).not.toMatch(/Synthetic Person|\+201000000001|SYNTH-DX|synthetic note/);
    expect(out.eventId).toBe('e1');
  });
  it('the allow-list is the closed contract vocabulary (no personal key)', () => {
    expect(BOOKING_STATUS_EVENT_KEYS.filter((k) => /name|phone|email|national|diagnos|note|address|patientId|patientRef/i.test(k))).toEqual([]);
    expect(BOOKING_STATUS_EVENT_TYPES).toHaveLength(8);
  });
  it('other event types are untouched', () => {
    const env = { type: 'SOMETHING_ELSE', data: { ...contract, ...extra } };
    expect(redactWebhookEnvelope(env)).toBe(env);
  });
  it('a booking event without data is returned as it is', () => {
    const env = { type: 'COMPLETED' };
    expect(redactWebhookEnvelope(env)).toBe(env);
  });
});
