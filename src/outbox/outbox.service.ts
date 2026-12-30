import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma } from '@kiorly/prisma-client';
import { randomUUID } from 'node:crypto';
import { cfg } from '../common/config';
import { PrismaService, Tx } from '../prisma/prisma.service';
import { INTERNAL_CONTRACT_EVENTS, RECORD_ONLY_EVENTS } from './internal-events';
import { NonRetryableOutboxError, OutboxCancelledError, outboxAttemptCaps, retryDelayMs, retryPolicyFor } from './outbox-retry-policy';
import { OUTBOX_DEAD_STATUSES, decideOutboxFailure, isAuditOutboxType } from './outbox-audit-delivery';
import {
  OUTBOX_LEASE_COLUMNS,
  OutboxClaimClient,
  OutboxRelayConfig,
  OutboxTargetFilter,
  ClaimedOutboxRow,
  claimBatch,
  completeClaimFailed,
  completeClaimSent,
  countForeignOutboxTypes,
  expireExhaustedOutboxLeases,
  extendOutboxLease,
  isSplitDataMode,
  newOutboxOwnerId,
  outboxLeaseSchemaError,
  outboxRelayConfig,
  probeOutboxLeaseColumns,
  resetOutboxRowForReplay,
} from './outbox-claim';

export { backoffMs, backoffJitteredMs, OUTBOX_LEASE_COLUMNS, outboxRelayConfig } from './outbox-claim';
export { NonRetryableOutboxError, registerOutboxRetryPolicy, retryPolicyFor } from './outbox-retry-policy';
export type { OutboxClaimMode, OutboxRelayConfig, OutboxTargetFilter } from './outbox-claim';

export const OUTBOX_MAX_ATTEMPTS = 8;
export type OutboxHandler = (event: { id: string; type: string; aggregateId: string; target: string; payload: any; attempts: number; idempotencyKey?: string }) => Promise<void>;

export interface EnqueueInput {
  type: string;
  aggregateType: string;
  aggregateId: string;
  payload: Record<string, unknown>;
  target?: string;
  dedupeKey?: string;
}

export interface OutboxRelayStats {
  enabled: boolean;
  mode: 'off' | 'lease' | 'auto';
  effectiveMode: 'off' | 'lease';
  ownerId: string;
  reason: string;
  lastTickAt: number | null;
  lastClaimAt: number | null;
  leasedNow: number;
  leaseLost: number;
  deduped: number;
  ready: boolean;
  degraded: boolean;
  /** Claim scope of this relay (`handled`: only types with a local handler; `all`: legacy). */
  scope: 'handled' | 'all';
  /** Due rows of types this process has no handler for, by type, as of the last census (left PENDING for their owner; empty in `all` scope). */
  foreignSkipped: Record<string, number>;
}

/**
 * Timer factory kept in THIS file so the job scheduler derives the name `outbox/outbox.service` (JOBS_ONLY / JOBS_EXCLUDE / JOBS_RELAY select it by that name).
 */
export function startOutboxRelayTimer(handler: () => void, intervalMs: number): NodeJS.Timeout {
  return setInterval(handler, intervalMs);
}

/**
 * Transactional outbox (KX-09 §01): rows are written in the same DB transaction as the state change (pass the `tx`), dispatched by a 5 s loop
 * (`OUTBOX_POLL_INTERVAL_MS`) with exponential backoff, DEAD after 8 attempts.
 *
 * AH-C5 claim/lease (design OUTBOX_RELAY_LEASE_DESIGN_2026-12-23): `OUTBOX_CLAIM_MODE=off` (default) keeps the original findMany-then-run path
 * byte for byte. `lease` claims rows with a lease (FOR UPDATE SKIP LOCKED, attempts incremented at claim, heartbeat, fencing on completion, handler
 * timeout, bounded concurrency, per-target fairness, jittered backoff) and refuses to start when the three lease columns are absent. `auto` uses
 * lease when the columns exist and falls back to off with a warning otherwise.
 */
