import { Prisma } from '@kiorly/prisma-client';
import type { DatabaseName } from '../common/consumer-inputs';
import { encodeTargets, OutboxService } from '../outbox/outbox-public';
import type { EnqueueInput } from '../outbox/outbox-public';
import { AUDIT_AGGREGATE_TYPE, AUDIT_RECORDED_EVENT, AnyAuditRow, AuditProfileName, DEFAULT_AUDIT_PROFILE, auditAggregateId, auditDedupeKey, resolveAuditProfile, toEventData } from './audit-event.contract';
import { ToAuditRowOptions, toAuditRow } from './audit-row';

/**
 * Audit outbox extension (P12-19, PR A). Nothing in this file is active unless the caller passes mode "outbox"; the default is "off" and then
 * `withAuditOutbox` returns the SAME client object it was given (no behaviour change, no extra object, no extra pool).
 *
 * Design rules (spike P12-18, constraints 1 and 6):
 *  - the outbox row is written through the CALLER'S client (`$parent`), so it commits and rolls back with the business row;
 *  - the caller's id and createdAt are kept (the owner stores the same values); the result is row-shaped, so `.id` is real;
 *  - this file never catches: any failure of the outbox insert rejects the caller. There is no best-effort audit.
 */

export type AuditOutboxMode = 'off' | 'outbox';
export const AUDIT_OUTBOX_MODE_ENV = 'AUDIT_OUTBOX_MODE';
/** Row-shape profile of the audit table: "tenant" (default, Clinic 11 columns) or "actor" (standalone Marketplace 7 columns). Read when `profile` is undefined. */
export const AUDIT_OUTBOX_PROFILE_ENV = 'AUDIT_OUTBOX_PROFILE';

/** undefined or empty means "off". Anything other than "off" or "outbox" throws: a typo must not silently leave audit writes on the old path. */
export function resolveAuditOutboxMode(raw: string | undefined | null): AuditOutboxMode {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '' || v === 'off') return 'off';
  if (v === 'outbox') return 'outbox';
  throw new Error(`${AUDIT_OUTBOX_MODE_ENV} must be "off" or "outbox", got "${String(raw)}"`);
}

export type AuditEnqueue = (client: unknown, input: EnqueueInput) => Promise<unknown>;

export interface AuditOutboxOptions {
  /** "off" (default; also read from AUDIT_OUTBOX_MODE when this is undefined) or "outbox". */
  mode?: string;
  /** Database that owns the audit table (the event target). Required in mode "outbox". */
  ownerDb?: DatabaseName;
  /** Database of the writing service (envelope sourceDb). Required in mode "outbox"; must differ from ownerDb. */
  sourceDb?: DatabaseName;
  /** "tenant" (default; also read from AUDIT_OUTBOX_PROFILE when this is undefined) or "actor". Has no effect in mode "off". */
  profile?: string;
  /** Test seams. */
  enqueue?: AuditEnqueue;
  rowOptions?: ToAuditRowOptions;
  parentOf?: (self: unknown) => unknown;
}

/** OutboxService.enqueue does not use `this`; calling the real method keeps one implementation of the dedupe-safe insert (createMany skipDuplicates). */
const defaultEnqueue: AuditEnqueue = (client, input) => OutboxService.prototype.enqueue.call({} as OutboxService, client as never, input);

const defaultParentOf = (self: unknown): unknown => (Prisma.getExtensionContext(self as never) as unknown as { $parent: unknown }).$parent;

type CreateArgs = { data: Record<string, unknown>; select?: Record<string, boolean>; include?: unknown };
type CreateManyArgs = { data: Record<string, unknown> | Record<string, unknown>[]; skipDuplicates?: boolean };

export class AuditOutboxDuplicateError extends Error {
  readonly code = 'AUDIT_OUTBOX_DUPLICATE';
  constructor(id: string) { super(`audit row ${id} was already recorded (same id twice without skipDuplicates)`); this.name = 'AuditOutboxDuplicateError'; }
}

