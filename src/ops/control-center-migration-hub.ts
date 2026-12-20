/**
 * R11-20 — Control Center projection of independent Migration Hub jobs.
 * Hub remains the system of record. This module never stores clinical rows,
 * never invents a completed migration, and never treats an unreachable hub as "no migration".
 */

export const MIGRATION_HUB_STAGES = [
  'REQUESTED',
  'AUTHORIZATION_PENDING',
  'SOURCE_DISCOVERY',
  'COMPATIBILITY_ASSESSMENT',
  'SCOPE_DEFINED',
  'EXTRACTION_PLANNING',
  'CUSTOMER_APPROVED',
  'SOURCE_EXTRACTION',
  'SECURE_STAGING',
  'DATA_PROFILING',
  'SCHEMA_MAPPING',
  'TRANSFORMATION',
  'QUALITY_VALIDATION',
  'EXCEPTION_RESOLUTION',
  'DRY_RUN',
  'RECONCILIATION',
  'PROVIDER_REVIEW',
  'CUTOVER_PLANNING',
  'INITIAL_IMPORT',
  'DELTA_EXTRACTION',
  'FINAL_RECONCILIATION',
  'CUTOVER_APPROVAL',
  'GO_LIVE',
  'POST_VERIFICATION',
  'COMPLETED',
  'ARCHIVED',
  'FAILED',
  'PAUSED',
  'CANCELLED',
  'ROLLED_BACK',
] as const;

export type MigrationHubStage = (typeof MIGRATION_HUB_STAGES)[number];

export type MigrationHubJobProjection = {
  id: string;
  projectId: string;
  stage: MigrationHubStage;
  residencyCell: string;
  version: number;
  tenantId: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

export type MigrationAvailability = 'AVAILABLE' | 'UNAVAILABLE';

export type MigrationOrgView = {
  availability: MigrationAvailability;
  reasonCode: string | null;
  migrationStatus: MigrationHubStage | 'NOT_STARTED' | 'UNKNOWN';
  readiness: 'UNKNOWN' | 'NOT_STARTED' | 'IN_PROGRESS' | 'BLOCKED' | 'READY_FOR_ACTIVATION' | 'COMPLETED';
  activationReadiness: 'UNKNOWN' | 'NOT_READY' | 'READY';
  customerSuccessHandoff: 'UNKNOWN' | 'NOT_READY' | 'READY';
  jobs: MigrationHubJobProjection[];
  clinical: 'DENIED';
  sor: 'kiorly-migration-hub';
  authz: 'HUB_FIXTURE_BEARER_UNTIL_IDP';
  note: string;
};

const STAGE_SET = new Set<string>(MIGRATION_HUB_STAGES);

const BLOCKED = new Set<MigrationHubStage>(['FAILED', 'PAUSED', 'EXCEPTION_RESOLUTION']);
const ACTIVATION = new Set<MigrationHubStage>(['GO_LIVE', 'POST_VERIFICATION', 'COMPLETED']);
const HANDOFF = new Set<MigrationHubStage>(['POST_VERIFICATION', 'COMPLETED']);

/** Egypt Test jobs use the hub EG pack cell. Other markets stay fail-closed until a pack cell exists. */
export function defaultResidencyCell(market: string): string | null {
  return market.trim().toUpperCase() === 'EG' ? 'eu-central-1' : null;
}

export function allowedResidencyCell(market: string, cell: string): boolean {
  const m = market.trim().toUpperCase();
  const c = cell.trim();
  if (m === 'EG') return c === 'eu-central-1';
  // Isolated synthetic lab only. SA/AE production packs currently approve no processing cell.
  return c === 'test-lab';
}

export function projectMigrationJob(raw: unknown): MigrationHubJobProjection | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  const id = typeof o.id === 'string' ? o.id.trim() : '';
  const projectId = typeof o.projectId === 'string' ? o.projectId.trim() : '';
  const stage = typeof o.stage === 'string' ? o.stage.trim() : '';
  const residencyCell = typeof o.residencyCell === 'string' ? o.residencyCell.trim() : '';
  const createdBy = typeof o.createdBy === 'string' ? o.createdBy.trim() : '';
  const createdAt = typeof o.createdAt === 'string' ? o.createdAt : '';
  const updatedAt = typeof o.updatedAt === 'string' ? o.updatedAt : '';
  const version = typeof o.version === 'number' && Number.isInteger(o.version) ? o.version : NaN;
  if (!id || !projectId || !STAGE_SET.has(stage) || !residencyCell || !createdBy || !createdAt || !updatedAt || !Number.isInteger(version)) {
    return null;
  }
  const tenantId = o.tenantId == null || o.tenantId === '' ? null : typeof o.tenantId === 'string' ? o.tenantId.trim() || null : null;
  return {
    id,
    projectId,
    stage: stage as MigrationHubStage,
    residencyCell,
    version,
    tenantId,
    createdBy,
    createdAt,
    updatedAt,
  };
}

