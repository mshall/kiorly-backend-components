import { PatientService } from './patient.service';

describe('ensureProfile', () => {
  it('two first requests at once: the loser reads the profile the winner made', async () => {
    const profile = { id: 'p1', sub: 's1' };
    let reads = 0;
    const patientProfile = { findUnique: async () => (reads++ ? profile : null), create: async () => { throw { code: 'P2002' }; } };
    const svc = Object.assign(Object.create(PatientService.prototype), { prisma: { patientProfile } }) as PatientService;
    await expect(svc.ensureProfile({ sub: 's1', phone: '+201000000000' } as never)).resolves.toBe(profile);
  });
});
