import { PatientService } from './patient.service';
import { PatientDsarHandle } from './patient-dsar.handle';
import { SERVICE_HANDLE_EXPOSURE } from '../service-ports/owner-port-catalogue';

function make(remote: boolean, providerData: Record<string, jest.Mock>, calls: string[]) {
  const prisma: Record<string, unknown> = {
    patientProfile: { findUnique: async () => null, updateMany: () => ({ batch: 'profile' }) },
    dependant: { findMany: async () => [], updateMany: () => ({ batch: 'dep' }) },
    dashboardLayout: { deleteMany: () => ({ batch: 'dash' }) },
    dataRequest: { create: async () => ({ id: 'req-1' }), update: () => ({ batch: 'req' }) },
    // a batch transaction accepts only this database's prepared operations: a plain promise or a foreign result would throw like Prisma does
    $transaction: async (ops: Array<{ batch?: string }>) => { calls.push('batch'); for (const o of ops) if (!o || !o.batch) throw new Error('not a PrismaPromise'); },
  };
  const access = { kiorlyPatientLink: () => ({ findMany: async () => [], deleteMany: async () => { calls.push('linkDelete'); } }) };
  const svc = Object.assign(Object.create(PatientService.prototype), {
    prisma, providerAccess: access, providerData: remote ? providerData : undefined,
    exporters: new Map(), anonymizers: new Map(), sessions: { revokeAllForSub: async () => undefined },
    consentHistory: async () => [], present: (x: unknown) => x,
  }) as PatientService & Record<string, unknown>;
  return svc;
}

describe('patient export and deletion across services', () => {
  const prev = process.env.SEPARATION_PORT_SERVICE_HANDLE_PROVIDER_REMOTE;
  beforeEach(() => { process.env.SEPARATION_PORT_SERVICE_HANDLE_PROVIDER_REMOTE = 'true'; });
  afterEach(() => { if (prev === undefined) delete process.env.SEPARATION_PORT_SERVICE_HANDLE_PROVIDER_REMOTE; else process.env.SEPARATION_PORT_SERVICE_HANDLE_PROVIDER_REMOTE = prev; });

  it('export includes the provider bookings fetched over the handle', async () => {
    const h = { exportFor: jest.fn(async () => ({ bookings: [{ id: 'b1' }] })), anonymizeFor: jest.fn() };
    const out = await make(true, h, []).buildExport('sub-1');
    expect(h.exportFor).toHaveBeenCalledWith('sub-1');
    expect(out.bookings).toEqual([{ id: 'b1' }]);
  });

  it('deletion runs provider work outside the batch, keyed by the request id, and the batch only holds local operations', async () => {
    const calls: string[] = [];
    const h = { exportFor: jest.fn(), anonymizeFor: jest.fn(async () => { calls.push('providerAnon'); }) };
    const svc = make(true, h, calls) as unknown as { performDeletion(s: string, o: { viaIdp: boolean }): Promise<void> };
    await svc.performDeletion('sub-1', { viaIdp: false });
    expect(h.anonymizeFor).toHaveBeenCalledWith('sub-1', 'req-1');
    expect(calls).toEqual(['providerAnon', 'linkDelete', 'batch']);
  });

  it('the provider side answers both calls from its own registered contributors', async () => {
    const svc = make(false, {}, []) as unknown as PatientService;
    svc.registerExport('bookings', async (s) => [{ s }]);
    const ran: string[] = [];
    svc.registerAnonymizer('bookings', async (s) => { ran.push(s); });
    const handle = new PatientDsarHandle(svc);
    await expect(handle.exportFor('x')).resolves.toEqual({ bookings: [{ s: 'x' }] });
    await handle.anonymizeFor('x', 'r');
    expect(ran).toEqual(['x']);
  });

  it('the handle is exposed as a provider read plus a keyed command', () => {
    const ex = SERVICE_HANDLE_EXPOSURE.patientData;
    expect(ex.zone).toBe('PROVIDER');
    expect(ex.read).toContain('exportFor');
    expect(ex.command).toContain('anonymizeFor');
    expect(ex.wire!.anonymizeFor(['s', 'r'])).toMatchObject({ businessKey: 'dsar-anon:r' });
  });
});