export function jobBelongsToOrg(
  job: MigrationHubJobProjection,
  org: { orgRef: string; canonicalOrgId: string | null },
): boolean {
  const keys = new Set([org.orgRef, org.canonicalOrgId].filter((x): x is string => !!x && x.trim().length > 0));
  if (job.tenantId && keys.has(job.tenantId)) return true;
  if (keys.has(job.projectId)) return true;
  return false;
}

export function migrationViewUnavailable(reasonCode: string): MigrationOrgView {
  return {
    availability: 'UNAVAILABLE',
    reasonCode,
    migrationStatus: 'UNKNOWN',
    readiness: 'UNKNOWN',
    activationReadiness: 'UNKNOWN',
    customerSuccessHandoff: 'UNKNOWN',
    jobs: [],
    clinical: 'DENIED',
    sor: 'kiorly-migration-hub',
    authz: 'HUB_FIXTURE_BEARER_UNTIL_IDP',
    note: 'Migration Hub did not answer. Status stays UNKNOWN. An empty or missing hub response is not NOT_STARTED and is not a completed migration.',
  };
}

export function migrationViewFromJobs(jobs: readonly MigrationHubJobProjection[]): MigrationOrgView {
  const ordered = [...jobs].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const latest = ordered[0];
  if (!latest) {
    return {
      availability: 'AVAILABLE',
      reasonCode: null,
      migrationStatus: 'NOT_STARTED',
      readiness: 'NOT_STARTED',
      activationReadiness: 'NOT_READY',
      customerSuccessHandoff: 'NOT_READY',
      jobs: [],
      clinical: 'DENIED',
      sor: 'kiorly-migration-hub',
      authz: 'HUB_FIXTURE_BEARER_UNTIL_IDP',
      note: 'Hub answered with no job for this organisation. Clinical migration datasets are not shown in Control Center.',
    };
  }
  const readiness = BLOCKED.has(latest.stage)
    ? 'BLOCKED'
    : ACTIVATION.has(latest.stage)
      ? latest.stage === 'COMPLETED' ? 'COMPLETED' : 'READY_FOR_ACTIVATION'
      : 'IN_PROGRESS';
  return {
    availability: 'AVAILABLE',
    reasonCode: null,
    migrationStatus: latest.stage,
    readiness,
    activationReadiness: ACTIVATION.has(latest.stage) ? 'READY' : 'NOT_READY',
    customerSuccessHandoff: HANDOFF.has(latest.stage) ? 'READY' : 'NOT_READY',
    jobs: ordered,
    clinical: 'DENIED',
    sor: 'kiorly-migration-hub',
    authz: 'HUB_FIXTURE_BEARER_UNTIL_IDP',
    note: 'Job stage comes from the independent Migration Hub. Control Center does not advance hub stages and does not expose clinical extracts.',
  };
}

export function parseMigrationJobCreate(body: Record<string, unknown>, org: { orgRef: string; canonicalOrgId: string | null; market: string }): {
  projectId: string;
  residencyCell: string;
  idempotencyKey: string;
} {
  const idempotencyKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
  if (idempotencyKey.length < 8 || idempotencyKey.length > 128) {
    throw new Error('IDEMPOTENCY_KEY_REQUIRED');
  }
  const projectId = typeof body.projectId === 'string' && body.projectId.trim() ? body.projectId.trim() : org.orgRef;
  const allowedProjects = new Set([org.orgRef, org.canonicalOrgId].filter((x): x is string => !!x));
  if (!allowedProjects.has(projectId) && !projectId.startsWith('syn-')) {
    throw new Error('PROJECT_SCOPE');
  }
  const residencyCell = typeof body.residencyCell === 'string' && body.residencyCell.trim()
    ? body.residencyCell.trim()
    : defaultResidencyCell(org.market);
  if (!residencyCell || !allowedResidencyCell(org.market, residencyCell)) {
    throw new Error('RESIDENCY_NOT_APPROVED');
  }
  return { projectId, residencyCell, idempotencyKey };
}
