import { randomUUID } from 'node:crypto';
import { HttpException, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ApiError } from '../common/errors';
import { READ_OPS, type BookingEventReads, type BookingIntentReads, type BookingIntentTxPort, type MarketplaceOwnedAccess, type MarketplaceOwnedReads, type ProviderDirectoryReads, type ProviderIndexWritePort, type ProviderOwnedAccess, type ProviderOwnedReads } from '../common/ports/owner-reads.port';
import type { ZoneReadCatalogue, ZoneReadModel } from '../prisma/zone-reads';
import { HttpPortTransport } from './http-port-transport';
import { PortError, PortUnavailableError, type PortName } from './port-contract';
import { PORT_DEFS } from './port-definitions';
import { ACCESS_OPS, OWNED_DELEGATES, SERVICE_HANDLE_EXPOSURE, ZONE_READ_OPS, ZONE_READ_OWNER, isReadOp, isZoneReadOpAllowed, zoneSlug, type OwnerZone } from './owner-port-catalogue';
import { ownerAccessScope, type OwnerAccessScope } from './owner-access-flow';
import type { OwnerAccessCompensationRunner, OwnerAccessCompensationStep } from './owner-access-outbox';
import { decodeWire, encodeWire } from './port-wire-codec';
import { PLATFORM_ZONE_READ_POLICY } from './platform-zone-read-policy';

const log = new Logger('OwnerPortRemote');

const PAY_OWNER_PORTS = new Set(['payOrder', 'payReads']);
/** Maps a port failure to the typed HTTP exception the caller's code already handles. An unreachable peer is ALWAYS an error (503), never an empty result. */
export function ownerPortHttpError(e: unknown, port: string, handleKey?: string): unknown {
  // ApiError (an HttpException with `.code`) on purpose: the marketplace and provider code that already handled the owner's error in one process catches `instanceof ApiError` and reads `.code`,
  // so the same failure over the wire must be the same class, status and body fields (a plain HttpException slipped past those catches and surfaced as an unrelated fallback).
  // AH-C1: the Pay owner has its own typed code, so a product maps it to "try again with the SAME key" (classifyPayError) and never to "assume it worked" or "mint a new link"
  if (e instanceof PortUnavailableError) return new ApiError(503, PAY_OWNER_PORTS.has(handleKey ?? port) ? 'PAY_OWNER_UNAVAILABLE' : 'OWNER_PORT_UNAVAILABLE', `the owning service did not answer (${port}): ${e.code}`, { port, reason: e.code });
  if (e instanceof PortError) {
    const { code: _c, port: _p, message: m, ...fields } = (e.extra ?? {}) as Record<string, unknown>; // the owner's own client-facing fields; they never override code, port or status
    const message = typeof m === 'string' ? m : e.message || e.code;
    if (e.status === 404 && e.code === 'RECORD_NOT_FOUND') return new ApiError(404, e.code, e.code);
    if (e.status === 409) return new ApiError(409, e.code, message, fields);
    return new ApiError(e.status, e.code, message, { ...fields, port });
  }
  return e;
}

/** The caller side of the owner ports: signs and posts through the one HttpPortTransport (timeouts, breaker, retries with the same key). Values are tagged by the wire codec. */
export class OwnerPortRemote {
  constructor(private readonly transport: HttpPortTransport) {}
  async call(port: PortName, op: string, input: unknown, idempotencyKey?: string): Promise<unknown> {
    let res: unknown;
    try { res = await this.transport.call(PORT_DEFS[port], op, input, idempotencyKey); } catch (e) { throw ownerPortHttpError(e, port, (input as { key?: unknown } | null)?.key as string | undefined); } // a service handle call carries its key (payOrder, payReads): the Pay owner has its own typed code
    if (res === undefined) throw new ServiceUnavailableException({ code: 'OWNER_PORT_BAD_RESPONSE', port, message: 'the owning service answered without a result' });
    return decodeWire(res);
  }
}

const readPort = (z: OwnerZone) => `owner-read-${zoneSlug(z)}` as PortName;
const writePort = (z: OwnerZone) => `owner-write-${zoneSlug(z)}` as PortName;
const handlePort = (z: OwnerZone) => `service-handle-${zoneSlug(z)}` as PortName;

