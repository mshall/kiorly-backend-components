import { Global, Module } from '@nestjs/common';
import { DataClients } from './data-split/data-clients';
import { DataSplitModule } from './data-split/data-split.module';
import { PrismaService } from './prisma.service';
import { ZoneReads } from './zone-reads';

// DataClients: per-database clients behind the PrismaService seam. Default (DATA_SPLIT_ENABLED not "true"): all three names are the PrismaService instance.
// DataSplitModule (global, inert until used): cross-database events and read replicas; it needs OutboxService, which the global OutboxModule provides.
@Global()
// Built by a factory: the constructor takes optional test seams (config, loader) that Nest cannot inject.
@Module({ imports: [DataSplitModule], providers: [PrismaService, ZoneReads, { provide: DataClients, useFactory: (main: PrismaService) => new DataClients(main), inject: [PrismaService] }], exports: [PrismaService, DataClients, ZoneReads] })
export class PrismaModule {}
