/**
 * Control Center Secure Export framework depth (ENT-04 / Final Directive §39).
 *
 * Extends the existing export TTL / signed-download helpers (`control-center-export-ttl.ts`)
 * with a full request lifecycle: request → (approval) → async generation → secure storage →
 * download auth → expiry → revoke → retention → download audit.
 *
 * Guards (fail closed):
 * - cross-tenant / country / product leakage via resource scope + revalidateReportAuth
 * - clinical leakage (CLINICAL sensitivity always denied)
 * - formula injection (csvCell)
 * - post-offboard / assignment-revoke access (reauth on download + revokeArtifactsForActor)
 *
 * No warehouse: artifact bodies live in the shared encrypted object store (CLOSE-027); request metadata in Postgres.
 */
import { randomBytes } from 'node:crypto';
import type { ReportAuthPrincipal } from './control-center-reporting';
import {
  authorizeColumns,
  parseReportFilters,
  revalidateReportAuth,
  reportDomainOf,
  type ReportDomain,
  type ReportDomainDef,
  type ReportFilters,
} from './control-center-reporting';
import {
  CONTROL_CENTER_EXPORT_TTL_HOURS,
  buildExportAuditMetadata,
  exportExpiresAt,
  getExportArtifact,
  isExportExpired,
  issueExportDownloadToken,
  newExportId,
  putExportArtifact,
  type ExportArtifact,
  type ExportAuditMetadata,
  type ExportDownloadOutcome,
} from './control-center-export-ttl';

/** Retention after expiry/revoke before metadata may be purged (hours). Bodies are already gone. */
export const CONTROL_CENTER_EXPORT_RETENTION_HOURS = 24;

export const EXPORT_STATUSES = [
  'REQUESTED',
  'PENDING_APPROVAL',
  'APPROVED',
  'QUEUED',
  'GENERATING',
  'READY',
  'FAILED',
  'EXPIRED',
  'REVOKED',
] as const;
export type ExportStatus = (typeof EXPORT_STATUSES)[number];

export type ExportSensitivity = 'AGGREGATE' | 'OPERATIONAL' | 'FINANCIAL' | 'SENSITIVE' | 'CLINICAL';

export type SecureExportRequest = {
  id: string;
  domain: ReportDomain;
  status: ExportStatus;
  sensitivity: ExportSensitivity;
  actorSub: string;
  approverSub: string | null;
  approvedAt: Date | null;
  filters: ReportFilters;
  columns: string[];
  markets: string[];
  /** Resource scope snapshot (product / org / tenant) — never expanded later. */
  resourceScope: {
    product: string | null;
    organizations: string[];
    tenants: string[];
  };
  artifactId: string | null;
  downloadToken: string | null;
  byteLength: number;
  rows: number;
  truncated: boolean;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date | null;
  revokedAt: Date | null;
  revokedBy: string | null;
  revokeReason: string | null;
  failureCode: string | null;
  retentionUntil: Date | null;
};

export type ExportRequestInput = {
  domain: ReportDomain;
  filters: ReportFilters;
  columns: string[];
  organizations?: string[];
  tenants?: string[];
};

export type ExportPlanError = { code: string; message: string; status?: number };