/** A ZoneReads reader of `model` that reads the owning service. Same methods and results as the delegate view. */
export function remoteZoneReader<K extends ZoneReadModel>(remote: OwnerPortRemote, model: K): ZoneReadCatalogue[K] {
  const zone = ZONE_READ_OWNER[model];
  const out: Record<string, unknown> = {};
  const scopedModel = !!PLATFORM_ZONE_READ_POLICY[String(model)]?.scoped;
  for (const op of ZONE_READ_OPS) {
    // AH-C2 P12-09: an operation outside the model's allow-list is refused HERE (403, no wire call); for a PROVIDER/MARKETPLACE model every op stays allowed, exactly as before
    out[op] = isZoneReadOpAllowed(model, op)
      ? (args?: unknown, scope?: unknown) => remote.call(readPort(zone), 'zoneRead', scopedModel && op === 'findMany' ? { model, op, args: encodeWire(args), scope: encodeWire(scope) } : { model, op, args: encodeWire(args) })
      : () => Promise.reject(new ApiError(403, 'OP_NOT_ALLOWED', `${model}.${op} is not a remote read operation`, { port: readPort(zone) }));
  }
  return out as ZoneReadCatalogue[K];
}

/** PROVIDER_OWNED_READS / MARKETPLACE_OWNED_READS over HTTP: one read view per owned table. */
export function remoteOwnedReads(remote: OwnerPortRemote, zone: OwnerZone): ProviderOwnedReads | MarketplaceOwnedReads {
  const out: Record<string, Record<string, unknown>> = {};
  for (const delegate of OWNED_DELEGATES[zone]) {
    out[delegate] = {};
    for (const op of READ_OPS) out[delegate][op] = (args?: unknown) => remote.call(readPort(zone), 'ownedRead', { delegate, op, args: encodeWire(args) });
  }
  return out as unknown as ProviderOwnedReads | MarketplaceOwnedReads;
}

interface PriorSnapshot { rows: Array<Record<string, unknown>>; where?: Record<string, unknown> }

/**
 * DS-5f non-transaction-bound flow. A caller transaction cannot span two services, so when the access port is remote a tx-bound call runs the owner
 * operation as an idempotent intent against the owner's port instead of refusing with the old 501. Before an update/updateMany/delete/deleteMany the
 * rows it will change are read through the read port, so the inverse can be registered as a compensation of the caller's flow (see owner-access-flow.ts).
 * A snapshot that cannot be read fails the call BEFORE anything is written. `create`/`upsert` have no port-level inverse on the current allow-list (no
 * delete op); on rollback they are logged as "no port-level compensation" by the flow.
 */
async function snapshotBeforeWrite(remote: OwnerPortRemote, zone: OwnerZone, delegate: string, op: string, args: unknown): Promise<PriorSnapshot | undefined> {
  const a = (args ?? {}) as { where?: Record<string, unknown>; data?: Record<string, unknown> };
  const read = (readOp: 'findUnique' | 'findMany', input: unknown) => remote.call(readPort(zone), 'accessRead', { delegate, op: readOp, args: encodeWire(input) });
  if ((op === 'update' || op === 'delete') && a.where) {
    const row = await read('findUnique', { where: a.where });
    return { rows: row ? [row as Record<string, unknown>] : [], where: a.where };
  }
  if ((op === 'updateMany' || op === 'deleteMany') && a.where) {
    const rows = await read('findMany', { where: a.where });
    return { rows: Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [], where: a.where };
  }
  return undefined;
}

/** The inverse only restores the fields the write named; a field whose prior value is absent cannot be restored and is reported as incomplete. */
function restoration(prior: Record<string, unknown>, data: Record<string, unknown>): { data: Record<string, unknown>; complete: boolean } {
  const out: Record<string, unknown> = {};
  let complete = true;
  for (const k of Object.keys(data)) {
    if (prior[k] === undefined) { complete = false; continue; }
    out[k] = prior[k];
  }
  return { data: out, complete };
}

type CompensationPlan = { compensations: OwnerAccessCompensationStep[]; uncompensated: string[]; needsResult?: boolean };

/**
 * Computes the compensating inverse of a write from the prior snapshot and the write args (pure: no remote call). Each step keeps its inverse args
 * wire-encoded and its `comp:<intentKey>:<index>` idempotency key, so the same plan works in memory and persisted in the durable owner-access outbox.
 * `result` is only needed by a `create` whose inverse uses the owner-returned row id.
 */
