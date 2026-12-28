import { Injectable } from '@nestjs/common';
import { ApiError } from '../common/errors';
import {
  DASHBOARD_READ_ERROR, DASHBOARD_READ_OP, DASHBOARD_READ_PORT,
  DashboardReadInputError, DashboardReadUnavailableError,
  assertDashboardQuery, assertDashboardResult, dashboardReadRemoteMode, runDashboardQueryOnPrisma,
  type DashboardQuery,
} from '../common/ports/dashboard-read-port';
import type { PortName } from '../service-ports/service-ports-public';

export interface OwnerDashboardReadsDeps {
  prisma: unknown;
  remote?: { call(port: PortName, op: string, input: unknown): Promise<unknown> };
  env?: Record<string, string | undefined>;
}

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
    const validated = assertDashboardQuery(q); // local 400 before any remote or DB call
    const remoteMode = dashboardReadRemoteMode(this.env); // invalid flag string -> 503 before any remote or DB call
    if (!remoteMode) return runDashboardQueryOnPrisma(this.prisma, validated);
    if (!this.remote) throw new DashboardReadUnavailableError();
    try {
      const answer = await this.remote.call(DASHBOARD_READ_PORT, DASHBOARD_READ_OP, validated);
      return assertDashboardResult(validated.kind, answer);
    } catch {
      throw new DashboardReadUnavailableError();
    }
  }
}
