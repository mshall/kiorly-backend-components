import { Global, Module } from '@nestjs/common';
import { DataSplitModule } from './data-split/data-split.module';
import { OutboxService } from './outbox.service';

// DataSplitModule (global, inert until used) moved here from PrismaModule so prisma does not import outbox. It needs OutboxService (provided below) and the global PrismaModule's DataClients.
@Global()
@Module({ imports: [DataSplitModule], providers: [OutboxService], exports: [OutboxService] })
export class OutboxModule {}
