import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { Global, Module } from '@nestjs/common';
import { PATIENT_CONFLICT_COUNT } from '../common/ports/patient-conflict-count.port';
import { IdentityQueuesService } from '../organization-registry/identity-queues.service';
import { PrismaService } from '../prisma/prisma.service';
import { EmpiConflictCountModule, EmpiOpenProposalCount } from './empi-conflict-count';

/** Q-031: the identity queues view no longer reaches the EMPI table; the owner side answers the count through a port. */

const SUPER = { sub: 'a', roles: ['super_admin'] } as never;
const OTHER = { sub: 'b', roles: ['ops_admin'] } as never;
const queues = (count?: { openProposalCount: () => Promise<number> }) => {
  const prisma = { $queryRaw: jest.fn(async () => { throw new Error('identity queues must not run raw SQL'); }) } as never;
  return new IdentityQueuesService(prisma, count);
};
const patientConflicts = (s: IdentityQueuesService, u: never) => (s as unknown as { patientConflicts(u: never): Promise<number | null> }).patientConflicts(u);

describe('Q-031 patient conflict count port', () => {
  it('identity queues reads the count through the port and runs no raw SQL itself', async () => {
    const s = queues({ openProposalCount: async () => 7 });
    await expect(patientConflicts(s, SUPER)).resolves.toBe(7);
  });

  it('is null for a caller that is not super_admin, and the port is not asked', async () => {
    const openProposalCount = jest.fn(async () => 7);
    await expect(patientConflicts(queues({ openProposalCount }), OTHER)).resolves.toBeNull();
    expect(openProposalCount).not.toHaveBeenCalled();
  });

  it('is null (not 0, not an error) when EMPI is not mounted and nothing binds the token', async () => {
    await expect(patientConflicts(queues(undefined), SUPER)).resolves.toBeNull();
  });

  it('the owner op counts PROPOSED proposals only, coerces bigint and treats no row as 0', async () => {
    const calls: string[] = [];
    const db = (rows: unknown[]) => ({ $queryRaw: async (q: TemplateStringsArray) => { calls.push(q.join('?')); return rows; } }) as unknown as PrismaService;
    await expect(new EmpiOpenProposalCount(db([{ n: 3n }])).openProposalCount()).resolves.toBe(3);
    await expect(new EmpiOpenProposalCount(db([{ n: 4 }])).openProposalCount()).resolves.toBe(4);
    await expect(new EmpiOpenProposalCount(db([])).openProposalCount()).resolves.toBe(0);
    expect(calls[0]).toContain(`"status" = 'PROPOSED'`);
    expect(calls[0]).toContain('"EmpiMergeProposal"');
  });

  it('the module binds the token globally to the owner service, so a consumer that does not import EMPI still receives it', async () => {
    const db = { $queryRaw: async () => [{ n: 2n }] };
    @Global() @Module({ providers: [{ provide: PrismaService, useValue: db }], exports: [PrismaService] })
    class PrismaStub {}
    @Module({ imports: [EmpiConflictCountModule] })
    class Anchor {}
    @Module({ providers: [{ provide: 'CONSUMER', inject: [{ token: PATIENT_CONFLICT_COUNT, optional: true }], useFactory: (p: unknown) => p }] })
    class Consumer {}
    const mod = await Test.createTestingModule({ imports: [PrismaStub, Anchor, Consumer] }).compile();
    const port = mod.get<{ openProposalCount(): Promise<number> }>('CONSUMER', { strict: false });
    await expect(port.openProposalCount()).resolves.toBe(2);
  });

  it('without the module the token is unbound', async () => {
    @Module({ providers: [{ provide: 'CONSUMER', inject: [{ token: PATIENT_CONFLICT_COUNT, optional: true }], useFactory: (p: unknown) => p ?? null }] })
    class Consumer {}
    const mod = await Test.createTestingModule({ imports: [Consumer] }).compile();
    expect(mod.get('CONSUMER', { strict: false })).toBeNull();
  });
});
