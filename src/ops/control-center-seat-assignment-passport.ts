import { Injectable, Optional } from '@nestjs/common';
import { cfg } from '../common/config';
import { PassportServiceTokens, ServiceTokenError } from '../passport/passport-public';
import { MIGRATION_APPROVAL_ID_PATTERN } from './control-center-migration';
import type { PassportMaprRecord } from './control-center-seat-assignment-apply';

/**
 * CLOSE-001: server-to-server read of a Passport MigrationApproval (`GET /api/ops/control-center-migration/approvals/:id`).
 *
 * Auth modes (CONTROL_CENTER_MAPR_PASSPORT_AUTH):
 * - `forward` (default): the operator's own Passport bearer is forwarded. Passport then enforces platform_owner + fresh
 *   step-up on the read exactly as for its own console; the marketplace never vouches for the record.
 * - `service`: the marketplace Passport service identity (client credentials, scope `control_center.migration.read`).
 *   Requires Passport to accept that service scope on the read route.
 * Every failure is fail-closed: no record ⇒ no projection.
 */
export type MaprFetchFailure = 'NOT_CONFIGURED' | 'UNREACHABLE' | 'NOT_FOUND' | 'REFUSED' | 'MALFORMED';
export class PassportMaprFetchError extends Error {
  constructor(readonly reason: MaprFetchFailure, readonly status?: number) { super(reason); }
}

export interface PassportMaprReader {
  fetchApproval(approvalId: string, ctx: { callerAuthorization?: string | null }): Promise<PassportMaprRecord>;
}

export const MAPR_READ_SCOPE = 'control_center.migration.read';
export const MAPR_FETCH_TIMEOUT_MS = 5000;

export function maprPassportBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  return String(env.CONTROL_CENTER_MAPR_PASSPORT_URL || cfg().passportServiceIssuer || cfg().oidcIssuer || '').trim().replace(/\/+$/, '');
}

export function maprPassportAuthMode(env: NodeJS.ProcessEnv = process.env): 'forward' | 'service' {
  return String(env.CONTROL_CENTER_MAPR_PASSPORT_AUTH ?? '').trim().toLowerCase() === 'service' ? 'service' : 'forward';
}

/** Narrow an untrusted JSON body to the Passport view shape; anything else is MALFORMED. */
export function parsePassportMaprBody(raw: unknown): PassportMaprRecord {
  const o = raw as Record<string, unknown> | null;
  const str = (v: unknown) => (typeof v === 'string' ? v : null);
  if (!o || typeof o !== 'object' || typeof o.approvalId !== 'string' || !Array.isArray(o.mappings) || typeof o.mappingsDigest !== 'string'
    || typeof o.targetEnvironment !== 'string' || typeof o.identityRealm !== 'string' || typeof o.policyVersion !== 'string'
    || typeof o.approvalStatus !== 'string' || typeof o.executionStatus !== 'string') {
    throw new PassportMaprFetchError('MALFORMED');
  }
  const structuredAssignments = Array.isArray(o.structuredAssignments)
    ? (o.structuredAssignments as NonNullable<PassportMaprRecord['structuredAssignments']>)
    : undefined;
  return {
    approvalId: o.approvalId,
    migrationRequestId: str(o.migrationRequestId),
    requestedBy: str(o.requestedBy),
    approvedBy: str(o.approvedBy),
    mappings: o.mappings as PassportMaprRecord['mappings'],
    mappingsDigest: o.mappingsDigest,
    targetEnvironment: o.targetEnvironment,
    identityRealm: o.identityRealm,
    policyVersion: o.policyVersion,
    approvalStatus: o.approvalStatus,
    executionStatus: o.executionStatus,
    approvedAt: str(o.approvedAt),
    executedAt: str(o.executedAt),
    executedBy: str(o.executedBy),
    expiresAt: str(o.expiresAt),
    revokedAt: str(o.revokedAt),
    structuredAssignmentsDigest: str(o.structuredAssignmentsDigest),
    // FINAL-GAP-04: Passport SoR structured seats (preferred over flat-role synthesis).
    structuredAssignments,
    authority: o.authority === 'PASSPORT' ? 'PASSPORT' : undefined,
  };
}

@Injectable()
export class PassportMaprHttpReader implements PassportMaprReader {
  constructor(@Optional() private readonly tokens?: PassportServiceTokens) {}

  async fetchApproval(approvalId: string, ctx: { callerAuthorization?: string | null }): Promise<PassportMaprRecord> {
    if (!MIGRATION_APPROVAL_ID_PATTERN.test(approvalId)) throw new PassportMaprFetchError('NOT_FOUND');
    const base = maprPassportBaseUrl();
    if (!/^https?:\/\//.test(base)) throw new PassportMaprFetchError('NOT_CONFIGURED');
    if (process.env.NODE_ENV === 'production' && !base.startsWith('https://')) throw new PassportMaprFetchError('NOT_CONFIGURED');

    let authorization: string;
    if (maprPassportAuthMode() === 'service') {
      if (!this.tokens) throw new PassportMaprFetchError('NOT_CONFIGURED');
      try {
        authorization = `Bearer ${await this.tokens.token(base, [MAPR_READ_SCOPE])}`;
      } catch (e) {
        throw new PassportMaprFetchError(e instanceof ServiceTokenError && e.code === 'NOT_CONFIGURED' ? 'NOT_CONFIGURED' : 'UNREACHABLE');
      }
    } else {
      const fwd = String(ctx.callerAuthorization ?? '').trim();
      if (!/^Bearer\s+\S+$/i.test(fwd)) throw new PassportMaprFetchError('NOT_CONFIGURED');
      authorization = fwd;
    }

    let res: Response;
    try {
      res = await fetch(`${base}/api/ops/control-center-migration/approvals/${encodeURIComponent(approvalId)}`, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(MAPR_FETCH_TIMEOUT_MS),
        headers: { accept: 'application/json', authorization },
      });
    } catch {
      throw new PassportMaprFetchError('UNREACHABLE');
    }
    if (res.status === 404) throw new PassportMaprFetchError('NOT_FOUND', 404);
    if (res.status >= 500) throw new PassportMaprFetchError('UNREACHABLE', res.status);
    if (!res.ok) throw new PassportMaprFetchError('REFUSED', res.status);
    let json: unknown;
    try { json = await res.json(); } catch { throw new PassportMaprFetchError('MALFORMED', res.status); }
    return parsePassportMaprBody(json);
  }
}

/** Nest token for the reader so tests can bind a fake Passport. */
export const PASSPORT_MAPR_READER = Symbol('PASSPORT_MAPR_READER');
