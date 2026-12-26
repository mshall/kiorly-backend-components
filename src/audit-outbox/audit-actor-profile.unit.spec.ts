import { AUDIT_ACTOR_AGGREGATE_ID, AUDIT_ACTOR_ROW_COLUMNS, AUDIT_OWNER_CONSUMER, AUDIT_RECORDED_EVENT, AuditEventInvalidError, ActorAuditRow, auditAggregateId, parseAuditEvent, resolveAuditProfile, toEventData } from './audit-event.contract';
import { toAuditRow } from './audit-row';
import { applyAuditEvent } from './audit-owner-apply';
import { auditModelOverrides, withAuditOutbox } from './with-audit-outbox';
import { OwnerDb, ProducerDb } from './audit-fakes.testutil';
import { consumeOnce } from '../outbox/data-split/cross-db-events';

const row = (over: Partial<ActorAuditRow> = {}): ActorAuditRow => ({ id: 'a1', actor: 'user:7', action: 'growth.erase', resource: 'Subject', resourceId: 's1', metadata: { k: 1 }, createdAt: new Date('2026-12-27T10:00:00.123Z'), ...over });
const wire = (r: ActorAuditRow) => JSON.parse(JSON.stringify(toEventData(r, 'actor')));
const m = auditModelOverrides({ profile: 'actor', ownerDb: 'PLATFORM', sourceDb: 'MARKETPLACE', parentOf: (s: any) => s.$parent });

