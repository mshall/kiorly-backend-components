import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { cfg } from '../common/config';
import { reportingEnabled } from './control-center-reporting';
import { ControlCenterReportingService } from './control-center-reporting.service';

/** Automatic scheduled report generation (CLOSE-026). Manual `run-due` remains for ops recovery. */
@Injectable()
export class ControlCenterReportingJob implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('cc-reporting-job');
  private timer?: NodeJS.Timeout;

  constructor(private readonly reporting: ControlCenterReportingService) {}

  onModuleInit() {
    if (!cfg().jobsEnabled || !reportingEnabled()) return;
    this.timer = setInterval(
      () => void this.tick().catch((e) => this.log.warn(`schedule tick failed: ${(e as Error).message}`)),
      60_000,
    );
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  tick(now = new Date()) {
    return this.reporting.runDueSchedules(now);
  }
}