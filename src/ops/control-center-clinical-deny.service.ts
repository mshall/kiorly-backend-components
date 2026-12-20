import { Injectable } from '@nestjs/common';
import { AuthUser } from '../common/auth';
import { PrismaService } from '../prisma/prisma.service';
import {
  CLINICAL_ADMIN_READ_KINDS,
  denyUnrestrictedClinicalAdminRead,
  type ClinicalAdminReadKind,
} from './control-center-clinical-deny';

/**
 * Service-layer clinical deny for Control Center (Scenario H / MP-P0-07).
 * Always denies unrestricted clinical reads — never returns chart content.
 */
@Injectable()
export class ControlCenterClinicalDenyService {
  constructor(private readonly prisma: PrismaService) {}

  private audit(u: AuthUser, kind: string, resourceId: string | null) {
    return this.prisma.auditLog.create({
      data: {
        actor: u.sub,
        action: 'internal.clinical_deny',
        resource: 'control-center-clinical',
        resourceId: resourceId ?? undefined,
        metadata: { kind, denied: true, codeHint: 'SCENARIO_H' },
      },
    });
  }

  /**
   * Explicit denial path for a clinical record kind.
   * Audits the attempt (no PHI — kind + opaque id only) then throws 403.
   */
  async denyRead(
    u: AuthUser,
    kind: ClinicalAdminReadKind | string,
    resourceId: string | null,
    purpose?: string | null,
  ): Promise<never> {
    const k = String(kind).trim().toLowerCase();
    await this.audit(u, k, resourceId).catch(() => undefined);
    return denyUnrestrictedClinicalAdminRead({
      roles: u.roles,
      purpose,
      kind: k,
      hideUnknown: !(CLINICAL_ADMIN_READ_KINDS as readonly string[]).includes(k),
    });
  }
}