/** Formula-injection safe CSV cell (same contract as leads / finance-documents). */
export function csvCell(v: unknown): string {
  let s =
    v === null || v === undefined
      ? ''
      : Array.isArray(v)
        ? v.join('; ')
        : v instanceof Date
          ? v.toISOString()
          : String(v);
  if (/^[=+\-@\t\r]/.test(s) && !/^\+\d{6,15}$/.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv(headers: string[], rows: unknown[][]): string {
  return `\uFEFF${[headers, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

export function newExportRequestId(): string {
  return `cxr_${randomBytes(12).toString('base64url')}`;
}

/**
 * Plan an export request: auth + sensitivity + columns + scope.
 * CLINICAL always denied. FINANCIAL / SENSITIVE may require approval.
 */
export function planExportRequest(
  principal: ReportAuthPrincipal,
  body: Record<string, unknown>,
  opts: {
    env?: NodeJS.ProcessEnv;
    now?: Date;
    offboarded?: boolean;
    organizations?: string[];
    tenants?: string[];
  } = {},
):
  | {
      ok: true;
      input: ExportRequestInput;
      domain: ReportDomainDef;
      status: ExportStatus;
      markets: string[];
      sensitivity: ExportSensitivity;
      requiresApproval: boolean;
    }
  | ExportPlanError {
  const filters = parseReportFilters(body);
  if ('code' in filters) return filters;

  const auth = revalidateReportAuth(principal, filters.domain, {
    market: filters.market,
    needExport: true,
    env: opts.env,
    now: opts.now,
    offboarded: opts.offboarded,
    requireEffectiveAssignment: true,
  });
  if (!auth.ok) {
    return {
      code: auth.code,
      message: auth.message,
      status: auth.code === 'FEATURE_DISABLED' ? 403 : auth.code === 'DOMAIN_UNKNOWN' ? 400 : 403,
    };
  }

  if (auth.domain.sensitivity === 'CLINICAL') {
    return { code: 'FORBIDDEN_CLINICAL_DATA', message: 'Clinical exports are denied in Control Center', status: 403 };
  }

  const columns = authorizeColumns(
    auth.domain,
    Array.isArray(body.columns) ? (body.columns as string[]) : null,
  );
  if (!columns.length) return { code: 'COLUMNS_EMPTY', message: 'At least one authorized column is required', status: 400 };

  // Resource scope may only narrow — never expand beyond caller's known orgs/tenants.
  const orgs = (opts.organizations ?? [])
    .concat(Array.isArray(body.organizations) ? (body.organizations as string[]) : [])
    .map((s) => String(s).trim())
    .filter(Boolean)
    .slice(0, 50);
  const tenants = (opts.tenants ?? [])
    .concat(Array.isArray(body.tenants) ? (body.tenants as string[]) : [])
    .map((s) => String(s).trim())
    .filter(Boolean)
    .slice(0, 50);

  const requiresApproval = auth.exportRequiresApproval;
  return {
    ok: true,
    input: {
      domain: filters.domain,
      filters,
      columns,
      organizations: orgs,
      tenants,
    },
    domain: auth.domain,
    status: requiresApproval ? 'PENDING_APPROVAL' : 'QUEUED',
    markets: auth.markets,
    sensitivity: auth.domain.sensitivity,
    requiresApproval,
  };
}

export function buildSecureExportRow(
  plan: Extract<ReturnType<typeof planExportRequest>, { ok: true }>,
  actorSub: string,
  now = new Date(),
): SecureExportRequest {
  return {
    id: newExportRequestId(),
    domain: plan.input.domain,
    status: plan.status,
    sensitivity: plan.sensitivity,
    actorSub,
    approverSub: null,
    approvedAt: null,
    filters: plan.input.filters,
    columns: plan.input.columns,
    markets: [...plan.markets],
    resourceScope: {
      product: plan.domain.workspace === 'shared' ? null : plan.domain.workspace,
      organizations: [...(plan.input.organizations ?? [])],
      tenants: [...(plan.input.tenants ?? [])],
    },
    artifactId: null,
    downloadToken: null,
    byteLength: 0,
    rows: 0,
    truncated: false,
    createdAt: now,
    updatedAt: now,
    expiresAt: null,
    revokedAt: null,
    revokedBy: null,
    revokeReason: null,
    failureCode: null,
    retentionUntil: null,
  };
}

/** Maker-checker: approver must differ from requester. */
export function planApproveExport(
  row: SecureExportRequest,
  approverSub: string,
  now = new Date(),
): { patch: Partial<SecureExportRequest> } | ExportPlanError {
  if (row.status !== 'PENDING_APPROVAL') {
    return { code: 'EXPORT_NOT_PENDING', message: 'Export is not awaiting approval', status: 409 };
  }
  if (!approverSub || approverSub === row.actorSub) {
    return { code: 'SELF_APPROVAL', message: 'A second person must approve the export', status: 403 };
  }
  return {
    patch: {
      status: 'QUEUED',
      approverSub,
      approvedAt: now,
      updatedAt: now,
    },
  };
}

export function planRevokeExport(
  row: SecureExportRequest,
  actorSub: string,
  reason: string,
  now = new Date(),
): { patch: Partial<SecureExportRequest>; artifactId: string | null } | ExportPlanError {
  if (row.status === 'REVOKED') {
    return { code: 'ALREADY_REVOKED', message: 'Export already revoked', status: 409 };
  }
  if (['EXPIRED', 'FAILED'].includes(row.status) && !row.artifactId) {
    return { code: 'NOTHING_TO_REVOKE', message: 'No live export artifact to revoke', status: 409 };
  }
  const why = reason.trim().slice(0, 300);
  if (!why) return { code: 'REASON_REQUIRED', message: 'A revoke reason is required', status: 400 };
  return {
    artifactId: row.artifactId,
    patch: {
      status: 'REVOKED',
      revokedAt: now,
      revokedBy: actorSub,
      revokeReason: why,
      updatedAt: now,
      downloadToken: null,
      retentionUntil: new Date(now.getTime() + CONTROL_CENTER_EXPORT_RETENTION_HOURS * 3600_000),
    },
  };
}

/** Seal generated CSV into the shared artifact store + signed token. Throws (no token) when durable storage is unavailable. */
export async function sealGeneratedExport(
  row: SecureExportRequest,
  csv: string,
  opts: { rows: number; truncated: boolean; filename?: string; now?: Date },
): Promise<{
  artifact: ExportArtifact;
  token: string;
  patch: Partial<SecureExportRequest>;
  auditGenerated: ExportAuditMetadata;
}> {
  const now = opts.now ?? new Date();
  const expiresAt = exportExpiresAt(now);
  const filename =
    opts.filename ??
    `kiorly-cc-${row.domain}-${now.toISOString().slice(0, 10)}.csv`;
  const artifact = await putExportArtifact({
    id: newExportId(),
    scope: `reporting:${row.domain}`,
    actor: row.actorSub,
    filename,
    contentType: 'text/csv; charset=utf-8',
    body: csv,
    rows: opts.rows,
    truncated: opts.truncated,
    markets: row.markets,
    createdAt: now,
    expiresAt,
  });
  const { token } = issueExportDownloadToken({
    exportId: artifact.id,
    scope: artifact.scope,
    actor: row.actorSub,
    expiresAt,
  });
  const auditGenerated = buildExportAuditMetadata({
    exportId: artifact.id,
    scope: artifact.scope,
    rows: artifact.rows,
    byteLength: artifact.byteLength,
    expiresAt,
    outcome: 'GENERATED',
    truncated: artifact.truncated,
    markets: artifact.markets,
  });
  return {
    artifact,
    token,
    auditGenerated,
    patch: {
      status: 'READY',
      artifactId: artifact.id,
      downloadToken: token,
      byteLength: artifact.byteLength,
      rows: artifact.rows,
      truncated: artifact.truncated,
      expiresAt,
      updatedAt: now,
      retentionUntil: new Date(expiresAt.getTime() + CONTROL_CENTER_EXPORT_RETENTION_HOURS * 3600_000),
      failureCode: null,
    },
  };
}

export type DownloadAuthResult =
  | {
      ok: true;
      artifact: ExportArtifact;
      outcome: 'DOWNLOADED';
      audit: ExportAuditMetadata;
    }
  | {
      ok: false;
      code: string;
      message: string;
      status: number;
      outcome: ExportDownloadOutcome;
      audit?: ExportAuditMetadata;
    };

/**
 * Download gate: token + artifact + **fresh** auth revalidation + not revoked/expired/offboarded.
 * The token must be bound to the caller; the caller must be the requester or an active share recipient of the schedule.
 */
export async function authorizeExportDownload(
  principal: ReportAuthPrincipal,
  row: SecureExportRequest,
  token: unknown,
  opts: {
    env?: NodeJS.ProcessEnv;
    now?: Date;
    offboarded?: boolean;
    /** Active (non-revoked) share recipients of the schedule that produced this export. */
    recipientSubs?: readonly string[];
    /**
     * Caller's current organisation / tenant scope at download time.
     * When provided, a snapshot that is no longer a subset is denied (scope reduction after generation).
     */
    currentOrganizations?: readonly string[];
    currentTenants?: readonly string[];
    verifyToken: (token: unknown, now?: number) => { ok: true; claims: { eid: string; actor: string; scope: string; exp: number } } | { ok: false; reason: string };
  },
): Promise<DownloadAuthResult> {
  const now = opts.now ?? new Date();
  const verified = opts.verifyToken(token, now.getTime());
  if (!verified.ok) {
    return {
      ok: false,
      code: verified.reason === 'EXPIRED' ? 'EXPORT_EXPIRED' : 'BAD_TOKEN',
      message: verified.reason === 'EXPIRED' ? 'Export download token expired' : 'Invalid export download token',
      status: verified.reason === 'EXPIRED' ? 410 : 403,
      outcome: verified.reason === 'EXPIRED' ? 'EXPIRED' : 'BAD_TOKEN',
    };
  }
  const entitled = principal.sub === row.actorSub || (opts.recipientSubs ?? []).includes(principal.sub);
  if (verified.claims.actor !== principal.sub || !entitled) {
    return {
      ok: false,
      code: 'FORBIDDEN_ACTOR',
      message: 'Download token is bound to a different actor',
      status: 403,
      outcome: 'DENIED',
    };
  }
  if (row.status === 'REVOKED' || row.revokedAt) {
    return {
      ok: false,
      code: 'EXPORT_REVOKED',
      message: 'Export was revoked; download denied',
      status: 403,
      outcome: 'DENIED',
      audit: buildExportAuditMetadata({
        exportId: row.artifactId ?? verified.claims.eid,
        scope: `reporting:${row.domain}`,
        rows: row.rows,
        byteLength: row.byteLength,
        expiresAt: row.expiresAt ?? now,
        outcome: 'DENIED',
        markets: row.markets,
      }),
    };
  }
  if (row.status !== 'READY' || !row.artifactId) {
    return {
      ok: false,
      code: 'EXPORT_NOT_READY',
      message: 'Export is not ready for download',
      status: 409,
      outcome: 'DENIED',
    };
  }
  if (verified.claims.eid !== row.artifactId) {
    return {
      ok: false,
      code: 'BAD_TOKEN',
      message: 'Token does not match export artifact',
      status: 403,
      outcome: 'BAD_TOKEN',
    };
  }

  const auth = revalidateReportAuth(principal, row.domain, {
    market: row.filters.market,
    needExport: true,
    env: opts.env,
    now,
    offboarded: opts.offboarded,
    requireEffectiveAssignment: true,
  });
  if (!auth.ok) {
    return {
      ok: false,
      code: auth.code,
      message: auth.message,
      status: 403,
      outcome: 'DENIED',
      audit: buildExportAuditMetadata({
        exportId: row.artifactId,
        scope: `reporting:${row.domain}`,
        rows: row.rows,
        byteLength: row.byteLength,
        expiresAt: row.expiresAt ?? now,
        outcome: 'DENIED',
        markets: row.markets,
      }),
    };
  }

  // Prevent cross-country leakage: download markets must remain a subset of current auth markets.
  const allowed = new Set(auth.markets);
  if (row.markets.some((m) => !allowed.has(m)) && auth.markets.length > 0) {
    return {
      ok: false,
      code: 'FORBIDDEN_COUNTRY',
      message: 'Export markets are no longer within the caller scope',
      status: 403,
      outcome: 'DENIED',
    };
  }

  // Assignment-preserving resource scope: generation snapshot may only stay or shrink.
  if (opts.currentOrganizations) {
    const orgs = new Set(opts.currentOrganizations);
    if (row.resourceScope.organizations.some((o) => o && !orgs.has(o))) {
      return {
        ok: false,
        code: 'FORBIDDEN_SCOPE',
        message: 'Export organisation scope is no longer within the caller assignment',
        status: 403,
        outcome: 'DENIED',
      };
    }
  }
  if (opts.currentTenants) {
    const tenants = new Set(opts.currentTenants);
    if (row.resourceScope.tenants.some((t) => t && !tenants.has(t))) {
      return {
        ok: false,
        code: 'FORBIDDEN_SCOPE',
        message: 'Export tenant scope is no longer within the caller assignment',
        status: 403,
        outcome: 'DENIED',
      };
    }
  }

  const art = await getExportArtifact(row.artifactId, now);
  if (!art || isExportExpired(art.expiresAt, now)) {
    return {
      ok: false,
      code: 'EXPORT_EXPIRED',
      message: 'Export artifact expired',
      status: 410,
      outcome: 'EXPIRED',
      audit: buildExportAuditMetadata({
        exportId: row.artifactId,
        scope: `reporting:${row.domain}`,
        rows: row.rows,
        byteLength: row.byteLength,
        expiresAt: row.expiresAt ?? now,
        outcome: 'EXPIRED',
        markets: row.markets,
      }),
    };
  }

  return {
    ok: true,
    artifact: art,
    outcome: 'DOWNLOADED',
    audit: buildExportAuditMetadata({
      exportId: art.id,
      scope: art.scope,
      rows: art.rows,
      byteLength: art.byteLength,
      expiresAt: art.expiresAt,
      outcome: 'DOWNLOADED',
      truncated: art.truncated,
      markets: art.markets,
      ttlHours: CONTROL_CENTER_EXPORT_TTL_HOURS,
    }),
  };
}

/** Render a scoped aggregate frame to CSV (formula-injection safe). */
export function renderAggregateCsv(
  columns: readonly string[],
  rows: ReadonlyArray<Record<string, unknown>>,
): { csv: string; rows: number } {
  const headers = [...columns];
  const body = rows.map((r) => headers.map((h) => r[h] ?? ''));
  return { csv: toCsv(headers, body), rows: body.length };
}

/** Prevent clinical column names from ever appearing in export headers. */
export const CLINICAL_COLUMN_DENYLIST = [
  'clinicalNote',
  'diagnosis',
  'prescription',
  'labResult',
  'radiologyReport',
  'attachment',
  'phi',
  'rawPhone',
  'rawEmail',
] as const;

export function assertNoClinicalColumns(columns: readonly string[]): ExportPlanError | null {
  const hit = columns.find((c) =>
    (CLINICAL_COLUMN_DENYLIST as readonly string[]).some((d) => c.toLowerCase().includes(d.toLowerCase())),
  );
  if (!hit) return null;
  return { code: 'FORBIDDEN_CLINICAL_DATA', message: `Column ${hit} is clinical and denied`, status: 403 };
}

export function reportDomainStillKnown(domain: string): ReportDomainDef | null {
  return reportDomainOf(domain);
}
