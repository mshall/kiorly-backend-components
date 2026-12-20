import { Module } from '@nestjs/common';
import { ReferenceCatalogueAdminController } from './reference-catalogue.controller';
import { ReferenceFeedController } from './reference-feed.controller';
import { ReferenceCatalogueService } from './reference-catalogue.service';
import { ReferenceFeedGuard } from './reference-feed.guard';
import { ProductKeyGuard } from '../control-plane/control-plane-public';
import { ReferenceImportService } from './reference-import.service';

@Module({ controllers: [ReferenceCatalogueAdminController, ReferenceFeedController], providers: [ReferenceCatalogueService, ReferenceImportService, ReferenceFeedGuard, ProductKeyGuard] })
export class ReferenceCatalogueModule {}
