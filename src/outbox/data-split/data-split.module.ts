import { Global, Module } from '@nestjs/common';
import { CrossDbEvents } from './cross-db-events';
import { ReplicaService } from './replica';

/** Cross-database event transport and read replicas. Inert until something publishes or subscribes. DataClients itself lives in the global PrismaModule. */
@Global()
@Module({ providers: [CrossDbEvents, ReplicaService], exports: [CrossDbEvents, ReplicaService] })
export class DataSplitModule {}
