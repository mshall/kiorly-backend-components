import { AUDIT_EVENT_VERSION, AUDIT_RECORDED_EVENT, AUDIT_ROW_COLUMNS, AuditEventInvalidError, AuditRow, auditDedupeKey, parseAuditEvent, toEventData } from './audit-event.contract';

const row = (over: Partial<AuditRow> = {}): AuditRow => ({
  id: 'c1', tenantId: 't1', actorId: 'u1', clinicId: null, action: 'patient.read', resource: 'Patient', resourceId: 'p1', patientId: 'p1', patientMrn: null,
  metadata: { k: 1 }, createdAt: new Date('2026-12-27T10:00:00.123Z'), ...over,
});

describe('audit event contract (P12-19 PR A)', () => {
  it('pins the shape: the event type, the version and every column (a change is a major version)', () => {
    expect(AUDIT_RECORDED_EVENT).toBe('xdb.audit.recorded.v1');
    expect(AUDIT_EVENT_VERSION).toBe(1);
    expect([...AUDIT_ROW_COLUMNS]).toEqual(['id', 'tenantId', 'actorId', 'clinicId', 'action', 'resource', 'resourceId', 'patientId', 'patientMrn', 'metadata', 'createdAt']);
    expect(auditDedupeKey('abc')).toBe('audit:abc');
  });

  it('round trip keeps every column exactly, including id and createdAt to the millisecond', () => {
    const r = row();
    const wire = JSON.parse(JSON.stringify(toEventData(r)));
    expect(parseAuditEvent(wire)).toEqual(r);
  });

  it.each([
    ['not an object', null], ['array', []], ['wrong version', { v: 2, row: {} }], ['row missing', { v: 1 }],
  ])('rejects %s', (_n, bad) => { expect(() => parseAuditEvent(bad)).toThrow(AuditEventInvalidError); });

  it.each(['id', 'tenantId', 'action', 'resource'] as const)('rejects a payload with a blank or missing %s', (col) => {
    const ok = JSON.parse(JSON.stringify(toEventData(row())));
    const blank = { ...ok, row: { ...ok.row, [col]: '  ' } };
    expect(() => parseAuditEvent(blank)).toThrow(AuditEventInvalidError);
    const missing = { ...ok, row: { ...ok.row } }; delete missing.row[col];
    expect(() => parseAuditEvent(missing)).toThrow(AuditEventInvalidError);
  });

  it('rejects a missing, non-canonical or invalid createdAt and an unknown column', () => {
    const ok = JSON.parse(JSON.stringify(toEventData(row())));
    for (const bad of ['', 'yesterday', '2026-12-27', '2026-12-27T10:00:00Z', 12345]) expect(() => parseAuditEvent({ ...ok, row: { ...ok.row, createdAt: bad } })).toThrow(AuditEventInvalidError);
    expect(() => parseAuditEvent({ ...ok, row: { ...ok.row, extra: 1 } })).toThrow(/unknown column extra/);
  });

  it('a nullable column must be a string or null, never undefined-by-omission', () => {
    const ok = JSON.parse(JSON.stringify(toEventData(row())));
    expect(() => parseAuditEvent({ ...ok, row: { ...ok.row, actorId: 5 } })).toThrow(AuditEventInvalidError);
    const omitted = { ...ok, row: { ...ok.row } }; delete omitted.row.patientMrn;
    expect(() => parseAuditEvent(omitted)).toThrow(/missing column patientMrn/);
  });
});
