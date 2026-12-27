import { AUDIT_ROW_COLUMNS } from './audit-event.contract';
import { newAuditId, toAuditRow } from './audit-row';

const base = { tenantId: 't1', action: 'a', resource: 'R' };

describe('toAuditRow (T1)', () => {
  it('keeps a given id and createdAt (Date or ISO), fills them only when absent', () => {
    const at = new Date('2026-01-02T03:04:05.678Z');
    const kept = toAuditRow({ ...base, id: 'given', createdAt: at });
    expect(kept.id).toBe('given'); expect(kept.createdAt.getTime()).toBe(at.getTime()); expect(kept.createdAt).not.toBe(at); // a copy
    expect(toAuditRow({ ...base, createdAt: at.toISOString() }).createdAt.getTime()).toBe(at.getTime());
    const fixed = new Date('2030-01-01T00:00:00.000Z');
    const filled = toAuditRow(base, { newId: () => 'minted', now: () => fixed });
    expect(filled.id).toBe('minted'); expect(filled.createdAt).toEqual(fixed);
  });

  it('default ids are unique and shaped like a cuid', () => {
    const ids = new Set(Array.from({ length: 2000 }, () => newAuditId()));
    expect(ids.size).toBe(2000);
    for (const id of ids) expect(id).toMatch(/^c[0-9a-z]{20,}$/);
  });

  it('normalises undefined to null for every nullable column and returns exactly the contract columns', () => {
    const r = toAuditRow(base, { newId: () => 'i', now: () => new Date(0) });
    expect(Object.keys(r).sort()).toEqual([...AUDIT_ROW_COLUMNS].sort());
    expect(r).toMatchObject({ actorId: null, clinicId: null, resourceId: null, patientId: null, patientMrn: null, metadata: null });
  });

  it('metadata is plain JSON; a null sentinel becomes null; a function-only value becomes null', () => {
    const DbNull = { sentinel: 'DbNull' };
    expect(toAuditRow({ ...base, metadata: { d: new Date('2026-01-01T00:00:00.000Z'), n: undefined, x: [1] } }).metadata).toEqual({ d: '2026-01-01T00:00:00.000Z', x: [1] });
    expect(toAuditRow({ ...base, metadata: DbNull }, { nullSentinels: [DbNull] }).metadata).toBeNull();
    expect(toAuditRow({ ...base, metadata: () => 1 }).metadata).toBeNull();
  });

  it('accepts { connect: { id } } relations and refuses create, connectOrCreate and a scalar plus a relation', () => {
    const r = toAuditRow({ tenant: { connect: { id: 't9' } }, actor: { connect: { id: 'u9' } }, clinic: undefined, action: 'a', resource: 'R' });
    expect(r.tenantId).toBe('t9'); expect(r.actorId).toBe('u9'); expect(r.clinicId).toBeNull();
    expect(() => toAuditRow({ tenant: { create: {} }, action: 'a', resource: 'R' })).toThrow(/relation "tenant"/);
    expect(() => toAuditRow({ ...base, actor: { connectOrCreate: {} } })).toThrow(/relation "actor"/);
    expect(() => toAuditRow({ ...base, actorId: 'u1', actor: { connect: { id: 'u2' } } })).toThrow(/both actorId and actor/);
  });

  it('refuses an unknown field (a column added to the model must be added to the contract), a missing required field and a bad date', () => {
    expect(() => toAuditRow({ ...base, newColumn: 1 })).toThrow(/unknown field "newColumn"/);
    expect(() => toAuditRow({ action: 'a', resource: 'R' })).toThrow(/tenantId is required/);
    expect(() => toAuditRow({ tenantId: 't', resource: 'R' })).toThrow(/action is required/);
    expect(() => toAuditRow({ ...base, createdAt: 'nope' })).toThrow(/not a valid date/);
    expect(() => toAuditRow({ ...base, id: '' })).toThrow(/id must be/);
  });
});
