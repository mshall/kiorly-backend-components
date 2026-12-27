import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';
import { PlatformScopedLocalReadsAdapter } from './platform-model-reader';

// Real Nest DI (never `new PlatformScopedLocalReadsAdapter(...)`): a consumer lists the exported class in `providers`.
// 0.50.0 imported PrismaService with `import type`, so `design:paramtypes` held `Object` and Nest threw UnknownDependenciesException.
describe('PlatformScopedLocalReadsAdapter resolves through real Nest DI (0.50.1)', () => {
  it('design:paramtypes carries the real ZoneReads and PrismaService classes (no Object from a type-only import)', () => {
    expect(Reflect.getMetadata('design:paramtypes', PlatformScopedLocalReadsAdapter)).toEqual([ZoneReads, PrismaService]);
  });

  it('a module that lists the adapter as a provider compiles and boots, and onModuleInit binds the local IdentityRelationship reader', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    @Module({ providers: [ZoneReads, { provide: PrismaService, useValue: { identityRelationship: { findMany } } }, PlatformScopedLocalReadsAdapter] })
    class ConsumerModule {}
    const mod = await Test.createTestingModule({ imports: [ConsumerModule] }).compile();
    const reads = mod.get(ZoneReads);
    const adapter = mod.get(PlatformScopedLocalReadsAdapter);
    expect(adapter).toBeInstanceOf(PlatformScopedLocalReadsAdapter);
    expect(reads.local('IdentityRelationship')).toBeUndefined();
    await mod.init();
    expect(typeof reads.local('IdentityRelationship')?.findMany).toBe('function');
    await mod.close();
  });
});
