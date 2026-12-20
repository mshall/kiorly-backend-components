import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { cfg } from '../common/config';
import { providerFollowupAutomationEnabled } from './provider-followup';
import { ProviderFollowupSchedulerService } from './provider-followup-scheduler.service';

const INSTANCE = `${process.pid}-${randomUUID().slice(0, 8)}`;

/**
 * R11-09 — Periodic automatic follow-up eligibility evaluation.
 * Same pattern as CMS publish / reporting jobs: setInterval, JOBS_ENABLED, feature flag.
 * Flag and JOBS_ENABLED both default such that this job does nothing unless explicitly enabled.
 */
@Injectable()
export class ControlCenterProviderFollowupJob implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('cc-provider-followup-job');
  private timer?: NodeJS.Timeout;

  constructor(private readonly scheduler: ProviderFollowupSchedulerService) {}

  onModuleInit() {
    if (!cfg().jobsEnabled || !providerFollowupAutomationEnabled()) return;
    this.timer = setInterval(
      () => void this.tick().catch((e) => this.log.warn(`follow-up tick failed: ${(e as Error).message}`)),
      60_000,
    );
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  tick(now = new Date()) {
    return this.scheduler.runDue(INSTANCE, now);
  }
}