/** The two model overrides. Exported so tests (and later the composition root) can drive them on any client without a real Prisma `$extends`. */
export function auditModelOverrides(opts: Required<Pick<AuditOutboxOptions, 'ownerDb' | 'sourceDb'>> & Pick<AuditOutboxOptions, 'enqueue' | 'rowOptions' | 'parentOf'> & { profile?: AuditProfileName }) {
  const profile = opts.profile ?? DEFAULT_AUDIT_PROFILE;
  const enqueue = opts.enqueue ?? defaultEnqueue;
  const parentOf = opts.parentOf ?? defaultParentOf;
  const target = encodeTargets([opts.ownerDb]);
  const publish = async (client: unknown, row: AnyAuditRow): Promise<boolean> => {
    const made = await enqueue(client, {
      type: AUDIT_RECORDED_EVENT, aggregateType: AUDIT_AGGREGATE_TYPE, aggregateId: auditAggregateId(row, profile), target, dedupeKey: auditDedupeKey(row.id),
      payload: { sourceDb: opts.sourceDb, targets: [opts.ownerDb], data: toEventData(row as never, profile as never) } as unknown as Record<string, unknown>,
    });
    return made !== null && made !== undefined; // null: the same audit id was already enqueued
  };
  return {
    async create(this: unknown, args: CreateArgs): Promise<unknown> {
      if (args.include !== undefined) throw new Error('audit outbox: auditLog.create with include is not supported');
      const row = toAuditRow(args.data, { ...opts.rowOptions, profile });
      if (!(await publish(parentOf(this), row))) throw new AuditOutboxDuplicateError(row.id);
      if (!args.select) return row;
      const out: Record<string, unknown> = {};
      for (const [k, on] of Object.entries(args.select)) if (on) out[k] = (row as unknown as Record<string, unknown>)[k];
      return out;
    },
    async createMany(this: unknown, args: CreateManyArgs): Promise<{ count: number }> {
      const list = Array.isArray(args.data) ? args.data : [args.data];
      const client = parentOf(this);
      // B1 (P12-19 review): validate EVERY row before any enqueue, so a bad row k rejects with 0 events written (native createMany is one atomic statement).
      const rows = list.map((d) => toAuditRow(d, { ...opts.rowOptions, profile }));
      const run = async (c: unknown): Promise<{ count: number }> => {
        let count = 0;
        for (const row of rows) {
          if (await publish(c, row)) count++;
          else if (!args.skipDuplicates) throw new AuditOutboxDuplicateError(row.id);
        }
        return { count };
      };
      // Inside a caller's interactive transaction `$parent` is the transaction client (no `$transaction` method): the events commit and roll back with the caller.
      // Outside one (root client) all enqueues share ONE transaction, so a failure at item k (duplicate without skipDuplicates, trigger) leaves 0 events, never items 1..k-1.
      const root = client as { $transaction?: (fn: (tx: unknown) => Promise<{ count: number }>) => Promise<{ count: number }> };
      return typeof root.$transaction === 'function' ? root.$transaction((tx) => run(tx)) : run(client);
    },
  };
}

interface Extendable { $extends(ext: unknown): unknown }

/**
 * Mode "off" (default): returns `base` itself. Mode "outbox": returns `base.$extends({ model: { auditLog: { create, createMany } } })`; every other
 * delegate, `$transaction`, `$queryRaw` and the reads of `auditLog` stay as they are.
 *
 * KNOWN LIMIT (review B1, MEASURED by the reviewer): batch-array `$transaction([... auditLog.create ...])` is NOT safe. Prisma rejects the array (the elements are not
 * Prisma client promises), but the override has already run `enqueue` on the root client, so a COMMITTED orphan outbox row remains for a business transaction that never ran.
 * Rewrite those sites to the interactive form BEFORE wiring (audit-guard G1 finds literal arrays; a variable array `$transaction(ops)` is a blind spot of the guard and
 * is forbidden by rule until the consumer PR adds a test proving 0 orphan OutboxEvent rows for a rolled-back or rejected write). See docs/AUDIT_OUTBOX.md.
 */
export function withAuditOutbox<T extends Extendable>(base: T, opts: AuditOutboxOptions = {}): T {
  const mode = resolveAuditOutboxMode(opts.mode !== undefined ? opts.mode : process.env[AUDIT_OUTBOX_MODE_ENV]);
  if (mode === 'off') return base;
  if (!opts.ownerDb || !opts.sourceDb) throw new Error('audit outbox mode "outbox" needs ownerDb and sourceDb');
  if (opts.ownerDb === opts.sourceDb) throw new Error('audit outbox: ownerDb and sourceDb must differ (an event that targets its own database is not a cross-database event)');
  const profile = resolveAuditProfile(opts.profile !== undefined ? opts.profile : process.env[AUDIT_OUTBOX_PROFILE_ENV]);
  const overrides = auditModelOverrides({ profile, ownerDb: opts.ownerDb, sourceDb: opts.sourceDb, enqueue: opts.enqueue, rowOptions: { nullSentinels: [Prisma.DbNull, Prisma.JsonNull, Prisma.AnyNull], ...opts.rowOptions }, parentOf: opts.parentOf });
  return base.$extends({ name: 'audit-outbox', model: { auditLog: overrides } }) as T;
}
