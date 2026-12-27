import { Logger } from '@nestjs/common';
import { grantAppliesTo, elevatingRolesOf, isElevatableRole } from '../auth/auth-public';
import {
  JIT_GRANT_OP, JIT_GRANT_PORT_NAME, MAX_JIT_READER_GRANTS, assertActiveJitGrantsQuery,
  type JitGrantReader, type JitGrantScope, type JitReaderGrant,
} from '../common/ports/jit-grant-port';
import type { PrismaService } from '../prisma/prisma.service';

/**
 * A0G-06 P1b, G1 design section 4: the owner-side (in-process) `JitGrantReader`. It reads the ACTIVE grants of ONE subject from the owner database and evaluates BOTH the scope rule
 * (`grantAppliesTo`) AND the use-time policy (`elevatingRolesOf`) on the SAME row, so an out-of-scope grant can never supply a seat or an audit id for a role another grant matched.
 * Read only: it never writes. A refusal of a row is logged owner-side as `CONTROL_CENTER_JIT_GRANT_REFUSED` with the grant id and rejection codes only (no reason text, no sub).
 * One `now` timestamp is shared by the query filter and the use-time evaluation. The answer carries grants as DATA; the consumer guard still decides.
 */
export class LocalJitGrantReader implements JitGrantReader {
  readonly mode = 'LOCAL' as const;
  private readonly logger = new Logger('ControlCenterBreakGlass');
  constructor(private readonly prisma: PrismaService) {}

  async activeGrantsFor(sub: string, scope: JitGrantScope): Promise<readonly JitReaderGrant[]> {
    const q = assertActiveJitGrantsQuery({ sub, scope });
    const now = new Date();
    const rows = await this.prisma.controlCenterJitGrant.findMany({
      where: { granteeSub: q.sub, status: 'ACTIVE', revokedAt: null, expiresAt: { gt: now } },
      // D4: deterministic order for the 20-row cap (shortest-lived first, id as the tie-break).
      orderBy: [{ expiresAt: 'asc' }, { id: 'asc' }],
      take: MAX_JIT_READER_GRANTS,
      select: {
        id: true, granteeSub: true, grantedBy: true, grantedRoles: true, reason: true,
        expiresAt: true, revokedAt: true, scopeProduct: true, scopeMarket: true, scopeVertical: true, scopeOrgId: true,
      },
    });
    const out: JitReaderGrant[] = [];
    for (const g of rows) {
      if (!grantAppliesTo(g, q.scope)) continue;
      const { roles: add, rejected } = elevatingRolesOf(g, now);
      if (rejected.length) this.logger.warn(JSON.stringify({ event: 'CONTROL_CENTER_JIT_GRANT_REFUSED', grantId: g.id, rejected }));
      const roles = [...new Set(add)].filter(isElevatableRole);
      if (!roles.length) continue;
      out.push({
        id: g.id, roles, grantedBy: g.grantedBy, expiresAt: g.expiresAt.toISOString(),
        scopeProduct: g.scopeProduct, scopeMarket: g.scopeMarket, scopeVertical: g.scopeVertical, scopeOrgId: g.scopeOrgId,
      });
    }
    return out;
  }
}

/** The port's own name and operation, re-exported for diagnostics that want to stay on the leaf contract. */
export const LOCAL_JIT_GRANT_PORT = { port: JIT_GRANT_PORT_NAME, op: JIT_GRANT_OP } as const;