@Injectable()
export class OutboxService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('outbox');
  private handlers = new Map<string, OutboxHandler>();
  private appRegistered = new Set<string>();
  private timer?: NodeJS.Timeout;
  private firstTick?: NodeJS.Timeout;
  private disposed = false;
  private tickInFlight = false;
  /** Stable relay instance id recorded in claimedBy (hostname:pid:rand). */
  readonly ownerId = newOutboxOwnerId();
  private readonly relayCfg: OutboxRelayConfig;
  private effectiveMode: 'off' | 'lease' = 'off';
  private columnsResolved = false;
  private columnsCheck?: Promise<{ missing: string[]; error?: unknown }>;
  private autoFellBack = false;
  private autoWarned = false;
  private loggedRefusal = false;
  private relayRefusedReason?: string;
  private relayEnabled = false;
  private relayReady = true;
  private relayReason?: string;
  private lastTickAt: number | null = null;
  private lastClaimAt: number | null = null;
  private leaseLost = 0;
  private deduped = 0;
  private foreignSkipped: Record<string, number> = {};
  private lastForeignCheckAt = 0;

  constructor(private readonly prisma: PrismaService) {
    this.relayCfg = outboxRelayConfig();
    for (const t of [...INTERNAL_CONTRACT_EVENTS, ...RECORD_ONLY_EVENTS]) this.handlers.set(t, async () => undefined); // G-P1-02: record-only, no subscriber yet (see internal-events.ts)
  }

  /** Effective claim mode of this instance after the schema probe ('off' until a lease/auto probe succeeds). */
  get claimMode(): 'off' | 'lease' {
    return this.cfg().mode === 'off' ? 'off' : this.effectiveMode;
  }
  private cfg() { return this.relayCfg; }
  private get claimClient(): OutboxClaimClient { return this.prisma as unknown as OutboxClaimClient; }

  register(type: string, handler: OutboxHandler) {
    if (this.appRegistered.has(type)) {
      const msg = `outbox handler for ${type} registered twice; the second registration replaces the first`;
      this.log.warn(msg);
      if (process.env.NODE_ENV === 'test') throw new Error(msg);
    }
    this.appRegistered.add(type);
    this.handlers.set(type, handler);
  }

  /**
   * Register a local-state handler that runs at most once per outbox row through the existing InboxEvent table (unique consumer+eventId, same pattern
   * as consumeOnce in cross-db-events). A redelivery of a row whose first delivery already committed the inbox row is skipped as DUPLICATE and the
   * outbox row is still marked SENT. The handler does not receive the transaction client today; handlers whose own writes are not keyed should move
   * into the same transaction when a product adopts this.
   */
  registerOnce(type: string, consumer: string, handler: OutboxHandler, opts?: { sourceDb?: string }) {
    this.register(type, async (event) => {
      const prisma = this.prisma as any;
      if (!prisma?.$transaction || !prisma?.inboxEvent) throw new Error('outbox registerOnce needs an InboxEvent-capable Prisma client');
      const outcome: 'APPLIED' | 'DUPLICATE' = await prisma.$transaction(async (tx: any) => {
        const ins = await tx.inboxEvent.createMany({
          data: [{ consumer, eventId: event.id, sourceDb: opts?.sourceDb ?? 'PLATFORM', type: event.type, payload: (event.payload ?? {}) as never }],
          skipDuplicates: true,
        });
        if (ins.count === 0) return 'DUPLICATE';
        await handler(event);
        await tx.inboxEvent.update({ where: { consumer_eventId: { consumer, eventId: event.id } }, data: { status: 'PROCESSED', processedAt: new Date() } });
        return 'APPLIED';
      }, { timeout: 30_000 });
      if (outcome === 'DUPLICATE') {
        this.deduped++;
        this.log.warn(`outbox duplicate delivery skipped: ${type} ${event.id} (consumer ${consumer})`);
      }
    });
  }

  async enqueue(client: Tx | PrismaService, e: EnqueueInput) {
    if (e.dedupeKey) {
      // ON CONFLICT DO NOTHING: a duplicate key must not raise inside the caller's transaction (Postgres aborts the whole transaction after a unique violation, even when the error is caught)
      const made = await client.outboxEvent.createMany({
        data: [{ type: e.type, aggregateType: e.aggregateType, aggregateId: e.aggregateId, target: e.target ?? 'INTERNAL', payload: e.payload as Prisma.InputJsonValue, dedupeKey: e.dedupeKey }],
        skipDuplicates: true,
      });
      if (made.count === 0) return null; // already enqueued
      return client.outboxEvent.findUnique({ where: { dedupeKey: e.dedupeKey } });
    }
    try {
      return await client.outboxEvent.create({
        data: { type: e.type, aggregateType: e.aggregateType, aggregateId: e.aggregateId, target: e.target ?? 'INTERNAL', payload: e.payload as Prisma.InputJsonValue, dedupeKey: e.dedupeKey },
      });
    } catch (err) {
      if (e.dedupeKey && err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return null; // already enqueued
      throw err;
    }
  }

  /** Resolve whether this instance uses the lease path; probes the schema once (memoized). Throws the clear schema error in mode lease when columns are absent. */
  private async resolveLease(): Promise<boolean> {
    if (this.relayCfg.mode === 'off') { this.effectiveMode = 'off'; this.columnsResolved = true; return false; }
    if (!this.columnsCheck) {
      this.columnsCheck = probeOutboxLeaseColumns(this.claimClient).then(
        (missing) => ({ missing }),
        (error) => ({ missing: [...OUTBOX_LEASE_COLUMNS] as string[], error }),
      );
    }
    const { missing, error } = await this.columnsCheck;
    this.columnsResolved = true;
    if (!error && missing.length === 0) { this.effectiveMode = 'lease'; this.relayReady = true; return true; }
    if (this.relayCfg.mode === 'lease') {
      const detail = error
        ? `OUTBOX_CLAIM_MODE=lease could not verify the OutboxEvent lease columns (claimedBy, claimToken, leaseExpiresAt): ${String((error as Error)?.message ?? error)}`
        : outboxLeaseSchemaError(missing);
      this.effectiveMode = 'off'; this.relayReady = false; this.relayRefusedReason = detail;
      if (!this.loggedRefusal) { this.loggedRefusal = true; this.log.error(detail); }
      throw new Error(detail);
    }
    // auto: use off with a warning when the new schema is not there yet
    this.autoFellBack = true; this.effectiveMode = 'off'; this.relayReady = true;
    if (!this.autoWarned) {
      this.autoWarned = true;
      this.log.warn(`OUTBOX_CLAIM_MODE=auto: ${error ? 'lease-column probe failed' : `lease columns missing (${missing.join(', ')})`}; falling back to claim mode off — duplicate delivery stays possible across relays until the product migration is applied`);
    }
    return false;
  }

  /** Types this process can deliver (every registered handler, including the record-only ones). Evaluated per pass: modules register at boot. */
  private handledTypes(): string[] { return [...this.handlers.keys()]; }
  private scopeTypes(): string[] | undefined { return this.relayCfg.scope === 'all' ? undefined : this.handledTypes(); }

  /**
   * W478: rows this relay does not handle are NOT claimed and NOT attempted (they stay PENDING for the owning service). Count them at most every
   * OUTBOX_FOREIGN_CHECK_MS and log one line per type: a foreign type nobody handles shows up here and in the lag alert instead of silently burning attempts.
   */
  private async noteForeignTypes(): Promise<void> {
    if (this.relayCfg.scope === 'all') return;
    const now = Date.now();
    if (this.lastForeignCheckAt && now - this.lastForeignCheckAt < this.relayCfg.foreignCheckMs) return;
    this.lastForeignCheckAt = now;
    try {
      const counts = await countForeignOutboxTypes(this.claimClient, this.handledTypes());
      for (const [type, n] of Object.entries(counts)) {
        if (!(type in this.foreignSkipped) || this.foreignSkipped[type] !== n) this.log.warn(`outbox skipped foreign type ${type}: ${n} due row(s) left for the service that owns the handler (owner ${this.ownerId})`);
      }
      this.foreignSkipped = counts;
    } catch (e) { this.log.warn(`outbox foreign-type census failed: ${String((e as Error)?.message ?? e)}`); }
  }

  async processBatch(limit?: number): Promise<{ processed: number; sent: number; failed: number; dead: number }> {
    const lease = await this.resolveLease();
    const result = lease ? await this.processBatchLease(limit ?? this.relayCfg.batchSize) : await this.processBatchOff(limit ?? 50);
    await this.noteForeignTypes();
    return result;
  }

  /** OUTBOX_CLAIM_MODE=off: the original path, unchanged. */
  private async processBatchOff(limit: number): Promise<{ processed: number; sent: number; failed: number; dead: number }> {
    const types = this.scopeTypes();
    const rows = await this.prisma.outboxEvent.findMany({
      where: { status: { in: ['PENDING', 'FAILED'] }, nextAttemptAt: { lte: new Date(Date.now() + 50) }, ...(types ? { type: { in: types } } : {}) },
      orderBy: [{ aggregateId: 'asc' }, { createdAt: 'asc' }],
      take: limit,
    });
    let sent = 0, failed = 0, dead = 0;
    for (const row of rows) {
      const r = await this.deliverOne(row);
      if (r === 'sent') sent++;
      else if (r === 'dead') dead++;
      else failed++;
    }
    return { processed: rows.length, sent, failed, dead };
  }

  /** Lease path: claim a batch under one fencing token, heartbeat while it runs, deliver with bounded concurrency. */
  private async processBatchLease(limit: number): Promise<{ processed: number; sent: number; failed: number; dead: number }> {
    const c = this.relayCfg;
    const token = randomUUID();
    const target = this.targetFilter();
    let dead = 0;
    // Rows already at the attempt cap whose lease is gone are DEAD: a poison row that kills the process on every claim still terminates.
    const types = this.scopeTypes();
    const exhausted = await expireExhaustedOutboxLeases(this.claimClient, outboxAttemptCaps(c), target, types);
    for (const r of exhausted) {
      dead++;
      // Q-715 slice 2: an audit event at the cap is QUARANTINED (outstanding, operator-visible), never DEAD; other types keep DEAD.
      if (isAuditOutboxType(r.type)) this.log.warn(`outbox ${r.id} ${r.type} QUARANTINED after ${r.attempts} attempts (lease expired at the attempt cap)`);
      else this.log.error(`outbox ${r.id} ${r.type} DEAD after ${r.attempts} attempts (lease expired at the attempt cap)`);
    }
    const rows = await claimBatch(this.claimClient, { limit, leaseMs: c.leaseMs, owner: this.ownerId, token, caps: outboxAttemptCaps(c), target, fair: true, ...(types ? { types } : {}) });
    if (rows.length) this.lastClaimAt = Date.now();
    if (!rows.length) return { processed: 0, sent: 0, failed: 0, dead };
    let hb: NodeJS.Timeout | undefined;
    hb = setInterval(() => {
      void extendOutboxLease(this.claimClient, token, c.leaseMs).catch((e) => this.log.warn(`outbox lease heartbeat failed: ${String((e as Error)?.message ?? e)}`));
    }, Math.max(20, Math.floor(c.leaseMs / 3)));
    hb.unref?.();
    const counts = { sent: 0, failed: 0, dead: 0, lost: 0 };
    try {
      const workers = Math.max(1, Math.min(c.concurrency, rows.length));
      let next = 0;
      const work = async () => {
        for (;;) {
          const i = next++;
          if (i >= rows.length) return;
          counts[await this.deliverClaimed(rows[i]!, token)]++;
        }
      };
      await Promise.all(Array.from({ length: workers }, () => work()));
    } finally { clearInterval(hb); }
    return { processed: rows.length, sent: counts.sent, failed: counts.failed, dead: dead + counts.dead };
  }

  private targetFilter(): OutboxTargetFilter {
    // SPLIT mode: the xdb pass owns target LIKE 'DB:%' rows across the per-database clients; the monolith relay leaves them alone (design T12).
    return isSplitDataMode() ? 'exclude-xdb' : 'all';
  }

  private async withHandlerTimeout(work: Promise<void>): Promise<void> {
    const ms = this.relayCfg.handlerTimeoutMs;
    if (!ms || ms <= 0) return work;
    let t: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        work,
        new Promise<never>((_, rej) => { t = setTimeout(() => rej(new Error(`outbox handler timeout after ${ms} ms`)), ms); t.unref?.(); }),
      ]);
    } finally { if (t) clearTimeout(t); }
  }

  private noteLeaseLost(row: { id: string; type: string }) {
    this.leaseLost++;
    this.log.warn(`outbox lease lost: ${row.id} ${row.type} (owner ${this.ownerId}) — another instance owns the row; this completion was dropped`);
  }

  private async deliverClaimed(row: ClaimedOutboxRow, token: string): Promise<'sent' | 'failed' | 'dead' | 'lost'> {
    const handler = this.handlers.get(row.type);
    const attempts = Number(row.attempts); // already incremented by the claim
    let failure: unknown;
    let failed = false;
    try {
      if (!handler) throw new Error(`no handler registered for ${row.type}`);
      await this.withHandlerTimeout(handler({ id: row.id, type: row.type, aggregateId: row.aggregateId, target: row.target, payload: row.payload, attempts, idempotencyKey: `outbox:${row.id}` }));
    } catch (err) { failed = true; failure = err; }
    if (!failed) {
      const ok = await completeClaimSent(this.claimClient, { id: row.id, token });
      if (!ok) { this.noteLeaseLost(row); return 'lost'; }
      return 'sent';
    }
    const msg = String(failure instanceof Error ? failure.message : failure).slice(0, 500);
    const policy = retryPolicyFor(row.type, this.relayCfg);
    const nonRetryable = failure instanceof NonRetryableOutboxError;
    const cancelled = failure instanceof OutboxCancelledError;
    const isDead = cancelled || nonRetryable || attempts >= policy.attemptCap;
    const backoff = retryDelayMs(policy, attempts, this.relayCfg.jitter);
    // Q-715 slice 2: ONE audit-aware decision. Audit rows are FAILED (retry, capped-jitter backoff) or QUARANTINED, never DEAD; every other type
    // gets the same generic outcome as before (byte-identical: DEAD on non-retryable/cancel/cap, else FAILED with the existing backoff).
    const decision = decideOutboxFailure({
      type: row.type, attempts, failure, now: new Date(), attemptCap: policy.attemptCap, backoffCapMs: policy.backoffCapMs,
      generic: { dead: isDead, delayMs: cancelled ? 0 : backoff },
    });
    const ok = await completeClaimFailed(this.claimClient, {
      id: row.id, token, dead: decision.dead, error: msg, backoffMs: decision.delayMs, ...(decision.audit ? { status: decision.status } : {}),
    });
    if (!ok) { this.noteLeaseLost(row); return 'lost'; }
    if (decision.audit) {
      if (decision.quarantined) { this.log.warn(`outbox ${row.id} ${row.type} QUARANTINED after ${attempts} attempts (${decision.reason})`); return 'dead'; }
      return 'failed';
    }
    if (cancelled) {
      // A cancel is a completion, not a failed attempt: the claim already incremented attempts, hand that attempt back.
      await this.prisma.outboxEvent.updateMany({ where: { id: row.id, status: 'DEAD', lastError: msg }, data: { attempts: { decrement: 1 } } }).catch(() => undefined);
      this.log.log(`outbox ${row.id} ${row.type} cancelled (${msg})`);
      return 'dead';
    }
    if (isDead) { this.log.error(`outbox ${row.id} ${row.type} DEAD after ${attempts} attempts${nonRetryable ? ' (non-retryable)' : ''}`); return 'dead'; }
    return 'failed';
  }

  /** OUTBOX_CLAIM_MODE=off delivery, unchanged. */
  private async deliverOne(row: { id: string; type: string; aggregateId: string; target: string; payload: unknown; attempts: number }): Promise<'sent' | 'failed' | 'dead'> {
    const handler = this.handlers.get(row.type);
    try {
      if (!handler) throw new Error(`no handler registered for ${row.type}`);
      await handler({ ...row, payload: row.payload, idempotencyKey: `outbox:${row.id}` });
      await this.prisma.outboxEvent.update({ where: { id: row.id }, data: { status: 'SENT', sentAt: new Date(), attempts: row.attempts + 1, lastError: null } });
      return 'sent';
    } catch (err) {
      const attempts = row.attempts + 1;
      const policy = retryPolicyFor(row.type, this.relayCfg); // OUTBOX_MAX_ATTEMPTS (default 8) unless the type has its own policy
      const nonRetryable = err instanceof NonRetryableOutboxError;
      const cancelled = err instanceof OutboxCancelledError;
      const isDead = cancelled || nonRetryable || attempts >= policy.attemptCap;
      const decision = decideOutboxFailure({
        type: row.type, attempts, failure: err, now: new Date(), attemptCap: policy.attemptCap, backoffCapMs: policy.backoffCapMs,
        generic: { dead: isDead, delayMs: cancelled ? 0 : retryDelayMs(policy, attempts, false) }, // claim-mode-off backoff is the existing un-jittered one
      });
      await this.prisma.outboxEvent.update({
        where: { id: row.id },
        data: { status: decision.status, attempts: decision.audit ? attempts : (cancelled ? row.attempts : attempts), lastError: String(err instanceof Error ? err.message : err).slice(0, 500), nextAttemptAt: new Date(Date.now() + decision.delayMs) },
      });
      if (decision.audit) {
        if (decision.quarantined) this.log.warn(`outbox ${row.id} ${row.type} QUARANTINED after ${attempts} attempts (${decision.reason})`);
        return decision.quarantined ? 'dead' : 'failed';
      }
      if (cancelled) this.log.log(`outbox ${row.id} ${row.type} cancelled (${String(err instanceof Error ? err.message : err).slice(0, 120)})`);
      else if (isDead) this.log.error(`outbox ${row.id} ${row.type} DEAD after ${attempts} attempts${nonRetryable ? ' (non-retryable)' : ''}`);
      return isDead ? 'dead' : 'failed';
    }
  }

  /** Ops replay (KXM-OP-03). Resets DEAD/FAILED/QUARANTINED rows and delivers immediately. In lease mode the row is reset (lease cleared) and re-claimed through the same primitive, so an ops replay cannot race the relay. */
  async replay(id: string): Promise<{ ok: boolean; status?: string }> {
    const lease = await this.resolveLease();
    if (!lease) {
      const row = await this.prisma.outboxEvent.findUnique({ where: { id } });
      if (!row) return { ok: false };
      await this.prisma.outboxEvent.update({ where: { id }, data: { status: 'PENDING', attempts: 0, nextAttemptAt: new Date() } });
      const fresh = await this.prisma.outboxEvent.findUniqueOrThrow({ where: { id } });
      await this.deliverOne(fresh);
      const after = await this.prisma.outboxEvent.findUniqueOrThrow({ where: { id } });
      return { ok: true, status: after.status };
    }
    const row = await this.prisma.outboxEvent.findUnique({ where: { id } });
    if (!row) return { ok: false };
    const token = randomUUID();
    await resetOutboxRowForReplay(this.claimClient, id);
    const claimed = await claimBatch(this.claimClient, { limit: 1, leaseMs: this.relayCfg.leaseMs, owner: this.ownerId, token, caps: outboxAttemptCaps(this.relayCfg), target: 'all', ids: [id], fair: false });
    if (claimed.length) await this.deliverClaimed(claimed[0]!, token);
    const after = await this.prisma.outboxEvent.findUniqueOrThrow({ where: { id } });
    return { ok: true, status: after.status };
  }

  list(q: { status?: string; type?: string; take?: number }) {
    // Q-715 slice 2: the dead-letter filter ("DEAD") also returns QUARANTINED audit rows, so an operator listing dead letters cannot miss them; any
    // other status stays an exact match (and "QUARANTINED" can be requested on its own).
    const statusWhere = !q.status ? {} : q.status === 'DEAD' ? { status: { in: [...OUTBOX_DEAD_STATUSES] } } : { status: q.status };
    return this.prisma.outboxEvent.findMany({ where: { ...statusWhere, ...(q.type ? { type: q.type } : {}) }, orderBy: { createdAt: 'desc' }, take: Math.min(q.take ?? 50, 200) });
  }

  async stats(): Promise<{ pending: number; failed: number; dead: number; lagMs: number; lagAlert: boolean; relay: OutboxRelayStats }> {
    const [pending, failed, dead, oldest] = await Promise.all([
      this.prisma.outboxEvent.count({ where: { status: 'PENDING' } }),
      this.prisma.outboxEvent.count({ where: { status: 'FAILED' } }),
      this.prisma.outboxEvent.count({ where: { status: { in: [...OUTBOX_DEAD_STATUSES] } } }), // Q-715 slice 2: dead includes QUARANTINED audit rows
      this.prisma.outboxEvent.findFirst({ where: { status: { in: ['PENDING', 'FAILED'] } }, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
    ]);
    const lagMs = oldest ? Date.now() - oldest.createdAt.getTime() : 0;
    const lagAlert = lagMs > 2 * 60_000;
    if (this.relayCfg.mode !== 'off' && !this.columnsResolved) { try { await this.resolveLease(); } catch { /* relay refused; reported in relay.ready/reason */ } }
    const leaseActive = this.effectiveMode === 'lease';
    let leasedNow = 0;
    if (leaseActive) {
      try {
        const rows = await this.claimClient.$queryRawUnsafe<Array<{ n: number | bigint }>>(`SELECT COUNT(*)::int AS n FROM "OutboxEvent" WHERE status IN ('PENDING','FAILED') AND "leaseExpiresAt" > now()`);
        leasedNow = Number(rows[0]?.n ?? 0);
      } catch { leasedNow = 0; }
    }
    const reason = this.relayReason
      ?? (this.relayRefusedReason ? `claim mode lease refused: ${this.relayRefusedReason}` : this.autoFellBack ? 'claim mode off (auto fallback: lease columns missing)' : `claim mode ${this.relayCfg.mode === 'off' ? 'off' : this.cfg().mode}`);
    const relay: OutboxRelayStats = {
      enabled: this.relayEnabled,
      mode: this.relayCfg.mode,
      effectiveMode: leaseActive ? 'lease' : 'off',
      ownerId: this.ownerId,
      reason,
      lastTickAt: this.lastTickAt,
      lastClaimAt: this.lastClaimAt,
      leasedNow,
      leaseLost: this.leaseLost,
      deduped: this.deduped,
      ready: this.relayReady,
      degraded: !this.relayEnabled && (lagAlert || !this.relayReady),
      scope: this.relayCfg.scope,
      foreignSkipped: { ...this.foreignSkipped },
    };
    return { pending, failed, dead, lagMs, lagAlert, relay };
  }

  /**
   * One scheduler tick. The in-process overlap guard returns immediately when the previous processBatch is still pending (the claim already makes
   * overlap safe across instances; this saves pool connections). The wrapper keeps the name `outbox/outbox.service` for JOBS_* selection.
   */
  async runScheduledTick(): Promise<void> {
    if (this.tickInFlight) return;
    this.tickInFlight = true;
    this.lastTickAt = Date.now();
    try { await this.processBatch(); }
    catch (e) { this.log.error(e); }
    finally { this.tickInFlight = false; }
  }

  async onModuleInit(): Promise<void> {
    const poll = Math.max(250, Number(process.env.OUTBOX_POLL_INTERVAL_MS ?? 5_000) || 5_000);
    if (this.relayCfg.mode !== 'off') { try { await this.resolveLease(); } catch { /* logged in resolveLease; relay refused below */ } }
    if (!cfg().jobsEnabled) {
      this.relayEnabled = false; this.relayReason = 'JOBS_ENABLED=false';
      this.log.log(`outbox relay OFF (${this.relayReason})`);
      return;
    }
    if (this.relayCfg.mode === 'lease' && !this.relayReady) {
      this.relayEnabled = false; this.relayReason = `claim mode lease refused: ${this.relayRefusedReason ?? 'lease columns missing'}`;
      this.log.error(`outbox relay OFF (${this.relayReason})`);
      return;
    }
    this.relayEnabled = true;
    if (this.effectiveMode === 'lease') {
      this.relayReason = `claim mode lease (owner ${this.ownerId}, lease ${this.relayCfg.leaseMs} ms, batch ${this.relayCfg.batchSize}, concurrency ${this.relayCfg.concurrency}, timeout ${this.relayCfg.handlerTimeoutMs} ms)`;
    } else {
      this.relayReason = this.autoFellBack ? 'claim mode off (auto fallback: lease columns missing)' : 'claim mode off';
    }
    this.log.log(`outbox relay ON (${this.relayReason})`);
    const start = () => {
      if (this.disposed) return;
      this.timer = startOutboxRelayTimer(() => void this.runScheduledTick(), poll); // 5 s by default; a private test stack sets OUTBOX_POLL_INTERVAL_MS
      this.timer.unref?.();
    };
    if (this.effectiveMode === 'lease' && this.relayCfg.jitter) {
      // random first-tick delay in [0, poll): relays of different instances are permanently phase-shifted instead of ticking in lockstep
      this.firstTick = setTimeout(start, Math.floor(Math.random() * poll));
      this.firstTick.unref?.();
    } else start();
  }

  onModuleDestroy() {
    this.disposed = true;
    if (this.firstTick) clearTimeout(this.firstTick);
    if (this.timer) clearInterval(this.timer);
  }
}
