import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { cfg } from '../common/config';
import { cmsPublishEnabled } from './control-center-cms-publish';
import { ControlCenterCmsPublishService } from './control-center-cms-publish.service';

const INSTANCE = `${process.pid}-${randomUUID().slice(0, 8)}`;

/** Automatic CMS scheduled publish pipeline (CLOSE-024). Manual publish API remains for operators. */
@Injectable()
export class ControlCenterCmsPublishJob implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('cc-cms-publish-job');
  private timer?: NodeJS.Timeout;

  constructor(private readonly cms: ControlCenterCmsPublishService) {}

  onModuleInit() {
    if (!cfg().jobsEnabled || !cmsPublishEnabled()) return;
    this.timer = setInterval(
      () => void this.tick().catch((e) => this.log.warn(`cms publish tick failed: ${(e as Error).message}`)),
      60_000,
    );
    this.timer.unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  tick(now = new Date()) {
    return this.cms.runDueScheduledPublishes(INSTANCE, now);
  }
}