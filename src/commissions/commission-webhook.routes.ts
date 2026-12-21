import { Inject, Injectable, Logger } from '@nestjs/common';
import { WebhookRouteRegistry } from '../common/ports/webhook-routes';
import { GROWTH_REVENUE, type GrowthRevenuePort } from '../common/ports/growth-revenue.port';
import { PrismaService } from '../prisma/prisma.service';
import { CommissionClaimsService } from './commission-claims.service';

/** Commission charge facts from the Clinic (COM-1, reporting only, KX-09 §06). Revenue facts reach growth through the GROWTH_REVENUE port. */
@Injectable()
export class CommissionWebhookRoutes {
  private readonly log = new Logger('webhooks');
  constructor(registry: WebhookRouteRegistry, prisma: PrismaService, commissionClaims: CommissionClaimsService, @Inject(GROWTH_REVENUE) revenue: GrowthRevenuePort) {
    registry.on('COMMISSION_CHARGE_STATUS_CHANGED', async (env) => // COM-1 (additive): confirmation, dispute and waiver of a charge; mirrored into the commission claim ledger only
      (await commissionClaims.applyEvent(env.type, env.data ?? {}, { tenantId: env.tenantId, occurredAt: env.occurredAt })) === 'IGNORED' ? 'IGNORED' : 'APPLIED');
    registry.on(['COMMISSION_CHARGE_CREATED', 'COMMISSION_CHARGE_REVERSED'], async (env) => { // reporting only: Kiorly decides attendance/commission (KX-09 §06)
      const data = env.data ?? {};
      await prisma.auditLog.create({ data: { actor: 'kiorly', action: `finance.${env.type.toLowerCase()}`, resource: 'Appointment', resourceId: env.aggregateId, metadata: data as any } });
      await commissionClaims.applyEvent(env.type, data, { tenantId: env.tenantId, occurredAt: env.occurredAt }).catch((e) => this.log.warn(`commission claim not recorded: ${(e as Error).message}`)); // COM-1
      await revenue.recordFromEvent(env.type, data, env.occurredAt); // GRW-P1-J: Kiorly revenue facts (charges only, never booking value)
      return 'APPLIED';
    });
  }
}