function compensationPlan(zone: OwnerZone, delegate: string, op: string, intentKey: string, args: unknown, prior: PriorSnapshot | undefined, result: unknown): CompensationPlan {
  const ops = ACCESS_OPS[zone][delegate] ?? [];
  const label = `${zone}.${delegate}.${op}`;
  const plan: CompensationPlan = { compensations: [], uncompensated: [] };
  const step = (inverse: string, input: Record<string, unknown>, index: number, stepLabel: string): OwnerAccessCompensationStep => ({
    label: stepLabel, zone, delegate, op: inverse, args: encodeWire(input) as Record<string, unknown>, key: `comp:${intentKey}:${index}`,
  });
  if (op === 'update' || op === 'updateMany') {
    const rows = prior?.rows ?? [];
    const data = ((args ?? {}) as { data?: Record<string, unknown> }).data ?? {};
    if (!rows.length) return plan;
    const preferred = op === 'update' ? 'update' : 'updateMany';
    const target = ops.includes(preferred) ? preferred : ops.includes(preferred === 'update' ? 'updateMany' : 'update') ? (preferred === 'update' ? 'updateMany' : 'update') : undefined;
    if (!target) { plan.uncompensated.push(`${label} (neither update nor updateMany is allowed for the inverse)`); return plan; }
    rows.forEach((row, i) => {
      const id = row.id; const where = id !== undefined && id !== null ? { id } : prior?.where;
      if (!where || (target === 'update' && (id === undefined || id === null))) { plan.uncompensated.push(`${label} (row has no id)`); return; }
      const r = restoration(row, data);
      if (!r.complete) plan.uncompensated.push(`${label} (prior value missing for a named field, row ${String(id ?? '?')})`);
      if (!Object.keys(r.data).length) return;
      plan.compensations.push(step(target, { where, data: r.data }, i, `${label} row ${String(id ?? '?')}`));
    });
    return plan;
  }
  if (op === 'delete' || op === 'deleteMany') {
    const rows = prior?.rows ?? [];
    if (!rows.length) return plan;
    if (!ops.includes('create')) { plan.uncompensated.push(`${label} (create is not allowed for the inverse)`); return plan; }
    rows.forEach((row, i) => plan.compensations.push(step('create', { data: row }, i, `${label} row ${String(row.id ?? '?')}`)));
    return plan;
  }
  if (op === 'create') {
    const target = ops.includes('delete') ? 'delete' : ops.includes('deleteMany') ? 'deleteMany' : undefined;
    if (!target) { plan.uncompensated.push(`${label} (delete/deleteMany is not allowed for the inverse)`); return plan; }
    const data = ((args ?? {}) as { data?: Record<string, unknown> }).data ?? {};
    const id = (result as { id?: unknown } | null | undefined)?.id ?? data.id;
    if (id === undefined || id === null) {
      if (result === undefined) { plan.needsResult = true; return plan; } // the owner-returned id is attached after the answer
      plan.uncompensated.push(`${label} (created row has no id)`);
      return plan;
    }
    plan.compensations.push(step(target, { where: { id } }, 0, `${label} row ${String(id)}`));
    return plan;
  }
  plan.uncompensated.push(`${label} (no automatic inverse for this operation)`);
  return plan;
}

