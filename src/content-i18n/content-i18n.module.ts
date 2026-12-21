import { Global, Module } from '@nestjs/common';
import { ContentI18nController } from './content-i18n.controller';
import { ContentI18nService } from './content-i18n.service';

/** Global so the engagement queue, the comms hub and the reference catalogue inject ContentI18nService through the public barrel without module import cycles. */
@Global()
@Module({ controllers: [ContentI18nController], providers: [ContentI18nService], exports: [ContentI18nService] })
export class ContentI18nModule {}
