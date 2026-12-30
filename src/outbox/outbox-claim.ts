/**
 * AH-C5 (C5-01/02/03) shared outbox claim primitive. One place owns the raw SQL that claims a batch of OutboxEvent rows with a lease, extends the lease
 * (heartbeat), completes or fails a claim with fencing, and expires rows that reached the attempt cap.
 *
 * Used by OutboxService (the monolith relay) and processXdbOutbox (the per-database SPLIT pass); OwnerAccessOutbox can adopt it later (the design's
 * phase 3). Raw SQL through $queryRawUnsafe/$executeRawUnsafe keeps this package compiling against product schemas that do NOT yet carry the three
 * nullable lease columns (`claimedBy`, `claimToken`, `leaseExpiresAt`): the columns are probed at boot and OUTBOX_CLAIM_MODE=off stays the default,
 * byte-for-byte the old findMany-then-run path.
 *
 * Time source is the DATABASE clock (now()), not the instance clock, so skew cannot shorten a lease. `attempts` is incremented AT CLAIM: a handler that
 * kills the process still walks toward DEAD.
 */
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { resolveDataSplit } from '../prisma/data-split/data-split-config';
import { AUDIT_OUTBOX_TYPE } from './outbox-audit-delivery';

export type OutboxClaimMode = 'off' | 'lease' | 'auto';
export type OutboxTargetFilter = 'all' | 'exclude-xdb' | 'only-xdb';
/**
 * Which rows a relay may claim (W478). `handled` (default): only rows whose `type` has a handler registered in THIS process, so two services that
 * share one database (TEST today, before the AH-C2 split) never burn each other's attempts: a foreign row stays PENDING for its owner. `all` restores
 * the pre-W478 behaviour (claim every row, a row without a local handler fails and walks to DEAD).
 */
export type OutboxClaimScope = 'handled' | 'all';
export const OUTBOX_LEASE_COLUMNS = ['claimedBy', 'claimToken', 'leaseExpiresAt'] as const;

export interface OutboxRelayConfig {
  mode: OutboxClaimMode;
  leaseMs: number;
  handlerTimeoutMs: number;
  /** Batch size used when the caller does not pass an explicit limit; only the lease path defaults to 10 (off keeps 50). */
  batchSize: number;
  concurrency: number;
  jitter: boolean;
  maxAttempts: number;
  /** OUTBOX_CLAIM_SCOPE: `handled` (default) or `all` (kill switch back to the old behaviour). */
  scope: OutboxClaimScope;
  /** OUTBOX_FOREIGN_CHECK_MS: minimum gap between two foreign-type counts (default 60 s; 0 = every pass, for tests). */
  foreignCheckMs: number;
}

const intEnv = (raw: string | undefined, fallback: number, min = 1): number => {
  const n = Number(raw);
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
};

/** Parse the outbox relay environment. Defaults: mode off (today's code path), lease 60 s (> the 30.45 s worst-case port chain), handler timeout 45 s, batch 10, concurrency 4. */
export function outboxRelayConfig(env: NodeJS.ProcessEnv = process.env): OutboxRelayConfig {
  const rawMode = (env.OUTBOX_CLAIM_MODE ?? 'off').trim().toLowerCase();
  if (rawMode !== 'off' && rawMode !== 'lease' && rawMode !== 'auto') {
    throw new Error(`OUTBOX_CLAIM_MODE must be one of off, lease, auto (got "${env.OUTBOX_CLAIM_MODE}")`);
  }
  const rawScope = (env.OUTBOX_CLAIM_SCOPE ?? 'handled').trim().toLowerCase();
  if (rawScope !== 'handled' && rawScope !== 'all') {
    throw new Error(`OUTBOX_CLAIM_SCOPE must be one of handled, all (got "${env.OUTBOX_CLAIM_SCOPE}")`);
  }
  return {
    mode: rawMode,
    leaseMs: intEnv(env.OUTBOX_LEASE_MS, 60_000, 100),
    handlerTimeoutMs: intEnv(env.OUTBOX_HANDLER_TIMEOUT_MS, 45_000, 1),
    batchSize: intEnv(env.OUTBOX_BATCH_SIZE, 10, 1),
    concurrency: intEnv(env.OUTBOX_CONCURRENCY, 4, 1),
    jitter: (env.OUTBOX_JITTER ?? 'on').trim().toLowerCase() !== 'off',
    maxAttempts: intEnv(env.OUTBOX_MAX_ATTEMPTS, 8, 1),
    scope: rawScope,
    foreignCheckMs: intEnv(env.OUTBOX_FOREIGN_CHECK_MS, 60_000, 0),
  };
}

