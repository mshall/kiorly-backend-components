import { ActorDirectoryService, isSystemActor } from './actor-directory.service';
import { ApprovalsService } from './approvals.service';
import { zoneReadsOver } from '../prisma/zone-reads.test-support';

const fake = (staff: any[], contacts: any[]) => ({
  internalStaffMember: { findMany: async ({ where }: any) => staff.filter((s) => where.passportSub.in.includes(s.passportSub)) },
  opsStaffContact: { findMany: async ({ where }: any) => contacts.filter((c) => where.sub.in.includes(c.sub)) },
});

describe('actor directory (read-only display names)', () => {
  const base = fake(
    [{ passportSub: 'u1', displayName: 'Dr Founder', status: 'ACTIVE' }, { passportSub: 'u2', displayName: 'Former Staff', status: 'OFFBOARDED' }, { passportSub: 'u5', displayName: 'Old Name', status: 'OFFBOARDED' }, { passportSub: 'u5', displayName: 'New Name', status: 'ACTIVE' }],
    [{ sub: 'u3', name: 'Console Only' }, { sub: 'u1', name: 'Contact Name' }],
  );
  const svc = new ActorDirectoryService(base as never, zoneReadsOver(base));
  it('resolves a person from the HR directory first, then the ops contact', async () => {
    const m = await svc.resolve(['u1', 'u3']);
    expect(m.get('u1')).toEqual({ id: 'u1', displayName: 'Dr Founder', kind: 'PERSON' });
    expect(m.get('u3')).toEqual({ id: 'u3', displayName: 'Console Only', kind: 'PERSON' });
  });
  it('an offboarded person keeps their name (the audit trail still says who), and an active entry wins over an offboarded duplicate', async () => {
    const m = await svc.resolve(['u2', 'u5']);
    expect(m.get('u2')?.displayName).toBe('Former Staff'); expect(m.get('u5')?.displayName).toBe('New Name');
  });
  it('a user that no longer exists falls back to the id', async () => { expect((await svc.resolve(['deleted-user'])).get('deleted-user')).toEqual({ id: 'deleted-user', displayName: 'deleted-user', kind: 'UNKNOWN' }); });
  it('system actors are recognised without a directory lookup', async () => {
    for (const id of ['system', 'system:sweeper', 'cron', 'job:expiry', 'worker-3', '']) expect(isSystemActor(id)).toBe(true);
    for (const id of ['u1', 'systematic-sub', 'jobseeker', 'user-bot-7x']) expect(isSystemActor(id)).toBe(false);
    expect((await svc.resolve(['system:sweeper'])).get('system:sweeper')?.kind).toBe('SYSTEM');
  });
  it('returns only id, displayName and kind (no e-mail, phone or roles) and de-duplicates', async () => {
    const one = fake([{ passportSub: 'u1', displayName: 'A', status: 'ACTIVE', workEmail: 'a@x', roles: ['super_admin'] }], [{ sub: 'u1', name: 'A', email: 'a@x', phone: '1' }]);
    const m = await new ActorDirectoryService(one as never, zoneReadsOver(one)).resolve(['u1', 'u1']);
    expect([...m.values()]).toEqual([{ id: 'u1', displayName: 'A', kind: 'PERSON' }]);
  });
  it('approvals CSV carries both the name and the stable id columns', () => {
    const header = new ApprovalsService({} as never).toCsv([{ ticketNo: 'APR-1', requestedByName: 'Dr Founder', requestedBy: 'u1', revokedByName: 'Former Staff', revokedBy: 'u2' }]).split('\n')[0]!;
    for (const c of ['approverName', 'approverSub', 'requestedByName', 'requestedBy', 'revokedByName', 'revokedBy']) expect(header).toContain(c);
  });
});
