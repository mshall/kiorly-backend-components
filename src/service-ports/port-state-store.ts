import { Injectable } from '@nestjs/common';
import { Prisma } from '@kiorly/prisma-client';
import { PrismaService } from '../prisma/prisma.service';

/**
 * Replay protection and idempotency state of the callee (the "inbox"): nonces seen, and the stored result per idempotency key.
 * `claim` is atomic: exactly one caller wins a key. Memory store for tests and single-process use; the Prisma store uses the existing KvState table
 * (no schema change), so two instances of a service share it.
 */
export interface StoredResult { bodyHash: string; status: number; body: unknown }
export type ResultSlot = { state: 'IN_FLIGHT'; bodyHash: string } | ({ state: 'DONE' } & StoredResult);
export abstract class PortStateStore {
  /** true when the key was free and is now claimed for ttlMs; false when somebody already holds it */
  abstract claim(key: string, ttlMs: number, value: ResultSlot): Promise<boolean>;
  abstract read(key: string): Promise<ResultSlot | undefined>;
  abstract write(key: string, value: ResultSlot, ttlMs: number): Promise<void>;
  abstract release(key: string): Promise<void>;
}

@Injectable()
export class MemoryPortStateStore extends PortStateStore {
  private readonly m = new Map<string, { exp: number; v: ResultSlot }>();
  constructor(private readonly now: () => number = Date.now) { super(); }
  private live(key: string) { const e = this.m.get(key); if (e && e.exp <= this.now()) { this.m.delete(key); return undefined; } return e; }
  async claim(key: string, ttlMs: number, value: ResultSlot) { if (this.live(key)) return false; this.m.set(key, { exp: this.now() + ttlMs, v: value }); return true; }
  async read(key: string) { return this.live(key)?.v; }
  async write(key: string, value: ResultSlot, ttlMs: number) { this.m.set(key, { exp: this.now() + ttlMs, v: value }); }
  async release(key: string) { this.m.delete(key); }
}

@Injectable()
export class KvPortStateStore extends PortStateStore {
  private now: () => number = Date.now;
  constructor(private readonly prisma: PrismaService) { super(); }
  private static k = (key: string) => `svcport:${key}`;
  private pack(v: ResultSlot, ttlMs: number) { return { exp: this.now() + ttlMs, v } as unknown as Prisma.InputJsonValue; }
  async claim(key: string, ttlMs: number, value: ResultSlot): Promise<boolean> {
    try { await this.prisma.kvState.create({ data: { key: KvPortStateStore.k(key), value: this.pack(value, ttlMs) } }); return true; }
    catch (e) {
      if (!(e instanceof Prisma.PrismaClientKnownRequestError) || e.code !== 'P2002') throw e;
      const row = await this.prisma.kvState.findUnique({ where: { key: KvPortStateStore.k(key) } });
      const exp = (row?.value as { exp?: number } | undefined)?.exp ?? 0;
      if (exp > this.now()) return false;
      // expired: take it over only if nobody else did in between (compare-and-set on updatedAt)
      const r = await this.prisma.kvState.updateMany({ where: { key: KvPortStateStore.k(key), updatedAt: row!.updatedAt }, data: { value: this.pack(value, ttlMs) } });
      return r.count === 1;
    }
  }
  async read(key: string) {
    const row = await this.prisma.kvState.findUnique({ where: { key: KvPortStateStore.k(key) } });
    const v = row?.value as { exp?: number; v?: ResultSlot } | undefined;
    return v && (v.exp ?? 0) > this.now() ? v.v : undefined;
  }
  async write(key: string, value: ResultSlot, ttlMs: number) {
    await this.prisma.kvState.upsert({ where: { key: KvPortStateStore.k(key) }, create: { key: KvPortStateStore.k(key), value: this.pack(value, ttlMs) }, update: { value: this.pack(value, ttlMs) } });
  }
  async release(key: string) { await this.prisma.kvState.deleteMany({ where: { key: KvPortStateStore.k(key) } }); }
}
