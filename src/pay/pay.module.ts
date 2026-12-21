import { Global, Module } from '@nestjs/common';
import { DevPayController } from './dev-pay.controller';
import { PayController } from './pay.controller';
import { PayConnectionService } from './pay-connection.service';
import { PayFinanceController, PayLinkPublicController } from './pay-finance.controller';
import { PayUnifiedService } from './pay-unified.service';
import { PayOpsController } from './pay-ops.controller';
import { PayReconcileService } from './pay-reconcile.service';
import { PayService } from './pay.service';
import { PayWebhookInboxService } from './pay-webhook-inbox.service';
import { PayPayoutService } from './pay-payouts.service';
import { PayMetricsService } from './pay-metrics.service';
import { PayMetricsScrapeController } from './pay-metrics-scrape.controller';
import { PayControlPlaneService } from './orchestration/pay-control-plane.service';
import { PayOrchestratorService } from './orchestration/pay-orchestrator.service';
import { PayProductApiController } from './orchestration/pay-product-api.controller';
import { PayControlPlaneController } from './orchestration/pay-control-plane.controller';
import { PayMoneyOpsController } from './pay-money-ops.controller';
import { PayControlCenterController } from './orchestration/pay-control-center.controller';
import { DevKiorlyPayController } from './orchestration/dev-kiorly-pay.controller';
import { ProvidersModule } from '../providers/providers-public';
import { PspConfigService } from './psp-config.service';
import { RefundDestinationController } from './refund-destination.controller';
import { RefundDestinationService } from './refund-destination.service';

@Global()
@Module({ imports: [ProvidersModule], controllers: [DevKiorlyPayController, PayProductApiController, PayControlPlaneController, PayMoneyOpsController, PayControlCenterController, PayController, DevPayController, RefundDestinationController, PayOpsController, PayMetricsScrapeController, PayFinanceController, PayLinkPublicController], providers: [PayMetricsService, PayPayoutService, PayControlPlaneService, PayOrchestratorService, PayWebhookInboxService, PayUnifiedService, PayConnectionService, PspConfigService, PayReconcileService, PayService, RefundDestinationService], exports: [PayPayoutService, PayControlPlaneService, PayOrchestratorService, PayWebhookInboxService, PayUnifiedService, PayService, PspConfigService, PayReconcileService, RefundDestinationService] })
export class PayModule {}
