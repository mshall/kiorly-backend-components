import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { cfg } from '../../common/config';
// direct file imports (not the outbox-public barrel): the barrel exports OutboxModule, which imports DataSplitModule, which imports this file
import { OutboxService, outboxRelayConfig } from '../outbox.service';
import type { EnqueueInput, OutboxHandler, OutboxRelayConfig } from '../outbox.service';
import { claimBatch, completeClaimFailed, completeClaimSent, expireExhaustedOutboxLeases, extendOutboxLease, newOutboxOwnerId, outboxLeaseSchemaError, probeOutboxLeaseColumns } from '../outbox-claim';
import { outboxAttemptCaps, retryDelayMs, retryPolicyFor } from '../outbox-retry-policy';
import { decideOutboxFailure, isAuditOutboxType } from '../outbox-audit-delivery';
import { DataClients, DbClient, SplitClient } from '../../prisma/data-split/data-clients';
import { DatabaseName } from '../../common/consumer-inputs';

/** Cross-database event types are namespaced so they never collide with in-database outbox types (OutboxService keeps one handler per type). */
export const XDB_PREFIX = 'xdb.';
const TARGET_PREFIX = 'DB:';

/**
 * Event types that only a process holding a subscription for them may claim (B4 gate 1 of docs/AUDIT_OUTBOX.md). Without this a producer-side `CrossDbEvents.processAll`
 * claims the row, finds no subscriber and walks it to DEAD. Today only the audit event (value equals AUDIT_RECORDED_EVENT; a unit test pins that). Nothing emits it while
 * AUDIT_OUTBOX_MODE is `off`, so the default behaviour of every other type is byte for byte unchanged.
 */
export const XDB_SUBSCRIPTION_ONLY_TYPES: readonly string[] = ['xdb.audit.recorded.v1'];

export interface XdbEnvelope<T = unknown> { sourceDb: DatabaseName; targets: DatabaseName[]; data: T }
export interface XdbEvent<T = unknown> { eventId: string; type: string; sourceDb: DatabaseName; data: T }
export type XdbHandler<T = unknown> = (tx: any, event: XdbEvent<T>) => Promise<void>;
export interface XdbSubscription { type: string; consumer: string; db: DatabaseName; handler: XdbHandler }

export interface PublishInput<T = unknown> {
  type: string; // must start with "xdb."
  aggregateType: string;
  aggregateId: string;
  data: T;
  sourceDb: DatabaseName;
  targets: DatabaseName[];
  /** Same key twice means one event (the outbox row is unique by it). Derive it from the business object, e.g. `replica:Provider:abc:1734567890`. */
  dedupeKey?: string;
}

export const encodeTargets = (t: DatabaseName[]) => `${TARGET_PREFIX}${[...new Set(t)].sort().join(',')}`;
export const decodeTargets = (target: string): DatabaseName[] => (target.startsWith(TARGET_PREFIX) ? (target.slice(TARGET_PREFIX.length).split(',').filter(Boolean) as DatabaseName[]) : []);

/**
 * Transactional inbox: one transaction on the CONSUMER's database inserts (consumer, eventId) and runs the handler. A redelivery hits the unique key and is skipped,
 * so at-least-once delivery from the outbox gives exactly-once effect. If the handler throws, the transaction (including the inbox row) rolls back and the outbox retries.
 */
export async function consumeOnce(client: DbClient, input: { consumer: string; eventId: string; sourceDb: DatabaseName; type: string; data: unknown }, handler: XdbHandler): Promise<'APPLIED' | 'DUPLICATE'> {
  return (client as SplitClient).$transaction(async (tx: any) => {
    const ins = await tx.inboxEvent.createMany({
      data: [{ consumer: input.consumer, eventId: input.eventId, sourceDb: input.sourceDb, type: input.type, payload: input.data as never }],
      skipDuplicates: true,
    });
    if (ins.count === 0) return 'DUPLICATE' as const;
    await handler(tx, { eventId: input.eventId, type: input.type, sourceDb: input.sourceDb, data: input.data });
    await tx.inboxEvent.update({ where: { consumer_eventId: { consumer: input.consumer, eventId: input.eventId } }, data: { status: 'PROCESSED', processedAt: new Date() } });
    return 'APPLIED' as const;
  });
}