async function writeAccess(remote: OwnerPortRemote, zone: OwnerZone, scope: OwnerAccessScope | undefined, delegate: string, op: string, args: unknown, hadDb: boolean): Promise<unknown> {
  if (!scope) {
    if (hadDb) log.warn(`tx-bound owner access write executed as an idempotent intent without compensation (no owner-access flow scope): ${zone}.${delegate}.${op}`);
    return remote.call(writePort(zone), 'accessWrite', { delegate, op, args: encodeWire(args) }, `access:${randomUUID()}`);
  }
  const intentKey = `owner-intent:${scope.nextIntentKey(delegate, op)}`; // ONE key per logical write; the transport retries with the same key and the owner replays
  const prior = await snapshotBeforeWrite(remote, zone, delegate, op, args);
  const planned = compensationPlan(zone, delegate, op, intentKey, args, prior, undefined);
  if (scope.durable) {
    // Durable intent BEFORE the remote write: if this insert fails the write is NOT attempted (fail closed), so remote state cannot change without a
    // persisted compensation plan. The root-client insert is committed at once and survives the local rollback and a process crash.
    await scope.recordIntent({ intentKey, zone, delegate, op, compensations: planned.compensations, uncompensated: planned.uncompensated });
  }
  const result = await remote.call(writePort(zone), 'accessWrite', { delegate, op, args: encodeWire(args) }, intentKey);
  let plan = planned;
  if (planned.needsResult) {
    plan = compensationPlan(zone, delegate, op, intentKey, args, prior, result);
    if (scope.durable) {
      try {
        await scope.attachSteps(intentKey, plan.compensations, plan.uncompensated);
      } catch (e) {
        // The remote write already applied: never fail the call here. The in-memory inverse below still covers an in-process rollback; only a crash in
        // this window can lose the result-dependent inverse of a create (the current flow call sites create rows without a port-level delete inverse).
        log.warn(`owner-access intent ${intentKey}: result-dependent compensation not persisted: ${(e as Error)?.message ?? String(e)}`);
      }
    }
  }
  // In-memory inverses: used by the flow when it has no durable outbox. A durable flow compensates its recorded rows instead.
  for (const s of plan.compensations) scope.compensate(s.label, () => remote.call(writePort(s.zone), 'accessWrite', { delegate: s.delegate, op: s.op, args: s.args }, s.key));
  for (const u of plan.uncompensated) scope.uncompensated(u);
  return result;
}

/** Executes one recorded owner-access compensation step over the owner write port (the durable outbox drain path; same key, same wire args). */
export function ownerAccessCompensationRunner(remote: OwnerPortRemote): OwnerAccessCompensationRunner {
  return (step) => remote.call(writePort(step.zone), 'accessWrite', { delegate: step.delegate, op: step.op, args: step.args }, step.key);
}

/**
 * PROVIDER_OWNED_ACCESS / MARKETPLACE_OWNED_ACCESS over HTTP. Reads go to the read port, every other operation to the write port with ONE idempotency key per logical
 * call (the transport retries a timed-out write with the same key; the owner replays the stored answer). A caller transaction cannot span two services: the
 * `db` argument is accepted and turns the call into the non-transaction-bound flow above (idempotent intent + compensation on local rollback, DS-5f).
 */
export function remoteAccess(remote: OwnerPortRemote, zone: OwnerZone): ProviderOwnedAccess | MarketplaceOwnedAccess {
  const out: Record<string, (db?: unknown) => Record<string, unknown>> = {};
  for (const [delegate, ops] of Object.entries(ACCESS_OPS[zone])) {
    out[delegate] = (db?: unknown) => {
      const scoped = db !== undefined && db !== null;
      const scope = scoped ? ownerAccessScope(db) : undefined;
      const m: Record<string, unknown> = {};
      for (const op of ops) {
        m[op] = isReadOp(op)
          ? (args?: unknown) => remote.call(readPort(zone), 'accessRead', { delegate, op, args: encodeWire(args) })
          : (args?: unknown) => writeAccess(remote, zone, scope, delegate, op, args, scoped);
      }
      return m;
    };
  }
  return out as unknown as ProviderOwnedAccess | MarketplaceOwnedAccess;
}

/** The READ_OPS of one owner read view (BOOKING_EVENT_READS / PROVIDER_DIRECTORY_READS) over HTTP: the same method names and results as `readOnlyView`. */
function remoteReadView<T>(remote: OwnerPortRemote, port: PortName): T {
  const out: Record<string, unknown> = {};
  for (const op of READ_OPS) out[op] = (args?: unknown) => remote.call(port, op, { args: encodeWire(args) });
  return out as T;
}

/** BOOKING_EVENT_READS over HTTP: the read-only view of the PROVIDER-owned BookingEvent rows (`readOnlyView(p.bookingEvent, READ_OPS)`). */
export function remoteBookingEventReads(remote: OwnerPortRemote): BookingEventReads {
  return remoteReadView<BookingEventReads>(remote, 'owner-booking-event-reads');
}

/** PROVIDER_DIRECTORY_READS over HTTP: the read-only view of the PROVIDER-owned Provider directory (`readOnlyView(p.provider, READ_OPS)`). */
export function remoteProviderDirectoryReads(remote: OwnerPortRemote): ProviderDirectoryReads {
  return remoteReadView<ProviderDirectoryReads>(remote, 'owner-provider-directory-reads');
}