/** Stable relay instance id recorded in claimedBy / used to tell two relays apart: hostname:pid:rand. */
export const newOutboxOwnerId = (): string => `${hostname()}:${process.pid}:${randomBytes(4).toString('hex')}`;

/** Keep exported backoffMs unchanged (owner-access-outbox and cross-db-events import it). */
export const backoffMs = (attempts: number) => backoffMsCapped(attempts);
/** Same curve with a per-type cap (P12-02-4b); backoffMs keeps its one-argument signature because callers pass it straight to Array.map. */
export const backoffMsCapped = (attempts: number, capMs = 300_000) => Math.min(capMs, 1_000 * 2 ** Math.max(0, attempts));

/** Equal jitter: base/2 + rng()*base/2, capped at 300 s (or the per-type backoff cap, P12-02-4b). Deterministic with an injected rng. */
export const backoffJitteredMs = (attempts: number, rng: () => number = Math.random): number => backoffJitteredMsCapped(attempts, rng);
export const backoffJitteredMsCapped = (attempts: number, rng: () => number = Math.random, capMs = 300_000): number => Math.min(capMs, Math.round(backoffMsCapped(attempts, capMs) / 2 + rng() * (backoffMsCapped(attempts, capMs) / 2)));

/** SPLIT mode (three distinct database clients): the monolith relay must leave `target LIKE 'DB:%'` rows to the per-database xdb pass. */
export function isSplitDataMode(env: NodeJS.ProcessEnv = process.env): boolean {
  try { const c = resolveDataSplit(env); return c.enabled && c.distinct; } catch { return false; }
}

