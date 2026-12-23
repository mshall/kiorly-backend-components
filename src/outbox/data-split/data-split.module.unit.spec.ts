import 'reflect-metadata';
import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { OutboxModule } from '../outbox.module';
import { OutboxService } from '../outbox.service';
import { DataClients } from '../../prisma/data-split/data-clients';
import { PrismaModule } from '../../prisma/prisma.module';
import { PrismaService } from '../../prisma/prisma.service';
import { CrossDbEvents } from './cross-db-events';
import { DataSplitModule } from './data-split.module';
import { ReplicaService } from './replica';

// Stand-in for the global PrismaModule: same tokens (PrismaService, DataClients), no database.
@Global()
@Module({ providers: [{ provide: PrismaService, useValue: {} }, { provide: DataClients, useValue: { mode: 'SINGLE' } }], exports: [PrismaService, DataClients] })
class FakePrismaModule {}

const imports = (m: unknown): unknown[] => Reflect.getMetadata('imports', m as object) ?? [];

describe('DataSplitModule wiring after the layer fix (prisma must not import outbox)', () => {
  it('PrismaModule no longer imports DataSplitModule; OutboxModule does (same providers, still global)', () => {
    expect(imports(PrismaModule)).not.toContain(DataSplitModule);
    expect(imports(OutboxModule)).toContain(DataSplitModule);
    expect(Reflect.getMetadata('__module:global__', DataSplitModule)).toBe(true);
    expect(Reflect.getMetadata('providers', DataSplitModule)).toEqual([CrossDbEvents, ReplicaService]);
    expect(Reflect.getMetadata('exports', DataSplitModule)).toEqual([CrossDbEvents, ReplicaService]);
  });

  it('the real OutboxModule compiles with the Prisma tokens and provides OutboxService, CrossDbEvents and ReplicaService (DI unchanged)', async () => {
    const mod = await Test.createTestingModule({ imports: [FakePrismaModule, OutboxModule] }).compile();
    expect(mod.get(OutboxService)).toBeInstanceOf(OutboxService);
    const events = mod.get(CrossDbEvents);
    expect(events).toBeInstanceOf(CrossDbEvents);
    expect(mod.get(ReplicaService)).toBeInstanceOf(ReplicaService);
    // SINGLE mode (default): the relay stays inert, the existing OutboxService loop delivers
    expect((events as unknown as { clients: { mode: string } }).clients.mode).toBe('SINGLE');
    await mod.close();
  });
});
