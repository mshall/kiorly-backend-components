import { Test } from '@nestjs/testing';
import { CrossDbEvents } from '../outbox/outbox-public';
import { AUDIT_OWNER_DB, AUDIT_OWNER_PROFILE, AuditOutboxOwnerModule, AuditOwnerRegistrar } from './audit-outbox.module';
import { AUDIT_RECORDED_EVENT, AUDIT_OWNER_CONSUMER, toEventData } from './audit-event.contract';

/** B3 (P12-19 review): the owner module forwards a validated profile to registerAuditOwner. No database: CrossDbEvents is replaced by a recording fake. */
describe('AuditOutboxOwnerModule.forRoot', () => {
  const subs: any[] = [];
  const fake = { subscribe: (s: any) => { subs.push(s); } };
  async function boot(opts: { ownerDb: any; profile?: string }) {
    subs.length = 0;
    const ref = await Test.createTestingModule({
      providers: [{ provide: CrossDbEvents, useValue: fake }, { provide: AUDIT_OWNER_DB, useValue: opts.ownerDb }, { provide: AUDIT_OWNER_PROFILE, useValue: (AuditOutboxOwnerModule.forRoot(opts).providers as any[]).find((p) => p.provide === AUDIT_OWNER_PROFILE).useValue }, AuditOwnerRegistrar],
    }).compile();
    ref.get(AuditOwnerRegistrar).onModuleInit();
    return ref;
  }
  const at = new Date('2026-01-02T03:04:05.678Z');
  const tenantEvent = toEventData({ id: 'a1', tenantId: 't', actorId: null, clinicId: null, action: 'x', resource: 'R', resourceId: null, patientId: null, patientMrn: null, metadata: null, createdAt: at } as never);
  const actorEvent = toEventData({ id: 'a2', actor: 'u', action: 'x', resource: 'R', resourceId: null, metadata: null, createdAt: at } as never, 'actor');
  const apply = async (handler: any, data: unknown) => { const tx = { auditLog: { createMany: async () => ({ count: 1 }) } }; await handler(tx, { id: 'e', type: AUDIT_RECORDED_EVENT, data } as never); };

  it('default profile is tenant: subscribes once, applies a tenant event, rejects an actor event', async () => {
    await boot({ ownerDb: 'PLATFORM' });
    expect(subs).toHaveLength(1); expect(subs[0]).toMatchObject({ type: AUDIT_RECORDED_EVENT, consumer: AUDIT_OWNER_CONSUMER, db: 'PLATFORM' });
    await expect(apply(subs[0].handler, tenantEvent)).resolves.toBeUndefined();
    await expect(apply(subs[0].handler, actorEvent)).rejects.toThrow(/does not match/);
  });
  it('profile actor: the registered handler applies an actor event and rejects a tenant event (was: every actor event rejected, DEAD)', async () => {
    await boot({ ownerDb: 'PLATFORM', profile: 'actor' });
    await expect(apply(subs[0].handler, actorEvent)).resolves.toBeUndefined();
    await expect(apply(subs[0].handler, tenantEvent)).rejects.toThrow(/does not match/);
  });
  it('forRoot validates: ownerDb required, unknown profile throws, OutboxModule and DataSplitModule are imported (CrossDbEvents needs OutboxService)', () => {
    expect(() => AuditOutboxOwnerModule.forRoot({} as never)).toThrow('ownerDb is required');
    expect(() => AuditOutboxOwnerModule.forRoot({ ownerDb: 'PLATFORM', profile: 'bogus' })).toThrow(/must be "tenant" or "actor"/);
    const m = AuditOutboxOwnerModule.forRoot({ ownerDb: 'PLATFORM', profile: 'actor' });
    expect((m.imports as any[]).map((x) => x.name)).toEqual(expect.arrayContaining(['DataSplitModule', 'OutboxModule']));
  });
});
