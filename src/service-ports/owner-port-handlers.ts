import { Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { MARKETPLACE_OWNED_ACCESS, MARKETPLACE_OWNED_READS, PROVIDER_OWNED_ACCESS, PROVIDER_OWNED_READS, READ_OPS } from '../common/ports/owner-reads.port';
import { SVC, type ServiceKey } from '../common/ports/service-handles';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';
import { PortError, type PortName } from './port-contract';
import { isPortServed } from './port-config';
import { PortRegistry } from './port-registry';
import { ACCESS_OPS, OWNED_DELEGATES, OWNER_TOKEN_PORTS, SERVICE_HANDLE_EXPOSURE, ZONE_READ_OWNER, isReadOp, isZoneReadOpAllowed, zoneSlug, type OwnerTokenPortSpec, type OwnerZone } from './owner-port-catalogue';
import { decodeWire, encodeWire } from './port-wire-codec';
import { PLATFORM_ZONE_READ_POLICY, projectPlatformRow, runScopedPlatformRead, sanitizePlatformZoneRead } from './platform-zone-read-policy';
import { rawPlatformModelFindMany } from './platform-model-reader';
import { DASHBOARD_READ_ERROR, DashboardReadInputError, runDashboardQueryOnPrisma } from '../common/ports/dashboard-read-port';

const TOKENS = { PROVIDER: { reads: PROVIDER_OWNED_READS, access: PROVIDER_OWNED_ACCESS }, MARKETPLACE: { reads: MARKETPLACE_OWNED_READS, access: MARKETPLACE_OWNED_ACCESS } } as const;
const str = (v: unknown, f: string) => { if (typeof v !== 'string' || !v) throw new PortError(400, 'INVALID_INPUT', `${f} is required`); return v; };
const argsOf = (v: unknown) => { if (v !== undefined && (v === null || typeof v !== 'object' || Array.isArray(v))) throw new PortError(400, 'INVALID_INPUT', 'args must be an object'); return decodeWire(v); };
/** A dashboardRead query crosses JSON: restore its tagged Dates, but never rebuild a Date that already is one (in-process callers) and never loosen the strict ISO-string refusal. */
const dashboardQueryOf = (v: unknown): unknown => (v !== null && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, x instanceof Date ? x : decodeWire(x)])) : v);
const refuse = (what: string) => new PortError(403, 'OP_NOT_ALLOWED', what);

/** A Prisma error the caller must see as a definitive answer: the owner's own 4xx, not a 500 that the transport would retry. */
export function prismaToPortError(e: unknown): unknown {
  const code = (e as { code?: unknown })?.code;
  if (code === 'P2025') return new PortError(404, 'RECORD_NOT_FOUND');
  if (code === 'P2002') return new PortError(409, 'UNIQUE_VIOLATION');
  return e;
}

/**
 * Callee side of the owner ports (the guarded internal operations): answers ONLY for a port whose SERVE flag is on, and ONLY through the owner's in-process
 * binding (ZoneReads local reader, the owner read views, the owner access accessors, an exposed SVC handle), never through a free-form Prisma call. Table,
 * operation and method are allow-listed from the same constants the in-process ports use; anything else is a 403 (OP_NOT_ALLOWED). Signature, timestamp skew,
 * nonce replay and idempotency are enforced by PortServerController before a handler runs.
 */
@Injectable()
export class OwnerPortHandlers implements OnModuleInit {
  constructor(private readonly registry: PortRegistry, private readonly moduleRef: ModuleRef, @Optional() private readonly zoneReads?: ZoneReads) {}
  private resolve<T>(token: symbol | string): T {
    const v = this.moduleRef.get<T>(token, { strict: false });
    if (!v) throw new PortError(503, 'OWNER_BINDING_UNAVAILABLE');
    return v;
  }
  private guard<T>(fn: () => Promise<T>): Promise<T> { return fn().catch((e) => { throw prismaToPortError(e); }); }