/**
 * Cross-database events over the existing transactional outbox.
 *  publish(): call it with the WRITING database's transaction client so the event commits with the state change (outbox row in the same database).
 *  subscribe(): registers a consumer for one target database; the outbox dispatcher delivers each row to the consumers of the targets it names.
 * In SINGLE mode (one database) the same code runs and the inbox is simply in the same database. Delivery is in process today; stage 4 replaces the dispatch with signed HTTP.
 * A row whose target database has no subscriber in this process fails and is retried by the outbox (visible as FAILED then DEAD), never silently dropped.
 */
@Injectable()
export class CrossDbEvents implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('xdb-events');
  private timers: NodeJS.Timeout[] = [];
  private readonly subs: XdbSubscription[] = [];
  private readonly registered = new Set<string>();

  constructor(private readonly outbox: OutboxService, private readonly clients: DataClients) {}

  publish<T>(client: DbClient, e: PublishInput<T>) {
    if (!e.type.startsWith(XDB_PREFIX)) throw new Error(`cross-database event type must start with "${XDB_PREFIX}": ${e.type}`);
    if (!e.targets.length) throw new Error('cross-database event needs at least one target database');
    if (e.targets.includes(e.sourceDb) && e.targets.length === 1) throw new Error('cross-database event targets only its own database: use an in-database event');
    const envelope: XdbEnvelope<T> = { sourceDb: e.sourceDb, targets: [...new Set(e.targets)].sort(), data: e.data };
    const input: EnqueueInput = { type: e.type, aggregateType: e.aggregateType, aggregateId: e.aggregateId, payload: envelope as unknown as Record<string, unknown>, target: encodeTargets(e.targets), dedupeKey: e.dedupeKey };
    return this.outbox.enqueue(client as never, input);
  }

  subscribe<T>(sub: { type: string; consumer: string; db: DatabaseName; handler: XdbHandler<T> }) {
    if (!sub.type.startsWith(XDB_PREFIX)) throw new Error(`cross-database event type must start with "${XDB_PREFIX}": ${sub.type}`);
    if (this.subs.some((s) => s.type === sub.type && s.consumer === sub.consumer && s.db === sub.db)) return; // idempotent registration
    this.subs.push(sub as XdbSubscription);
    if (!this.registered.has(sub.type)) {
      this.registered.add(sub.type);
      this.outbox.register(sub.type, (row) => this.dispatch(row));
    }
  }

  /** One pass over the outbox of every database (SPLIT mode: the monolith OutboxService only reads DATABASE_URL, so each split database gets its own cross-database pass). */
  async processAll(limit = 50) {
    const out: Record<string, { processed: number; sent: number; failed: number; dead: number }> = {};
    const excludeTypes = this.unsubscribedOnlyTypes();
    for (const db of ['MARKETPLACE', 'PROVIDER', 'PLATFORM'] as DatabaseName[]) out[db] = await processXdbOutbox(this.clients.client(db), (row) => this.dispatch(row), limit, { excludeTypes });
    return out;
  }

  /** Subscription-only types this process has NO subscription for: its relay pass must leave those rows PENDING for the process that owns the subscription. */
  unsubscribedOnlyTypes(): string[] { return XDB_SUBSCRIPTION_ONLY_TYPES.filter((t) => !this.subs.some((s) => s.type === t)); }

  onModuleInit() {
    if (this.clients.mode !== 'SPLIT' || !cfg().jobsEnabled) return; // SINGLE mode: the existing OutboxService loop delivers (handler registered in subscribe)
    const t = setInterval(() => void this.processAll().catch((e) => this.log.error(e)), Math.max(250, Number(process.env.OUTBOX_POLL_INTERVAL_MS ?? 5_000) || 5_000));
    t.unref();
    this.timers.push(t);
  }
  onModuleDestroy() { for (const t of this.timers) clearInterval(t); }

  /** Deliver one outbox row to every subscriber of its target databases. Throws when any delivery fails or a target has no subscriber (the outbox retries; consumers are idempotent). */
  async dispatch(row: { id: string; type: string; target: string; payload: any }): Promise<void> {
    const env = row.payload as XdbEnvelope;
    const targets = decodeTargets(row.target);
    if (!targets.length) throw new Error(`outbox row ${row.id} (${row.type}) has no database target`);
    const errors: string[] = [];
    for (const db of targets) {
      const subs = this.subs.filter((s) => s.type === row.type && s.db === db);
      if (!subs.length) { errors.push(`no subscriber for ${row.type} on ${db}`); continue; }
      for (const s of subs) {
        try {
          await consumeOnce(this.clients.client(db), { consumer: s.consumer, eventId: row.id, sourceDb: env.sourceDb, type: row.type, data: env.data }, s.handler);
        } catch (err) { errors.push(`${s.consumer}@${db}: ${(err as Error).message}`); }
      }
    }
    if (errors.length) throw new Error(errors.join('; ').slice(0, 480));
  }
}

