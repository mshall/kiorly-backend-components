/**
 * Control Center Unified Audit Center (§26) — pure helpers over existing AuditLog.
 * No second audit store. Scope by caller workspace/market; allow-list redaction only (no PHI).
 */

export type AuditWorkspaceScope = 'global' | 'marketplace' | 'business' | 'shared';

/** Action prefixes that are Control Center-relevant (denials, internal.*, integrity). */
export const CC_AUDIT_ACTION_PREFIXES = ['auth.denied.', 'internal.', 'audit.'] as const;

/** Resources written by Control Center / integrity paths. */
export const CC_AUDIT_RESOURCES = [
  'control-center',
  'control-center-auth',
  'InternalBackOffice',
  'AuditChainCheckpoint',
] as const;

/**
 * Allow-listed metadata keys for Audit Center responses.
 * Mirrors #141 denial sanitizer + safe ops correlation fields — never clinical free text.
 */
export const SAFE_AUDIT_META_KEYS = new Set([
  'code',
  'path',
  'workspace',
  'market',
  'allowed',
  'roles',
  'class',
  'outcome',
  'correlationId',
  'route',
  'count',
  'status',
  'kiorlyMarket',
  'kiorlyMarket',
  'itemCount',
  'total',
]);

export type AuditLogLike = {
  id: string;
  actor: string;
  action: string;
  resource: string;
  resourceId?: string | null;
  metadata?: unknown;
  createdAt: Date | string;
};

export type RedactedAuditEvent = {
  id: string;
  actor: string;
  action: string;
  outcome: string | null;
  resource: string;
  resourceId: string | null;
  route: string | null;
  correlationId: string | null;
  workspace: AuditWorkspaceScope;
  market: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
};

export function isControlCenterAuditAction(action: string): boolean {
  return (CC_AUDIT_ACTION_PREFIXES as readonly string[]).some((p) => action.startsWith(p));
}

export function isControlCenterAuditResource(resource: string): boolean {
  return (CC_AUDIT_RESOURCES as readonly string[]).includes(resource as (typeof CC_AUDIT_RESOURCES)[number]);
}

export function isControlCenterAuditRow(row: Pick<AuditLogLike, 'action' | 'resource'>): boolean {
  return isControlCenterAuditAction(row.action) || isControlCenterAuditResource(row.resource);
}

function asMeta(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw as Record<string, unknown>;
}

/** Infer workspace scope from action/resource/metadata (never from client input). */
export function inferAuditWorkspace(row: Pick<AuditLogLike, 'action' | 'resource' | 'metadata'>): AuditWorkspaceScope {
  const meta = asMeta(row.metadata);
  const ws = typeof meta.workspace === 'string' ? meta.workspace.trim().toLowerCase() : '';
  if (ws === 'global' || ws === 'marketplace' || ws === 'business') return ws;

  if (row.action.startsWith('auth.denied.') || row.resource === 'control-center-auth') return 'shared';
  if (row.resource === 'control-center' || row.resource === 'InternalBackOffice' || row.resource === 'AuditChainCheckpoint') {
    return 'global';
  }
  if (row.action.startsWith('internal.')) {
    // Product-tagged internal actions (future); default shared so both product seats can see denials/ops.
    if (row.action.includes('.marketplace.') || row.action.includes('.mx.')) return 'marketplace';
    if (row.action.includes('.business.') || row.action.includes('.kiorly.')) return 'business';
    return 'shared';
  }
  if (row.action.startsWith('audit.')) return 'global';
  return 'shared';
}

/**
 * Deny cross-scope: marketplace seat must not see business-only rows (and vice versa).
 * Shared rows are visible to any caller who may open Audit Center.
 * Country: when metadata.market is set, it must be in allowedMarkets.
 */
export function eventVisibleToCaller(
  row: Pick<AuditLogLike, 'action' | 'resource' | 'metadata'>,
  callerWorkspaces: readonly string[],
  allowedMarkets: readonly string[],
): boolean {
  if (!isControlCenterAuditRow(row)) return false;

  const meta = asMeta(row.metadata);
  const market = typeof meta.market === 'string' ? meta.market.trim().toUpperCase() : '';
  if (market && !allowedMarkets.map((m) => m.toUpperCase()).includes(market)) return false;

  const scope = inferAuditWorkspace(row);
  if (scope === 'shared') return true;
  if (callerWorkspaces.includes('global')) return true;
  return callerWorkspaces.includes(scope);
}

/** Allow-list redaction — drops clinical / free-text payloads. */
export function redactAuditMetadata(raw: unknown): Record<string, unknown> {
  const meta = asMeta(raw);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(meta)) {
    if (!SAFE_AUDIT_META_KEYS.has(k)) continue;
    if (v == null) {
      out[k] = null;
      continue;
    }
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = typeof v === 'string' ? v.slice(0, 128) : v;
      continue;
    }
    if (Array.isArray(v) && v.every((x) => typeof x === 'string' || typeof x === 'number')) {
      out[k] = v.map((x) => String(x).slice(0, 64)).slice(0, 20);
    }
  }
  return out;
}

export function projectAuditEvent(row: AuditLogLike): RedactedAuditEvent {
  const meta = redactAuditMetadata(row.metadata);
  const outcome =
    typeof meta.outcome === 'string'
      ? meta.outcome
      : typeof meta.code === 'string'
        ? meta.code
        : row.action.startsWith('auth.denied.')
          ? 'DENIED'
          : null;
  const route =
    typeof meta.path === 'string'
      ? meta.path
      : typeof meta.route === 'string'
        ? meta.route
        : row.resourceId && String(row.resourceId).includes('/')
          ? String(row.resourceId)
          : null;
  const correlationId = typeof meta.correlationId === 'string' ? meta.correlationId : null;
  const market = typeof meta.market === 'string' ? meta.market.toUpperCase() : null;
  const createdAt = typeof row.createdAt === 'string' ? row.createdAt : row.createdAt.toISOString();

  return {
    id: row.id,
    actor: String(row.actor).slice(0, 128),
    action: row.action,
    outcome,
    resource: row.resource,
    resourceId: row.resourceId ?? null,
    route,
    correlationId,
    workspace: inferAuditWorkspace(row),
    market,
    metadata: meta,
    createdAt,
  };
}

export type AuditCenterFilters = {
  action?: string;
  actor?: string;
  from?: string;
  to?: string;
  take?: number;
};

/** Normalize query filters for the Audit Center list (safe bounds only). */
export function normalizeAuditCenterFilters(input: AuditCenterFilters): {
  actionPrefix?: string;
  actor?: string;
  from?: Date;
  to?: Date;
  take: number;
} {
  const rawTake = input.take == null ? 50 : Number(input.take);
  const take = Math.min(200, Math.max(1, Number.isFinite(rawTake) ? rawTake : 50));
  const actionRaw = typeof input.action === 'string' ? input.action.trim().slice(0, 96) : '';
  const actorRaw = typeof input.actor === 'string' ? input.actor.trim().slice(0, 128) : '';
  let from: Date | undefined;
  let to: Date | undefined;
  if (input.from) {
    const d = new Date(input.from);
    if (!Number.isNaN(d.getTime())) from = d;
  }
  if (input.to) {
    const d = new Date(input.to);
    if (!Number.isNaN(d.getTime())) to = d;
  }
  return {
    actionPrefix: actionRaw || undefined,
    actor: actorRaw || undefined,
    from,
    to,
    take,
  };
}