  onModuleInit() {
    for (const zone of ['PROVIDER', 'MARKETPLACE', 'PLATFORM'] as OwnerZone[]) {
      const z = zoneSlug(zone);
      const reads = `owner-read-${z}` as PortName, writes = `owner-write-${z}` as PortName, handles = `service-handle-${z}` as PortName;
      if (isPortServed(reads)) {
        this.registry.register(reads, 'zoneRead', (i) => this.guard(async () => {
          const model = str(i?.model, 'model') as keyof typeof ZONE_READ_OWNER, op = str(i?.op, 'op');
          if (ZONE_READ_OWNER[model] !== zone) throw refuse(`${String(model)} is not read through this port`);
          if (!isZoneReadOpAllowed(String(model), op)) throw refuse(`${op} is not a read operation of ${String(model)}`);
          if (zone === 'PLATFORM' && PLATFORM_ZONE_READ_POLICY[String(model)]?.scoped) {
            // AH-C2 P12-13b: scoped policy read runs directly on the raw delegate (never through the policy-wrapped local reader, which would sanitise twice)
            let prisma: PrismaService | undefined;
            try { prisma = this.moduleRef.get(PrismaService, { strict: false }); } catch { prisma = undefined; } // Nest throws UnknownElementException when unbound
            if (!prisma) throw new PortError(503, 'OWNER_BINDING_UNAVAILABLE');
            const rows = await runScopedPlatformRead((a) => rawPlatformModelFindMany(prisma, String(model), a), String(model), op, argsOf(i.args), i?.scope);
            return encodeWire(rows);
          }
          const reader = this.zoneReads?.local(model) as unknown as Record<string, (a?: unknown) => Promise<unknown>> | undefined;
          if (!reader) throw new PortError(503, 'ZONE_READ_UNAVAILABLE');
          if (zone === 'PLATFORM') {
            // AH-C2 P12-10: a PLATFORM model is read only through its owner policy: fresh Prisma args from the allow-list (never the caller's), a default and capped select, and a projection of the answer
            const { args } = sanitizePlatformZoneRead(String(model), op, argsOf(i.args));
            return encodeWire(projectPlatformRow(String(model), await reader[op](args)));
          }
          return encodeWire(await reader[op](argsOf(i.args)));
        }));
        if (zone === 'PLATFORM') {
          this.registry.register(reads, 'dashboardRead', (i) => this.guard(async () => encodeWire(await this.runDashboardRead(i))));
          continue; // PLATFORM is read-only through ZoneReads and dashboardRead: no owned delegates, no access, no write or handle port
        }
        this.registry.register(reads, 'ownedRead', (i) => this.guard(async () => {
          const delegate = str(i?.delegate, 'delegate'), op = str(i?.op, 'op');
          if (!OWNED_DELEGATES[zone].includes(delegate) || !(READ_OPS as readonly string[]).includes(op)) throw refuse(`${delegate}.${op}`);
          const view = this.resolve<Record<string, Record<string, (a?: unknown) => Promise<unknown>>>>(TOKENS[zone].reads);
          return encodeWire(await view[delegate][op](argsOf(i.args)));
        }));
        this.registry.register(reads, 'accessRead', (i) => this.guard(async () => encodeWire(await this.access(zone, i, false))));
      }
      if (zone === 'PLATFORM') continue; // read-only zone: no write and no handle port exists for it
      if (isPortServed(writes)) this.registry.register(writes, 'accessWrite', (i) => this.guard(async () => encodeWire(await this.access(zone, i, true))));
      if (isPortServed(handles)) {
        for (const [op, kind] of [['read', 'read'], ['command', 'command']] as const) {
          this.registry.register(handles, op, (i) => this.guard(async () => {
            const key = str(i?.key, 'key'), method = str(i?.method, 'method');
            const ex = SERVICE_HANDLE_EXPOSURE[key];
            if (!ex || ex.zone !== zone || !ex[kind].includes(method)) throw refuse(`${key}.${method}`);
            if (!Array.isArray(i.args)) throw new PortError(400, 'INVALID_INPUT', 'args must be an array');
            const target = this.resolve<Record<string, (...a: unknown[]) => Promise<unknown>>>(ex.token ?? SVC[key as ServiceKey]);
            const args = decodeWire(i.args) as unknown[];
            // an owner method that takes the caller's transaction first (catalogue `tx`): it runs in the OWNER's own transaction on the owner's database
            const out = ex.tx?.includes(method)
              ? await this.moduleRef.get(PrismaService, { strict: false }).$transaction((tx: unknown) => target[method](tx, ...args), { timeout: 30_000, maxWait: 10_000 })
              : await target[method](...args);
            return encodeWire(out === undefined ? null : out); // a void method (assertBookingOpen, replyFor, upload, anonymizeFor ...) answers null: the client rejects an absent result
          }));
        }
      }
    }
    // DS-5c single-token owner ports: served only when their own SERVE flag is on; each answers only its token's operations.
    for (const [port, spec] of Object.entries(OWNER_TOKEN_PORTS) as Array<[keyof typeof OWNER_TOKEN_PORTS, OwnerTokenPortSpec]>) {
      if (!isPortServed(port as PortName)) continue;
      this.registerTokenPort(port as PortName, spec);
    }
  }

