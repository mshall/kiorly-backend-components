import { CredentialsService } from './credentials.service';

describe('credential checks read provider registry rows outside the caller transaction', () => {
  it('assertCredentialsAllow resolves the practitioner with the base client, not the tx', async () => {
    const seen: unknown[] = [];
    const base = { tag: 'base' };
    const tx = { tag: 'tx', identityCredential: { findMany: async () => [] } };
    const providerAccess = { registryPractitioner: (c: unknown) => { seen.push(c); return { findUnique: async () => ({ id: 'pr1' }) }; } };
    const svc = Object.assign(Object.create(CredentialsService.prototype), { prisma: base, providerAccess }) as CredentialsService;
    await svc.assertCredentialsAllow(tx as never, { accountSub: 's1' }, new Date());
    expect(seen).toEqual([base]);
  });
});
