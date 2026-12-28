import 'reflect-metadata';
import { Inject, Injectable } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataClients } from './data-split/data-clients';
import { PRISMA_RAW, PrismaModule, resetPrismaModuleConfigurationForTests } from './prisma.module';
import { PrismaService } from './prisma.service';
import { ZoneReads } from './zone-reads';

/** Booted Nest tests (no database) for the DI seam of PrismaModule.register (P12-19 PR B, T14 backend-components side; the real-pool checks run in audit-extends.outbox-db.spec.ts). */
const mkRaw = () => ({ onModuleInit: jest.fn(async () => undefined), onModuleDestroy: jest.fn(async () => undefined), $transaction: jest.fn(), tag: 'raw' });
const mkExt = () => ({ $transaction: jest.fn(), tag: 'extended' });

@Injectable()
class Consumer { constructor(@Inject(PrismaService) readonly prisma: PrismaService, readonly clients: DataClients, readonly zones: ZoneReads) {} }

async function boot(extend: (b: any) => unknown, raw = mkRaw()) {
  const mod = await Test.createTestingModule({ imports: [PrismaModule.register({ extend })], providers: [Consumer] }).overrideProvider(PRISMA_RAW).useValue(raw).compile();
  return { mod, raw };
}

describe('PrismaModule.register (deprecated alias of configure; DI points 1, 2, 5 of plan section 5.2, booted)', () => {
  beforeEach(() => resetPrismaModuleConfigurationForTests());
  afterAll(() => resetPrismaModuleConfigurationForTests());
  it('the public PrismaService token resolves to the extended object, the class is not the one injected, consumers by class token get it', async () => {
    const ext = mkExt();
    const raw = mkRaw(); const { mod } = await boot(() => ext, raw);
    expect(mod.get(PrismaService)).not.toBe(raw); expect((mod.get(PrismaService) as any).tag).toBe('extended'); expect(mod.get(PrismaService).$transaction).toBe(ext.$transaction);
    expect(mod.get(Consumer).prisma).toBe(mod.get(PrismaService));
    expect(mod.get(PRISMA_RAW)).toBe(raw);
    await mod.close();
  });
  it('extend receives the real instance; DataClients (single mode) and ZoneReads are built and DataClients holds the EXTENDED client for all three names', async () => {
    const ext = mkExt(); const seen: unknown[] = [];
    const { mod, raw } = await boot((b) => { seen.push(b); return ext; });
    expect(seen).toEqual([raw]);
    const dc = mod.get(DataClients);
    expect(dc.mode).toBe('SINGLE');
    const pub = mod.get(PrismaService); // the hook-hiding view of the extended client
    expect(dc.marketplace).toBe(pub); expect(dc.provider).toBe(pub); expect(dc.platform).toBe(pub); expect((dc.marketplace as any).tag).toBe('extended');
    expect(mod.get(ZoneReads)).toBeInstanceOf(ZoneReads);
    expect(mod.get(Consumer).clients).toBe(dc);
    await mod.close();
  });
  it('lifecycle stays on the REAL instance: onModuleInit runs once at init, onModuleDestroy once at close; hooks that the extended object also exposes (the real `$extends` object does) are hidden and never called', async () => {
    const ext: any = mkExt(); ext.onModuleInit = jest.fn(); ext.onModuleDestroy = jest.fn(); // like the real Prisma $extends object, which forwards the hooks
    const { mod, raw } = await boot(() => ext);
    await mod.init();
    expect(raw.onModuleInit).toHaveBeenCalledTimes(1);
    expect(raw.onModuleDestroy).not.toHaveBeenCalled();
    await mod.close();
    expect(raw.onModuleDestroy).toHaveBeenCalledTimes(1);
    expect(ext.onModuleInit).not.toHaveBeenCalled(); expect(ext.onModuleDestroy).not.toHaveBeenCalled(); // hidden from Nest; measured on the real client in audit-extends.outbox-db.spec.ts
  });
  it('the module is global: a module that imports nothing from it still receives PrismaService', async () => {
    const ext = mkExt();
    @Injectable() class Other { constructor(@Inject(PrismaService) readonly p: PrismaService) {} }
    const mod = await Test.createTestingModule({ imports: [PrismaModule.register({ extend: () => ext })], providers: [Other] }).overrideProvider(PRISMA_RAW).useValue(mkRaw()).compile();
    expect((mod.get(Other).p as any).tag).toBe('extended');
    await mod.close();
  });
  it('mode off shape: extend returning the raw instance itself still runs the hooks once, not twice', async () => {
    const { mod, raw } = await boot((b) => b);
    expect(mod.get(PrismaService)).not.toBe(raw); // a hook-hiding view of the same client
    await mod.init(); await mod.close();
    expect(raw.onModuleInit).toHaveBeenCalledTimes(1); expect(raw.onModuleDestroy).toHaveBeenCalledTimes(1);
  });
  it('fails loudly at compile: extend must be a function and must return a client with $transaction', async () => {
    expect(() => PrismaModule.register({ extend: undefined as never })).toThrow(/must be a function/);
    resetPrismaModuleConfigurationForTests();
    await expect(boot(() => undefined)).rejects.toThrow(/must return a Prisma client/);
    resetPrismaModuleConfigurationForTests();
    await expect(boot(() => ({}))).rejects.toThrow(/must return a Prisma client/);
  });
  it('the static PrismaModule is unchanged: same providers and exports as before, and it does not know PRISMA_RAW', () => {
    expect(Reflect.getMetadata('providers', PrismaModule).slice(0, 2)).toEqual([PrismaService, ZoneReads]);
    expect(Reflect.getMetadata('exports', PrismaModule)).toEqual([PrismaService, DataClients, ZoneReads]);
    expect(Reflect.getMetadata('__module:global__', PrismaModule)).toBe(true);
  });
});
