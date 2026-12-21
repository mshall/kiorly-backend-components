/**
 * Marketplace PAM access end helpers (offboard / seat reassign).
 * Pure (no Nest) so unit tests run without loading @nestjs/common ESM.
 * Cognito refresh revoke stays EXTERNAL on Passport.
 */

export type AccessEndResult = {
  sessionsRevoked: number;
  jitRevoked: number;
  jitGrantIds?: string[];
};

export type JitRevokeDelegate = {
  findMany: (args: unknown) => Promise<Array<{ id: string }>>;
  updateMany: (args: unknown) => Promise<{ count: number }>;
};

/** Fail-closed session revoke + best-effort JIT revoke for one Passport sub. */
export async function endMarketplaceAccess(
  passportSub: string | null | undefined,
  deps: {
    revokeSessions: (sub: string) => Promise<{ count: number }>;
    revokeJit: (sub: string) => Promise<{ revoked: number; grantIds?: string[] }>;
  },
): Promise<AccessEndResult> {
  if (!passportSub) return { sessionsRevoked: 0, jitRevoked: 0 };
  const sessionResult = await deps.revokeSessions(passportSub);
  const jit = await deps.revokeJit(passportSub);
  return {
    sessionsRevoked: sessionResult.count,
    jitRevoked: jit.revoked,
    ...(jit.grantIds?.length ? { jitGrantIds: jit.grantIds } : {}),
  };
}

/** Seat reassign: revoke the previous holder only when the Passport sub actually changes. */
export function shouldRevokePreviousHolder(
  previousSub: string | null | undefined,
  nextSub: string | null | undefined,
): previousSub is string {
  return !!previousSub && previousSub !== nextSub;
}

/**
 * Bulk-revoke active ControlCenterJitGrant rows using **main** schema fields only
 * (`revokedAt` / `revokedBy`). No-ops when the Prisma delegate is missing.
 */
export async function revokeActiveJitGrantsForSub(
  delegate: JitRevokeDelegate | null | undefined,
  auditCreate: (data: { actor: string; action: string; resource: string; resourceId: string; metadata: object }) => Promise<unknown>,
  actorSub: string,
  granteeSub: string,
  reason: string,
): Promise<{ revoked: number; grantIds: string[] }> {
  if (!delegate || !granteeSub) return { revoked: 0, grantIds: [] };
  const now = new Date();
  const active = await delegate.findMany({
    where: { granteeSub, revokedAt: null, expiresAt: { gt: now } },
    select: { id: true },
    take: 100,
  });
  if (!active.length) return { revoked: 0, grantIds: [] };
  const grantIds = active.map((r) => r.id);
  await delegate.updateMany({
    where: { id: { in: grantIds }, revokedAt: null },
    data: { revokedAt: now, revokedBy: actorSub },
  });
  await auditCreate({
    actor: actorSub,
    action: 'internal.jit_revoked_bulk',
    resource: 'control-center',
    resourceId: granteeSub,
    metadata: { granteeSub, reason: reason.slice(0, 300), grantIds, count: grantIds.length },
  });
  return { revoked: grantIds.length, grantIds };
}
