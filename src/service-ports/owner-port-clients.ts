import { randomUUID } from 'node:crypto';
import { ConflictException, HttpException, Logger, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { READ_OPS, type BookingEventReads, type MarketplaceOwnedAccess, type MarketplaceOwnedReads, type ProviderDirectoryReads, type ProviderIndexWritePort, type ProviderOwnedAccess, type ProviderOwnedReads } from '../common/ports/owner-reads.port';
import type { ZoneReadCatalogue, ZoneReadModel } from '../prisma/zone-reads';
import { HttpPortTransport } from './http-port-transport';
import { PortError, PortUnavailableError, type PortName } from './port-contract';
import { PORT_DEFS } from './port-definitions';
import { ACCESS_OPS, OWNED_DELEGATES, SERVICE_HANDLE_EXPOSURE, ZONE_READ_OPS, ZONE_READ_OWNER, isReadOp, zoneSlug, type OwnerZone } from './owner-port-catalogue';
import { ownerAccessScope, type OwnerAccessScope } from './owner-access-flow';
import { decodeWire, encodeWire } from './port-wire-codec';

const log = new Logger('OwnerPortRemote');

/** Maps a port failure to the typed HTTP exception the caller's code already handles. An unreachable peer is ALWAYS an error (503), never an empty result. */
export function ownerPortHttpError(e: unknown, port: string): unknown {
  if (e instanceof PortUnavailableError) return new ServiceUnavailableException({ code: 'OWNER_PORT_UNAVAILABLE', port, reason: e.code, message: `the owning service did not answer (${port}): ${e.code}` });
  if (e instanceof PortError) {
    if (e.status === 404 && e.code === 'RECORD_NOT_FOUND') return new NotFoundException({ code: e.code });
    if (e.status === 409) return new ConflictException({ code: e.code });
    return new HttpException({ code: e.code, port }, e.status);
  }
  return e;
}

/** The caller side of the owner ports: signs and posts through the one HttpPortTransport (timeouts, breaker, retries with the same key). Values are tagged by the wire codec. */
export class OwnerPortRemote {
  constructor(private readonly transport: HttpPortTransport) {}
  async call(port: PortName, op: string, input: unknown, idempotencyKey?: string): Promise<unknown> {
    let res: unknown;
    try { res = await this.transport.call(PORT_DEFS[port], op, input, idempotencyKey); } catch (e) { throw ownerPortHttpError(e, port); }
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
  for (const op of ZONE_READ_OPS) out[op] = (args?: unknown) => remote.call(readPort(zone), 'zoneRead', { model, op, args: encodeWire(args) });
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

/** Registers the compensating inverse of an applied write on the caller's flow scope (runs only if the local transaction does not commit). */
function registerCompensation(remote: OwnerPortRemote, zone: OwnerZone, scope: OwnerAccessScope, delegate: string, op: string, intentKey: string, args: unknown, prior: PriorSnapshot | undefined, result: unknown): void {
  const ops = ACCESS_OPS[zone][delegate] ?? [];
  const label = `${zone}.${delegate}.${op}`;
  const write = (inverse: string, input: unknown, index: number) => remote.call(writePort(zone), 'accessWrite', { delegate, op: inverse, args: encodeWire(input) }, `comp:${intentKey}:${index}`);
  if (op === 'update' || op === 'updateMany') {
    const rows = prior?.rows ?? [];
    const data = ((args ?? {}) as { data?: Record<string, unknown> }).data ?? {};
    if (!rows.length) return;
    const preferred = op === 'update' ? 'update' : 'updateMany';
    const target = ops.includes(preferred) ? preferred : ops.includes(preferred === 'update' ? 'updateMany' : 'update') ? (preferred === 'update' ? 'updateMany' : 'update') : undefined;
    if (!target) { scope.uncompensated(`${label} (neither update nor updateMany is allowed for the inverse)`); return; }
    rows.forEach((row, i) => {
      const id = row.id; const where = id !== undefined && id !== null ? { id } : prior?.where;
      if (!where || (target === 'update' && (id === undefined || id === null))) { scope.uncompensated(`${label} (row has no id)`); return; }
      const r = restoration(row, data);
      if (!r.complete) scope.uncompensated(`${label} (prior value missing for a named field, row ${String(id ?? '?')})`);
      if (!Object.keys(r.data).length) return;
      scope.compensate(`${label} row ${String(id ?? '?')}`, () => write(target, { where, data: r.data }, i));
    });
    return;
  }
  if (op === 'delete' || op === 'deleteMany') {
    const rows = prior?.rows ?? [];
    if (!rows.length) return;
    if (!ops.includes('create')) { scope.uncompensated(`${label} (create is not allowed for the inverse)`); return; }
    rows.forEach((row, i) => scope.compensate(`${label} row ${String(row.id ?? '?')}`, () => write('create', { data: row }, i)));
    return;
  }
  if (op === 'create') {
    const id = (result as { id?: unknown } | null)?.id;
    const target = ops.includes('delete') ? 'delete' : ops.includes('deleteMany') ? 'deleteMany' : undefined;
    if (!target || id === undefined || id === null) { scope.uncompensated(`${label} (${target ? 'created row has no id' : 'delete/deleteMany is not allowed for the inverse'})`); return; }
    scope.compensate(`${label} row ${String(id)}`, () => write(target, { where: { id } }, 0));
    return;
  }
  scope.uncompensated(`${label} (no automatic inverse for this operation)`);
}

async function writeAccess(remote: OwnerPortRemote, zone: OwnerZone, scope: OwnerAccessScope | undefined, delegate: string, op: string, args: unknown, hadDb: boolean): Promise<unknown> {
  if (!scope) {
    if (hadDb) log.warn(`tx-bound owner access write executed as an idempotent intent without compensation (no owner-access flow scope): ${zone}.${delegate}.${op}`);
    return remote.call(writePort(zone), 'accessWrite', { delegate, op, args: encodeWire(args) }, `access:${randomUUID()}`);
  }
  const intentKey = `owner-intent:${scope.nextIntentKey(delegate, op)}`; // ONE key per logical write; the transport retries with the same key and the owner replays
  const prior = await snapshotBeforeWrite(remote, zone, delegate, op, args);
  const result = await remote.call(writePort(zone), 'accessWrite', { delegate, op, args: encodeWire(args) }, intentKey);
  registerCompensation(remote, zone, scope, delegate, op, intentKey, args, prior, result);
  return result;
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

/** PROVIDER_INDEX_WRITES over HTTP: `updateMany` on the provider slot index, with ONE idempotency key per logical call (the transport retries it with the same key). */
export function remoteProviderIndexWrites(remote: OwnerPortRemote): ProviderIndexWritePort {
  return { updateMany: (args) => remote.call('owner-provider-index-writes', 'updateMany', { args: encodeWire(args) }, `provider-index:updateMany:${randomUUID()}`) as Promise<{ count: number }> };
}

/** A SERVICE_HANDLE (SVC token) of the owner over HTTP: only the methods the owner exposes; any other member is a typed 501, never a silent no-op. */
export function remoteServiceHandle(remote: OwnerPortRemote, key: string): object {
  const ex = SERVICE_HANDLE_EXPOSURE[key];
  if (!ex) throw new Error(`service handle ${key} is not exposed over HTTP`);
  return new Proxy({}, {
    get: (_t, method) => {
      if (typeof method !== 'string' || method === 'then') return undefined; // never look like a thenable
      if (ex.read.includes(method)) return (...args: unknown[]) => remote.call(handlePort(ex.zone), 'read', { key, method, args: encodeWire(args) });
      if (ex.command.includes(method)) return (...args: unknown[]) => remote.call(handlePort(ex.zone), 'command', { key, method, args: encodeWire(args) }, `handle:${key}.${method}:${randomUUID()}`);
      return () => { throw new HttpException({ code: 'SERVICE_HANDLE_METHOD_NOT_EXPOSED', message: `${key}.${method} is not exposed over HTTP` }, 501); };
    },
  });
}
