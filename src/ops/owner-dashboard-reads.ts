import { Injectable } from '@nestjs/common';
import { ApiError } from '../common/errors';
import {
  DASHBOARD_READ_ERROR, DASHBOARD_READ_OP, DASHBOARD_READ_PORT,
  DashboardReadInputError, DashboardReadUnavailableError,
  assertDashboardQuery, assertDashboardResult, dashboardReadRemoteMode, runDashboardQueryOnPrisma,
  type DashboardQuery,
} from '../common/ports/dashboard-read-port';
import { encodeWire, type PortName } from '../service-ports/service-ports-public';

export interface OwnerDashboardReadsDeps {
  prisma: unknown;
  remote?: { call(port: PortName, op: string, input: unknown): Promise<unknown> };
  env?: Record<string, string | undefined>;
}

/** One owner call carries at most this many ids (the contract's own bound); a longer server-built list is split by the client. */
export const DASHBOARD_READ_CHUNK = 500;
/** Sanity ceiling for a server-built list (MAX_ORGS 2000 x 2 ids plus registrations stays far below); beyond it the input is a bug and answers 400. */
export const DASHBOARD_READ_MAX_IDS = 10_000;

export type DashboardCountByOrgRow = { orgId: string; _count: { _all: number } };
export type DashboardFirstAtByOrgRow = { orgId: string; _min: { createdAt: Date | null } };

/** Maps the contract's plain typed errors to ApiError at the ops service boundary so AllExceptionsFilter answers 400/503 instead of 500. */
export function dashboardReadApiError(e: unknown): unknown {
  if (e instanceof DashboardReadInputError) return new ApiError(e.status, DASHBOARD_READ_ERROR.BAD_INPUT, 'Invalid dashboard read input');
  if (e instanceof DashboardReadUnavailableError) return new ApiError(e.status, DASHBOARD_READ_ERROR.UNAVAILABLE, 'Dashboard read source unavailable');
  return e;
}

/**
 * Typed dashboard reads: LOCAL runs on local Prisma; REMOTE calls owner-read-platform.dashboardRead and fails closed 503 on
 * every remote rejection or malformed answer (zero local fallback). Input is always validated first with zero side effects on 400.
 */
@Injectable()
export class OwnerDashboardReads {
  private readonly prisma: unknown;
  private readonly remote?: { call(port: PortName, op: string, input: unknown): Promise<unknown> };
  private readonly env?: Record<string, string | undefined>;

  constructor(deps: OwnerDashboardReadsDeps) {
    this.prisma = deps.prisma;
    this.remote = deps.remote;
    this.env = deps.env;
  }

  async run(q: Extract<DashboardQuery, { kind: 'communicationFailedCount' }>): Promise<number>;
  async run(q: Extract<DashboardQuery, { kind: 'inboundFailedCount' }>): Promise<number>;
  async run(q: Extract<DashboardQuery, { kind: 'inboundCountByOrg' }>): Promise<DashboardCountByOrgRow[]>;
  async run(q: Extract<DashboardQuery, { kind: 'inboundFirstAtByOrg' }>): Promise<DashboardFirstAtByOrgRow[]>;
  async run(q: Extract<DashboardQuery, { kind: 'inboundLatestUpdatedAt' }>): Promise<{ updatedAt: Date } | null>;
  async run(q: unknown): Promise<unknown>;
  async run(q: unknown): Promise<unknown> {
    const parts = chunkedQueries(q);
    if (!parts) return this.runOne(q);
    // every chunk is validated BEFORE the first read, so a bad id in the last chunk is a 400 with zero reads; one failing chunk fails the whole read (never a partial answer)
    const validated = parts.map((c) => assertDashboardQuery(c));
    const rows: unknown[] = [];
    for (const c of validated) rows.push(...((await this.runOne(c)) as unknown[]));
    return rows;
  }

  private async runOne(q: unknown): Promise<unknown> {
    const validated = assertDashboardQuery(q); // local 400 before any remote or DB call
    const remoteMode = dashboardReadRemoteMode(this.env); // invalid flag string -> 503 before any remote or DB call
    if (!remoteMode) return runDashboardQueryOnPrisma(this.prisma, validated);
    if (!this.remote) throw new DashboardReadUnavailableError();
    try {
      // the transport JSON-round-trips the input: Dates travel as tagged wire values and the owner handler restores them
      const answer = await this.remote.call(DASHBOARD_READ_PORT, DASHBOARD_READ_OP, encodeWire(validated));
      return assertDashboardResult(validated.kind, answer);
    } catch {
      throw new DashboardReadUnavailableError();
    }
  }
}

/**
 * Splits a per-org query whose `orgIds` exceed the contract bound into chunk queries of at most DASHBOARD_READ_CHUNK de-duplicated ids (every other field
 * kept). Returns null when no splitting applies (not such a kind, or already within the bound) so the normal single-read path and its validation run.
 * Per-org rows are keyed by orgId, so chunks over disjoint ids merge by concatenation into exactly what one unbounded read returns.
 */
function chunkedQueries(q: unknown): Record<string, unknown>[] | null {
  if (q === null || typeof q !== 'object' || Array.isArray(q)) return null;
  const o = q as Record<string, unknown>;
  if ((o.kind !== 'inboundCountByOrg' && o.kind !== 'inboundFirstAtByOrg') || !Array.isArray(o.orgIds) || o.orgIds.length <= DASHBOARD_READ_CHUNK) return null;
  if (o.orgIds.length > DASHBOARD_READ_MAX_IDS) throw new DashboardReadInputError();
  if (!o.orgIds.every((v) => typeof v === 'string')) throw new DashboardReadInputError();
  const unique = [...new Set(o.orgIds as string[])];
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < unique.length; i += DASHBOARD_READ_CHUNK) out.push({ ...o, orgIds: unique.slice(i, i + DASHBOARD_READ_CHUNK) });
  return out;
}