describe('actor profile (W833): the standalone Marketplace 7-column AuditLog', () => {
  it('pins the 7 columns, resolves the profile by configuration, default is tenant, a typo throws', () => {
    expect([...AUDIT_ACTOR_ROW_COLUMNS]).toEqual(['id', 'actor', 'action', 'resource', 'resourceId', 'metadata', 'createdAt']);
    expect(resolveAuditProfile(undefined)).toBe('tenant'); expect(resolveAuditProfile('')).toBe('tenant'); expect(resolveAuditProfile(' Actor ')).toBe('actor');
    expect(() => resolveAuditProfile('marketplace')).toThrow(/must be "tenant" or "actor"/);
  });

  it('round trip keeps every column; the wire carries profile "actor"; a tenant event stays byte-identical to before (no profile field)', () => {
    const r = row();
    expect(wire(r).profile).toBe('actor');
    expect(parseAuditEvent(wire(r), 'actor')).toEqual(r);
    expect(Object.keys(toEventData({ id: 'c', tenantId: 't', actorId: null, clinicId: null, action: 'a', resource: 'R', resourceId: null, patientId: null, patientMrn: null, metadata: null, createdAt: new Date(0) }))).toEqual(['v', 'row']);
  });

  it('profile mismatch is rejected both ways, never coerced', () => {
    expect(() => parseAuditEvent(wire(row()))).toThrow(/profile actor does not match the owner profile tenant/);
    const tenantWire = JSON.parse(JSON.stringify(toEventData({ id: 'c', tenantId: 't', actorId: null, clinicId: null, action: 'a', resource: 'R', resourceId: null, patientId: null, patientMrn: null, metadata: null, createdAt: new Date(0) })));
    expect(() => parseAuditEvent(tenantWire, 'actor')).toThrow(/does not match/);
    expect(() => parseAuditEvent({ ...wire(row()), profile: 'other' }, 'actor')).toThrow(/unknown profile/);
  });

  it.each(['id', 'actor', 'action', 'resource'] as const)('rejects a blank or missing %s', (col) => {
    const ok = wire(row());
    expect(() => parseAuditEvent({ ...ok, row: { ...ok.row, [col]: ' ' } }, 'actor')).toThrow(AuditEventInvalidError);
    const missing = { ...ok, row: { ...ok.row } }; delete missing.row[col];
    expect(() => parseAuditEvent(missing, 'actor')).toThrow(AuditEventInvalidError);
  });

  it('a Clinic column in an actor payload is an unknown column; resourceId must be string or null', () => {
    const ok = wire(row());
    expect(() => parseAuditEvent({ ...ok, row: { ...ok.row, tenantId: 't' } }, 'actor')).toThrow(/unknown column tenantId/);
    expect(() => parseAuditEvent({ ...ok, row: { ...ok.row, resourceId: 5 } }, 'actor')).toThrow(/resourceId must be a string or null/);
  });

  it('toAuditRow actor: keeps id and createdAt, nulls undefined, needs actor/action/resource, refuses Clinic fields and relations', () => {
    const at = new Date('2026-01-02T03:04:05.678Z');
    const r = toAuditRow({ id: 'given', actor: 'u', action: 'a', resource: 'R', createdAt: at }, { profile: 'actor' });
    expect(r).toEqual({ id: 'given', actor: 'u', action: 'a', resource: 'R', resourceId: null, metadata: null, createdAt: at });
    expect(() => toAuditRow({ action: 'a', resource: 'R' }, { profile: 'actor' })).toThrow(/actor is required/);
    expect(() => toAuditRow({ actor: 'u', resource: 'R' }, { profile: 'actor' })).toThrow(/action is required/);
    expect(() => toAuditRow({ actor: 'u', action: 'a' }, { profile: 'actor' })).toThrow(/resource is required/);
    expect(() => toAuditRow({ actor: 'u', action: 'a', resource: 'R', tenantId: 't' }, { profile: 'actor' })).toThrow(/unknown field "tenantId"/);
    expect(() => toAuditRow({ actor: { connect: { id: 'u' } }, action: 'a', resource: 'R' }, { profile: 'actor' })).toThrow(/actor must be a string/);
    expect(() => toAuditRow({ tenantId: 't', action: 'a', resource: 'R' })).not.toThrow(); // default profile unchanged
  });

  it('producer: aggregateId is the single-log constant, the stored payload carries profile actor, the returned row has the real id', async () => {
    const db = new ProducerDb();
    const out: any = await db.$transaction(async (tx) => m.create.call({ $parent: tx }, { data: { actor: 'u1', action: 'a', resource: 'R', resourceId: 'r1', metadata: { i: 1 } } }));
    expect(db.outbox).toHaveLength(1);
    expect(db.outbox[0]).toMatchObject({ type: AUDIT_RECORDED_EVENT, aggregateId: AUDIT_ACTOR_AGGREGATE_ID, dedupeKey: `audit:${out.id}` });
    expect(db.outbox[0].payload.data.profile).toBe('actor');
    expect(parseAuditEvent(db.outbox[0].payload.data, 'actor').id).toBe(out.id);
    expect(auditAggregateId(row(), 'actor')).toBe(AUDIT_ACTOR_AGGREGATE_ID);
  });

  it('owner apply with profile actor: 200 events delivered twice give 200 rows, same id and createdAt; a tenant-profile owner rejects them', async () => {
    const db = new ProducerDb(); const truth: ActorAuditRow[] = [];
    for (let i = 0; i < 200; i++) await db.$transaction(async (tx) => { truth.push(await m.create.call({ $parent: tx }, { data: { actor: `u${i % 7}`, action: 'a', resource: 'R', resourceId: `r${i}`, metadata: { i } } }) as ActorAuditRow); });
    const owner = new OwnerDb();
    const apply = (tx: any, e: any) => applyAuditEvent(tx, e, 'actor');
    for (const ev of [...db.outbox, ...db.outbox]) await consumeOnce(owner as any, { consumer: AUDIT_OWNER_CONSUMER, eventId: ev.id, sourceDb: 'MARKETPLACE', type: ev.type, data: ev.payload.data }, apply as any);
    expect(owner.audit.size).toBe(200);
    for (const t of truth) expect(owner.audit.get(t.id)).toEqual(t);
    await expect(applyAuditEvent({ auditLog: { createMany: jest.fn() } }, { data: db.outbox[0].payload.data } as any)).rejects.toThrow(AuditEventInvalidError);
  });

  it('withAuditOutbox: profile comes from the option or AUDIT_OUTBOX_PROFILE, default tenant; mode off ignores it and returns the same client', () => {
    const base: any = { $extends: jest.fn((e: any) => ({ ext: e })) };
    const prev = process.env.AUDIT_OUTBOX_PROFILE; delete process.env.AUDIT_OUTBOX_PROFILE;
    try {
      expect(withAuditOutbox(base, { mode: 'off', profile: 'actor' })).toBe(base);
      expect(() => withAuditOutbox(base, { mode: 'outbox', ownerDb: 'PLATFORM', sourceDb: 'MARKETPLACE', profile: 'typo' })).toThrow(/must be "tenant" or "actor"/);
      process.env.AUDIT_OUTBOX_PROFILE = 'actor';
      const ext: any = withAuditOutbox(base, { mode: 'outbox', ownerDb: 'PLATFORM', sourceDb: 'MARKETPLACE' });
      expect(ext.ext.name).toBe('audit-outbox');
    } finally { if (prev === undefined) delete process.env.AUDIT_OUTBOX_PROFILE; else process.env.AUDIT_OUTBOX_PROFILE = prev; }
  });
});