/**
 * Delivery pass over ONE database's outbox, cross-database rows only (target "DB:..."). Same backoff and DEAD rule as OutboxService. Returns counts.
 *
 * AH-C5: OUTBOX_CLAIM_MODE=off keeps the original findMany-then-run pass. lease (and auto when the columns exist) claims the DB: rows through the shared
 * claim primitive with their own lease + fencing token, so in SPLIT mode the monolith OutboxService (which excludes DB: rows) and this pass own disjoint
 * rows and a row is dispatched once. lease on an old schema throws the same clear schema error as OutboxService.
 */
export async function processXdbOutbox(client: DbClient, deliver: (row: { id: string; type: string; target: string; payload: any }) => Promise<void>, limit = 50, opts?: { owner?: string; token?: string; excludeTypes?: readonly string[] }): Promise<{ processed: number; sent: number; failed: number; dead: number }> {
  const c = client as any;
  const relay = outboxRelayConfig();
  if (relay.mode !== 'off') {
    let missing: string[];
    try { missing = await probeOutboxLeaseColumns(c); }
    catch (e) {
      if (relay.mode === 'lease') throw new Error(`OUTBOX_CLAIM_MODE=lease could not verify the OutboxEvent lease columns (claimedBy, claimToken, leaseExpiresAt): ${String((e as Error)?.message ?? e)}`);
      missing = ['claimedBy', 'claimToken', 'leaseExpiresAt'];
    }
    if (missing.length === 0) return processXdbOutboxLease(c, deliver, limit, relay, opts);
    if (relay.mode === 'lease') throw new Error(outboxLeaseSchemaError(missing));
    if (!autoFallbackWarned.has(c)) { autoFallbackWarned.add(c); relayLog.warn('OUTBOX_CLAIM_MODE=auto: lease columns missing on the xdb outbox database; falling back to claim mode off'); }
  }
  const rows = await c.outboxEvent.findMany({ where: { status: { in: ['PENDING', 'FAILED'] }, target: { startsWith: TARGET_PREFIX }, ...(opts?.excludeTypes?.length ? { type: { notIn: [...opts.excludeTypes] } } : {}), nextAttemptAt: { lte: new Date(Date.now() + 50) } }, orderBy: [{ aggregateId: 'asc' }, { createdAt: 'asc' }], take: limit });
  let sent = 0, failed = 0, dead = 0;
  for (const row of rows) {
    try {
      await deliver(row);
      await c.outboxEvent.update({ where: { id: row.id }, data: { status: 'SENT', sentAt: new Date(), attempts: row.attempts + 1, lastError: null } });
      sent++;
    } catch (err) {
      const attempts = row.attempts + 1;
      const policy = retryPolicyFor(row.type, relay);
      const isDead = attempts >= policy.attemptCap;
      // Q-715 slice 2: an audit event is never DEAD (one audit-aware decision). Generic xdb types keep the exact previous DEAD rule and the
      // existing un-jittered backoff.
      const decision = decideOutboxFailure({
        type: row.type, attempts, failure: err, now: new Date(), attemptCap: policy.attemptCap, backoffCapMs: policy.backoffCapMs,
        generic: { dead: isDead, delayMs: retryDelayMs(policy, attempts, false) },
      });
      await c.outboxEvent.update({ where: { id: row.id }, data: { status: decision.status, attempts, lastError: String(err instanceof Error ? err.message : err).slice(0, 500), nextAttemptAt: new Date(Date.now() + decision.delayMs) } });
      if (decision.quarantined) { dead++; relayLog.warn(`outbox ${row.id} ${row.type} QUARANTINED after ${attempts} attempts (${decision.reason})`); }
      else if (decision.dead) dead++;
      else failed++;
    }
  }
  return { processed: rows.length, sent, failed, dead };
}