/** BOOKING_INTENT_READS over HTTP: the read-only view of the PROVIDER-owned BookingIntent rows (`readOnlyView(p.bookingIntent, READ_OPS)`). */
export function remoteBookingIntentReads(remote: OwnerPortRemote): BookingIntentReads {
  return remoteReadView<BookingIntentReads>(remote, 'owner-booking-intent-reads');
}

/**
 * BOOKING_INTENT_TX over HTTP. The caller's transaction argument is DROPPED (a transaction cannot span two services): the owner runs the statement in its own client.
 * Consequence to accept: the count reads committed state, and the stamp is no longer atomic with the caller's transaction. The stamps this port serves are idempotent
 * (updateMany sets values on rows selected by a where clause), so one logical call carries ONE key and a retry replays.
 */
export function remoteBookingIntentTx(remote: OwnerPortRemote): BookingIntentTxPort {
  return {
    count: (_tx, args) => remote.call('owner-booking-intent-tx', 'count', { args: encodeWire(args) }) as Promise<number>,
    updateMany: (_tx, args) => remote.call('owner-booking-intent-tx', 'updateMany', { args: encodeWire(args) }, `booking-intent:updateMany:${randomUUID()}`) as Promise<{ count: number }>,
  };
}

/** PROVIDER_INDEX_WRITES over HTTP: `updateMany` on the provider slot index, with ONE idempotency key per logical call (the transport retries it with the same key). */
export function remoteProviderIndexWrites(remote: OwnerPortRemote): ProviderIndexWritePort {
  return { updateMany: (args) => remote.call('owner-provider-index-writes', 'updateMany', { args: encodeWire(args) }, `provider-index:updateMany:${randomUUID()}`) as Promise<{ count: number }> };
}

/**
 * Property names the framework or the runtime probes on any injected object. A handle answers `undefined` for them, so Nest sees no lifecycle hook (a function
 * here would be CALLED as `onModuleInit` and the remote call refused at boot), `await handle` does not treat it as a thenable, and JSON/constructor probes are inert.
 */
export const NON_METHOD_PROBES: ReadonlySet<string> = new Set([
  'onModuleInit', 'onApplicationBootstrap', 'onModuleDestroy', 'beforeApplicationShutdown', 'onApplicationShutdown',
  'then', 'toJSON', 'constructor',
]);
export const isNonMethodProbe = (name: string): boolean => NON_METHOD_PROBES.has(name);

/** A SERVICE_HANDLE (SVC token) of the owner over HTTP: only the methods the owner exposes; any other member is a typed 501, never a silent no-op. */
export function remoteServiceHandle(remote: OwnerPortRemote, key: string): object {
  const ex = SERVICE_HANDLE_EXPOSURE[key];
  if (!ex) throw new Error(`service handle ${key} is not exposed over HTTP`);
  return new Proxy({}, {
    get: (_t, method) => {
      if (typeof method !== 'string' || isNonMethodProbe(method)) return undefined; // never look like a thenable, never answer Nest's lifecycle-hook probes
      if (ex.localNoop?.includes(method)) return () => undefined;
      const soft = ex.soft?.[method];
      const softly = async <T>(run: () => Promise<T>): Promise<T | undefined | Record<string, never>> => {
        if (!soft) return run();
        try { return await run(); } catch (e) { log.warn(`${key}.${method} optional enrichment skipped, owner not reachable: ${(e as { message?: string })?.message ?? e}`); return soft === 'empty' ? {} : undefined; }
      };
      if (ex.read.includes(method)) return (...args: unknown[]) => softly(() => remote.call(handlePort(ex.zone), 'read', { key, method, args: encodeWire(args) }));
      if (ex.command.includes(method)) {
        const best = ex.bestEffort?.includes(method) === true;
        return async (...args: unknown[]) => {
          const w = ex.wire?.[method]?.(args);
          try { return await softly(() => remote.call(handlePort(ex.zone), 'command', { key, method, args: encodeWire(w?.args ?? args) }, w ? `handle:${key}.${method}:${w.businessKey}` : `handle:${key}.${method}:${randomUUID()}`)); } catch (e) {
            if (!best) throw e;
            log.warn(`${key}.${method} not delivered to the owning service (best effort, caller continues): ${(e as { message?: string })?.message ?? e}`);
            return undefined;
          }
        };
      }
      return () => { throw new HttpException({ code: 'SERVICE_HANDLE_METHOD_NOT_EXPOSED', message: `${key}.${method} is not exposed over HTTP` }, 501); };
    },
  });
}
