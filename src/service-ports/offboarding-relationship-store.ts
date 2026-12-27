import type { PrismaService } from '../prisma/prisma.service';
import type { OffboardingRevokeAnswer, OffboardingRevokeInput } from './offboarding-revoke-contract';

type UpdateManyDelegate = Pick<PrismaService, 'identityRelationship'>;

/** Fixed owner predicate of an offboarding relationship revocation (M4): the caller supplies subject pairs, target scope and the clock instant, nothing else. */
export async function revokeOffboardingRelationships(prisma: UpdateManyDelegate, input: OffboardingRevokeInput): Promise<OffboardingRevokeAnswer> {
  const r = await prisma.identityRelationship.updateMany({
    where: {
      OR: input.subjectPairs.map((s) => ({ sourceKind: s.sourceKind, sourceId: s.sourceId })),
      targetId: { in: input.targetIds },
      status: { in: ['ACTIVE', 'SUSPENDED', 'PENDING_COUNTERPARTY', 'UNDER_VERIFICATION'] },
      type: { in: ['EMPLOYED_BY', 'WORKS_AT', 'MEMBER_OF', 'CONTRACTS_WITH', 'DELEGATED_ACCESS'] },
    },
    data: { status: 'REVOKED', validTo: new Date(input.nowIso), reason: 'OFFBOARDED' },
  });
  return { count: r.count };
}