const relayLog = new Logger('xdb-events');
const autoFallbackWarned = new WeakSet<object>();

async function withXdbTimeout(work: Promise<void>, ms: number): Promise<void> {
  if (!ms || ms <= 0) return work;
  let t: NodeJS.Timeout | undefined;
  try {
    await Promise.race([work, new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`xdb outbox handler timeout after ${ms} ms`)), ms); t.unref?.(); })]);
  } finally { if (t) clearTimeout(t); }
}

async function processXdbOutboxLease(c: any, deliver: (row: { id: string; type: string; target: string; payload: any }) => Promise<void>, limit: number, relay: OutboxRelayConfig, opts?: { owner?: string; token?: string; excludeTypes?: readonly string[] }): Promise<{ processed: number; sent: number; failed: number; dead: number }> {
  const owner = opts?.owner ?? newOutboxOwnerId();
  const token = opts?.token ?? randomUUID();
  let dead = 0;
  const exhausted = await expireExhaustedOutboxLeases(c, outboxAttemptCaps(relay), 'only-xdb', undefined, opts?.excludeTypes);
  for (const r of exhausted) {
    dead++;
    // Q-715 slice 2: an audit event at the cap is QUARANTINED (outstanding, operator-visible), never DEAD; other types keep DEAD.
    if (isAuditOutboxType(r.type)) relayLog.warn(`outbox ${r.id} ${r.type} QUARANTINED after ${r.attempts} attempts (lease expired at the attempt cap)`);
    else relayLog.error(`outbox ${r.id} ${r.type} DEAD after ${r.attempts} attempts (lease expired at the attempt cap)`);
  }
  const rows = await claimBatch(c, { limit, leaseMs: relay.leaseMs, owner, token, caps: outboxAttemptCaps(relay), target: 'only-xdb', excludeTypes: opts?.excludeTypes, fair: true });
  if (!rows.length) return { processed: 0, sent: 0, failed: 0, dead };
  const hb = setInterval(() => { void extendOutboxLease(c, token, relay.leaseMs).catch((e) => relayLog.warn(`xdb outbox lease heartbeat failed: ${String((e as Error)?.message ?? e)}`)); }, Math.max(20, Math.floor(relay.leaseMs / 3)));
  hb.unref?.();
  let sent = 0, failed = 0;
  const lost = (row: { id: string; type: string }) => relayLog.warn(`outbox lease lost: ${row.id} ${row.type} (owner ${owner}) — another instance owns the row; this completion was dropped`);
  try {
    for (const row of rows) {
      const attempts = Number(row.attempts); // already incremented by the claim
      try {
        await withXdbTimeout(deliver({ id: row.id, type: row.type, target: row.target, payload: row.payload }), relay.handlerTimeoutMs);
        if (!(await completeClaimSent(c, { id: row.id, token }))) { lost(row); continue; }
        sent++;
      } catch (err) {
        const msg = String(err instanceof Error ? err.message : err).slice(0, 500);
        const policy = retryPolicyFor(row.type, relay);
        const isDead = attempts >= policy.attemptCap;
        const backoff = retryDelayMs(policy, attempts, relay.jitter);
        // Q-715 slice 2: audit rows retry or QUARANTINE (never DEAD); other xdb types keep the exact previous DEAD rule.
        const decision = decideOutboxFailure({
          type: row.type, attempts, failure: err, now: new Date(), attemptCap: policy.attemptCap, backoffCapMs: policy.backoffCapMs,
          generic: { dead: isDead, delayMs: backoff },
        });
        if (!(await completeClaimFailed(c, { id: row.id, token, dead: decision.dead, error: msg, backoffMs: decision.delayMs, ...(decision.audit ? { status: decision.status } : {}) }))) { lost(row); continue; }
        if (decision.quarantined) { dead++; relayLog.warn(`outbox ${row.id} ${row.type} QUARANTINED after ${attempts} attempts (${decision.reason})`); }
        else if (decision.dead) { dead++; relayLog.error(`outbox ${row.id} ${row.type} DEAD after ${attempts} attempts`); }
        else failed++;
      }
    }
  } finally { clearInterval(hb); }
  return { processed: rows.length, sent, failed, dead };
}