  private async runDashboardRead(i: unknown): Promise<unknown> {
    let prisma: PrismaService | undefined;
    try { prisma = this.moduleRef.get(PrismaService, { strict: false }); } catch { prisma = undefined; }
    if (!prisma) throw new PortError(503, 'OWNER_BINDING_UNAVAILABLE');
    try {
      return await runDashboardQueryOnPrisma(prisma, dashboardQueryOf(i));
    } catch (e) {
      if (e instanceof DashboardReadInputError) throw new PortError(400, DASHBOARD_READ_ERROR.BAD_INPUT, 'Dashboard read query is invalid');
      throw new PortError(503, DASHBOARD_READ_ERROR.UNAVAILABLE, 'Dashboard read source is unavailable');
    }
  }

  private registerTokenPort(port: PortName, spec: OwnerTokenPortSpec) {
    if (spec.kind === 'read') {
      for (const op of READ_OPS) this.registry.register(port, op, (i) => this.guard(async () => {
        const view = this.resolve<Record<string, ((a?: unknown) => Promise<unknown>) | undefined>>(spec.token);
        const read = view[op];
        if (typeof read !== 'function') throw new PortError(503, 'OWNER_BINDING_UNAVAILABLE');
        return encodeWire(await read(argsOf(i.args)));
      }));
      return;
    }
    if (spec.kind === 'tx') {
      // The owner binding takes (tx, args). No transaction crosses the wire: the owner passes `undefined` and its own client executes the statement.
      for (const op of ['count', 'updateMany'] as const) this.registry.register(port, op, (i) => this.guard(async () => {
        const binding = this.resolve<Record<string, ((tx: undefined, a?: unknown) => Promise<unknown>) | undefined>>(spec.token);
        const fn = binding[op];
        if (typeof fn !== 'function') throw new PortError(503, 'OWNER_BINDING_UNAVAILABLE');
        return encodeWire(await fn.call(binding, undefined, argsOf(i.args)));
      }));
      return;
    }
    this.registry.register(port, 'updateMany', (i) => this.guard(async () => {
      const binding = this.resolve<{ updateMany?: (a?: unknown) => Promise<unknown> }>(spec.token);
      if (typeof binding.updateMany !== 'function') throw new PortError(503, 'OWNER_BINDING_UNAVAILABLE');
      return encodeWire(await binding.updateMany(argsOf(i.args)));
    }));
  }

  private async access(zone: Exclude<OwnerZone, 'PLATFORM'>, i: { delegate?: unknown; op?: unknown; args?: unknown }, write: boolean) {
    const delegate = str(i?.delegate, 'delegate'), op = str(i?.op, 'op');
    const allowed = ACCESS_OPS[zone][delegate];
    if (!allowed?.includes(op) || isReadOp(op) === write) throw refuse(`${delegate}.${op}`); // reads only on the read port, state changes only on the write port
    const access = this.resolve<Record<string, () => Record<string, (a?: unknown) => Promise<unknown>>>>(TOKENS[zone].access);
    return access[delegate]()[op](argsOf(i.args));
  }
}
