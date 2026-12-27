import 'reflect-metadata';
import { Inject, Injectable, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataClients } from './data-split/data-clients';
import { PRISMA_RAW, PrismaModule, resetPrismaModuleConfigurationForTests } from './prisma.module';
import { markPrismaServiceConstructed } from './prisma-construction';
import { PrismaService } from './prisma.service';
import { ZoneReads } from './zone-reads';

/** Booted Nest tests (no database) for the process-level `PrismaModule.configure`: ONE PrismaService and ONE ZoneReads however many modules import PrismaModule. */
const mkRaw = () => ({ onModuleInit: jest.fn(async () => undefined), onModuleDestroy: jest.fn(async () => undefined), $transaction: jest.fn(), tag: 'raw' });
const mkExt = () => ({ $transaction: jest.fn(), tag: 'extended' });

@Injectable() class ConsumerA { constructor(@Inject(PrismaService) readonly prisma: PrismaService, readonly zones: ZoneReads) {} }
@Injectable() class ConsumerB { constructor(@Inject(PrismaService) readonly prisma: PrismaService, readonly zones: ZoneReads) {} }
@Module({ imports: [PrismaModule], providers: [ConsumerA], exports: [ConsumerA] }) class ModA {}
@Module({ imports: [PrismaModule], providers: [ConsumerB], exports: [ConsumerB] }) class ModB {}

describe('PrismaModule.configure', () => {
  beforeEach(() => resetPrismaModuleConfigurationForTests());
  afterAll(() => resetPrismaModuleConfigurationForTests());

  it('no configure: unchanged. PrismaService is the real class instance, no PRISMA_RAW, providers and exports as before', async () => {
    const mod = await Test.createTestingModule({ imports: [ModA, ModB] }).overrideProvider(PrismaService).useValue({ $transaction: jest.fn(), tag: 'stub' }).compile();
    expect((mod.get(PrismaService) as any).tag).toBe('stub');
    expect(() => mod.get(PRISMA_RAW)).toThrow();
    expect(Reflect.getMetadata('providers', PrismaModule)).toHaveLength(3);
    expect(Reflect.getMetadata('providers', PrismaModule).slice(0, 2)).toEqual([PrismaService, ZoneReads]);
    expect(Reflect.getMetadata('exports', PrismaModule)).toEqual([PrismaService, DataClients, ZoneReads]);
    await mod.close();
  });

  it('configure applies the extension to the static module: extend(raw) behind the public token, DataClients holds it, lifecycle once on the raw instance', async () => {
    const ext = mkExt(); const raw = mkRaw(); const seen: unknown[] = [];
    PrismaModule.configure({ extend: (b) => { seen.push(b); return ext; } });
    const mod = await Test.createTestingModule({ imports: [ModA] }).overrideProvider(PRISMA_RAW).useValue(raw).compile();
    await mod.init();
    expect(seen).toEqual([raw]);
    expect((mod.get(PrismaService) as any).tag).toBe('extended');
    expect(mod.get(DataClients).platform).toBe(mod.get(PrismaService));
    expect(raw.onModuleInit).toHaveBeenCalledTimes(1);
    await mod.close();
    expect(raw.onModuleDestroy).toHaveBeenCalledTimes(1);
  });

  it('ONE PrismaService and ONE ZoneReads across two modules that both import PrismaModule (ZoneReads.has sees what another module provided)', async () => {
    PrismaModule.configure({ extend: () => mkExt() });
    const mod = await Test.createTestingModule({ imports: [ModA, ModB] }).overrideProvider(PRISMA_RAW).useValue(mkRaw()).compile();
    const a = mod.get(ConsumerA, { strict: false }); const b = mod.get(ConsumerB, { strict: false });
    expect(a.prisma).toBe(b.prisma); expect(a.prisma).toBe(mod.get(PrismaService)); expect((a.prisma as any).tag).toBe('extended');
    expect(a.zones).toBe(b.zones); expect(a.zones).toBe(mod.get(ZoneReads));
    const reader = { findMany: jest.fn() } as never;
    a.zones.provide('BookingIntent', reader);
    expect(b.zones.has('BookingIntent')).toBe(true);
    await mod.close();
  });

  it('double configure: the same extend function is idempotent, a different one throws, and the first stays in force', async () => {
    const first = jest.fn(() => mkExt()); const other = jest.fn(() => mkExt());
    PrismaModule.configure({ extend: first });
    expect(() => PrismaModule.configure({ extend: first })).not.toThrow();
    expect(() => PrismaModule.configure({ extend: other })).toThrow(/already configured with a different extend/);
    const mod = await Test.createTestingModule({ imports: [ModA] }).overrideProvider(PRISMA_RAW).useValue(mkRaw()).compile();
    expect(first).toHaveBeenCalledTimes(1); expect(other).not.toHaveBeenCalled();
    await mod.close();
  });

  it('configure validates its options', () => {
    expect(() => PrismaModule.configure(undefined as never)).toThrow(/must be a function/);
    expect(() => PrismaModule.configure({ extend: 1 as never })).toThrow(/must be a function/);
    expect(Reflect.getMetadata('providers', PrismaModule)).toHaveLength(3); // a refused call configures nothing
  });

  it('configure after a PrismaService was constructed throws and configures nothing (call order is part of the contract)', () => {
    markPrismaServiceConstructed();
    expect(() => PrismaModule.configure({ extend: () => mkExt() })).toThrow(/already constructed; call configure before/);
    expect(Reflect.getMetadata('providers', PrismaModule)).toHaveLength(3);
  });

  it('register is a deprecated alias: it configures and returns the static PrismaModule (one module class), repeat with the same extend is fine', async () => {
    const ext = mkExt(); const extend = () => ext;
    const m = PrismaModule.register({ extend });
    expect(m).toBe(PrismaModule);
    expect(PrismaModule.register({ extend })).toBe(PrismaModule);
    expect(() => PrismaModule.register({ extend: () => mkExt() })).toThrow(/different extend/);
    const mod = await Test.createTestingModule({ imports: [m, ModA, ModB] }).overrideProvider(PRISMA_RAW).useValue(mkRaw()).compile();
    expect(mod.get(ConsumerA, { strict: false }).prisma).toBe(mod.get(ConsumerB, { strict: false }).prisma);
    expect((mod.get(PrismaService) as any).tag).toBe('extended');
    await mod.close();
  });
});