/** The narrow raw-query surface the primitive needs; PrismaService and a split PrismaClient both satisfy it. */
export interface OutboxClaimClient {
  $queryRawUnsafe<T = any>(query: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe?(query: string, ...values: unknown[]): Promise<number>;
}

export interface ClaimedOutboxRow {
  id: string;
  type: string;
  aggregateType: string;
  aggregateId: string;
  target: string;
  payload: unknown;
  status: string;
  attempts: number;
  nextAttemptAt: Date | string;
  lastError: string | null;
  dedupeKey: string | null;
  createdAt: Date | string;
  sentAt: Date | string | null;
  claimedBy?: string | null;
  claimToken?: string | null;
  leaseExpiresAt?: Date | string | null;
}

/** Columns required by lease mode that are missing on the connected database (empty array = schema is ready). */
export async function probeOutboxLeaseColumns(client: Pick<OutboxClaimClient, '$queryRawUnsafe'>): Promise<string[]> {
  const rows = await client.$queryRawUnsafe<Array<{ column_name: string }>>(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'OutboxEvent' AND column_name IN ('claimedBy','claimToken','leaseExpiresAt')`,
  );
  const have = new Set((rows ?? []).map((r) => String(r.column_name)));
  return OUTBOX_LEASE_COLUMNS.filter((c) => !have.has(c));
}

/** Clear, actionable error when OUTBOX_CLAIM_MODE=lease meets an old schema (product repos own the migration). */
export function outboxLeaseSchemaError(missing: string[]): string {
  return `OUTBOX_CLAIM_MODE=lease requires the OutboxEvent lease columns (claimedBy, claimToken, leaseExpiresAt) on the product database; missing: ${missing.join(', ') || 'unknown'}. Apply the product-repo migration for AH-C5 before enabling lease mode (or use OUTBOX_CLAIM_MODE=auto / off). The relay refuses to start in lease mode on the old schema.`;
}

/**
 * Attempt caps the claim SQL applies (P12-02-4b): `fallback` for every type without a policy, `byType` for the registered ones. Built by
 * `outboxAttemptCaps()` in outbox-retry-policy.ts (the only reader of the configured cap).
 */
export interface OutboxAttemptCaps { fallback: number; byType: Record<string, number> }
const DEFAULT_CAPS: OutboxAttemptCaps = { fallback: 8, byType: {} };
/** What `retryPolicyFor` needs from the relay configuration. */
export type OutboxCapSource = Pick<OutboxRelayConfig, 'maxAttempts'>;

/**
 * SQL expression for the cap of the row whose type column is `col`. With no overrides it is just the fallback placeholder (today's statement, byte for
 * byte); with overrides it looks the type up in one unnest of two parameter arrays (values travel as text and are cast, like the other array parameters).
 */
function attemptCapSql(caps: OutboxAttemptCaps, push: (v: unknown) => string): (col: string) => string {
  const fallbackP = push(caps.fallback);
  const types = Object.keys(caps.byType);
  if (!types.length) return () => fallbackP;
  const typesP = push(types);
  const valuesP = push(types.map((t) => String(caps.byType[t])));
  return (col) => `COALESCE((SELECT t.cap::int FROM unnest(${typesP}::text[], ${valuesP}::text[]) AS t(ty, cap) WHERE t.ty = ${col}), ${fallbackP}::int)`;
}

export interface ClaimBatchOptions {
  limit: number;
  leaseMs: number;
  owner: string;
  token: string;
  /** Per-type attempt caps (P12-02-4b). Absent = cap 8 for every type, as before. */
  caps?: OutboxAttemptCaps;
  target?: OutboxTargetFilter;
  /** Claim only these row ids (ops replay). Disables the fairness ranking. */
  ids?: string[];
  /** Claim only rows of these types (W478 handled scope). Absent = every type (the pre-W478 behaviour, and the xdb pass). An empty array claims nothing. */
  types?: readonly string[];
  /** Never claim rows of these types (B4 gate 1: a relay with no subscription for a subscription-only type leaves the row PENDING for its owner). Absent or empty = no exclusion. */
  excludeTypes?: readonly string[];
  /** Per-target fairness (phase 1: cap each target at ceil(limit / activeTargets)); default true. */
  fair?: boolean;
}

/**
 * Claim up to `limit` due rows in ONE statement: UPDATE ... FROM (SELECT ... FOR UPDATE SKIP LOCKED) RETURNING *.
 * Fairness ranks rows per target without locks (window functions cannot share a SELECT level with FOR UPDATE), then locks the chosen ids with SKIP LOCKED.
 * Two concurrent relays get disjoint rows; a row whose lease is still live is invisible to everybody else.
 */
export async function claimBatch(client: Pick<OutboxClaimClient, '$queryRawUnsafe'>, opts: ClaimBatchOptions): Promise<ClaimedOutboxRow[]> {
  const params: unknown[] = [];
  const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
  const limitP = p(opts.limit);
  const ownerP = p(opts.owner);
  const tokenP = p(opts.token);
  const leaseP = p(opts.leaseMs);
  const capOf = attemptCapSql(opts.caps ?? DEFAULT_CAPS, p);
  const target = opts.target ?? 'all';
  let targetClause = '';
  if (target === 'exclude-xdb') targetClause = ` AND target NOT LIKE 'DB:%'`;
  else if (target === 'only-xdb') targetClause = ` AND target LIKE 'DB:%'`;
  let idsClause = '';
  if (opts.ids && opts.ids.length) idsClause = ` AND id = ANY(${p(opts.ids)}::text[])`;

  let typesClause = '';
  if (opts.types) typesClause = ` AND type = ANY(${p([...opts.types])}::text[])`;

  const excludeClause = opts.excludeTypes && opts.excludeTypes.length ? ` AND NOT (type = ANY(${p([...opts.excludeTypes])}::text[]))` : '';
  const where = `status IN ('PENDING','FAILED')
      AND "nextAttemptAt" <= now() + interval '50 milliseconds'
      AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" < now())
      AND attempts < ${capOf('type')}${targetClause}${idsClause}${typesClause}${excludeClause}`;
  const setClause = `SET "claimedBy" = ${ownerP}, "claimToken" = ${tokenP}, "leaseExpiresAt" = now() + (${leaseP} * interval '1 millisecond'), attempts = o.attempts + 1`;
  const fair = (opts.fair ?? true) && !(opts.ids && opts.ids.length);
  const sql = fair
    ? `WITH due AS (
         SELECT id, target, "createdAt",
                ROW_NUMBER() OVER (PARTITION BY target ORDER BY "createdAt", id) AS rn
         FROM "OutboxEvent"
         WHERE ${where}
       ), active AS (SELECT COUNT(DISTINCT target)::int AS n FROM due),
       picked AS (
         SELECT d.id FROM due d CROSS JOIN active a
         WHERE d.rn <= GREATEST(1, CEIL(${limitP}::numeric / GREATEST(a.n, 1)))
         ORDER BY d."createdAt", d.id
         LIMIT ${limitP}
       ), c AS (
         SELECT o.id FROM "OutboxEvent" o
         WHERE o.id IN (SELECT id FROM picked)
           AND o.status IN ('PENDING','FAILED')
           AND (o."leaseExpiresAt" IS NULL OR o."leaseExpiresAt" < now())
           AND o.attempts < ${capOf('o.type')}
         FOR UPDATE SKIP LOCKED
       )
       UPDATE "OutboxEvent" o ${setClause}
       FROM c WHERE o.id = c.id
       RETURNING o.*`
    : `WITH c AS (
         SELECT id FROM "OutboxEvent"
         WHERE ${where}
         ORDER BY "createdAt", id
         LIMIT ${limitP}
         FOR UPDATE SKIP LOCKED
       )
       UPDATE "OutboxEvent" o ${setClause}
       FROM c WHERE o.id = c.id
       RETURNING o.*`;
  const rows = await client.$queryRawUnsafe<ClaimedOutboxRow[]>(sql, ...params);
  return Array.isArray(rows) ? rows : [];
}

/**
 * Rows already at the attempt cap whose lease is gone (expired, or never leased after a crash at the cap) become DEAD — except the audit event type
 * (`xdb.audit.recorded.v1`, Q-715 slice 2), which becomes QUARANTINED: an audit event is never silently DEAD, stays outstanding/visible and blocks the
 * day seal; it is not re-claimed automatically. Without this a poison row that kills the process on every claim would be picked again forever;
 * attempts already rose at each claim.
 */
export async function expireExhaustedOutboxLeases(client: Pick<OutboxClaimClient, '$queryRawUnsafe'>, caps: OutboxAttemptCaps | number, target: OutboxTargetFilter = 'all', types?: readonly string[], excludeTypes?: readonly string[]): Promise<Array<{ id: string; type: string; attempts: number }>> {
  const params: unknown[] = [];
  const p = (v: unknown) => { params.push(v); return `$${params.length}`; };
  const capOf = attemptCapSql(typeof caps === 'number' ? { fallback: caps, byType: {} } : caps, p);
  const typesClause = (types ? ` AND type = ANY(${p([...types])}::text[])` : '') + (excludeTypes && excludeTypes.length ? ` AND NOT (type = ANY(${p([...excludeTypes])}::text[]))` : '');
  const targetClause = (target === 'exclude-xdb' ? ` AND target NOT LIKE 'DB:%'` : target === 'only-xdb' ? ` AND target LIKE 'DB:%'` : '') + typesClause;
  const rows = await client.$queryRawUnsafe<Array<{ id: string; type: string; attempts: number }>>(
    `UPDATE "OutboxEvent"
     SET status = CASE WHEN type = '${AUDIT_OUTBOX_TYPE}' THEN 'QUARANTINED' ELSE 'DEAD' END, "claimedBy" = NULL, "claimToken" = NULL, "leaseExpiresAt" = NULL, "lastError" = COALESCE("lastError", 'outbox lease expired at the attempt cap')
     WHERE status IN ('PENDING','FAILED') AND attempts >= ${capOf('type')} AND ("leaseExpiresAt" IS NULL OR "leaseExpiresAt" < now())${targetClause}
     RETURNING id, type, attempts`,
    ...params,
  );
  return Array.isArray(rows) ? rows : [];
}

/** Fenced completion: only the holder of the current claimToken may mark the row SENT. Returns false when the lease was lost (0 rows touched). */
export async function completeClaimSent(client: Pick<OutboxClaimClient, '$queryRawUnsafe'>, p: { id: string; token: string }): Promise<boolean> {
  const rows = await client.$queryRawUnsafe<Array<{ id: string }>>(
    `UPDATE "OutboxEvent"
     SET status = 'SENT', "sentAt" = now(), "lastError" = NULL, "claimedBy" = NULL, "claimToken" = NULL, "leaseExpiresAt" = NULL
     WHERE id = $1 AND "claimToken" = $2
     RETURNING id`,
    p.id, p.token,
  );
  return rows.length === 1;
}

/**
 * Fenced failure: only the holder of the current claimToken may mark the row FAILED/DEAD/QUARANTINED and schedule its backoff. Returns false when the
 * lease was lost. `status` (Q-715 slice 2) is the audit-aware status from `decideOutboxFailure`; when absent the existing `dead ? DEAD : FAILED` rule
 * applies unchanged (every pre-slice-2 caller omits it).
 */
export async function completeClaimFailed(client: Pick<OutboxClaimClient, '$queryRawUnsafe'>, p: { id: string; token: string; dead: boolean; error: string; backoffMs: number; status?: 'FAILED' | 'DEAD' | 'QUARANTINED' }): Promise<boolean> {
  const rows = await client.$queryRawUnsafe<Array<{ id: string }>>(
    `UPDATE "OutboxEvent"
     SET status = $3, "lastError" = $4, "nextAttemptAt" = now() + ($5 * interval '1 millisecond'), "claimedBy" = NULL, "claimToken" = NULL, "leaseExpiresAt" = NULL
     WHERE id = $1 AND "claimToken" = $2
     RETURNING id`,
    p.id, p.token, p.status ?? (p.dead ? 'DEAD' : 'FAILED'), p.error, p.backoffMs,
  );
  return rows.length === 1;
}

/** Heartbeat: extend the lease of every row still held under this claim token (completed rows carry no token, so they are not touched). */
export async function extendOutboxLease(client: Pick<OutboxClaimClient, '$queryRawUnsafe'>, token: string, leaseMs: number): Promise<number> {
  const rows = await client.$queryRawUnsafe<Array<{ id: string }>>(
    `UPDATE "OutboxEvent" SET "leaseExpiresAt" = now() + ($2 * interval '1 millisecond')
     WHERE "claimToken" = $1 AND status IN ('PENDING','FAILED')
     RETURNING id`,
    token, leaseMs,
  );
  return rows.length;
}

/** Ops replay reset in lease mode: any row (including QUARANTINED and DEAD) goes back to PENDING, attempts 0, due now, old lease cleared so the same primitive can re-claim it. */
export async function resetOutboxRowForReplay(client: OutboxClaimClient, id: string): Promise<void> {
  const sql = `UPDATE "OutboxEvent" SET status = 'PENDING', attempts = 0, "nextAttemptAt" = now(), "claimedBy" = NULL, "claimToken" = NULL, "leaseExpiresAt" = NULL WHERE id = $1`;
  if (typeof client.$executeRawUnsafe === 'function') await client.$executeRawUnsafe(sql, id);
  else await client.$queryRawUnsafe(sql, id);
}

/**
 * Foreign-type census (W478): due rows (PENDING or FAILED) whose type this process has no handler for, grouped by type. Counts only; no payload, no id.
 * Used for the `skipped foreign type` log line and the relay stats; the rows themselves are left untouched for the service that owns the handler.
 */
export async function countForeignOutboxTypes(client: Pick<OutboxClaimClient, '$queryRawUnsafe'>, handledTypes: readonly string[]): Promise<Record<string, number>> {
  const rows = await client.$queryRawUnsafe<Array<{ type: string; n: number | bigint }>>(
    `SELECT type, COUNT(*)::int AS n FROM "OutboxEvent" WHERE status IN ('PENDING','FAILED') AND NOT (type = ANY($1::text[])) GROUP BY type ORDER BY type LIMIT 50`,
    [...handledTypes],
  );
  const out: Record<string, number> = {};
  for (const r of Array.isArray(rows) ? rows : []) out[String(r.type)] = Number(r.n);
  return out;
}
