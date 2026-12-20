/**
 * Control Center approvals inbox helpers (Master Prompt §27).
 * Aggregates existing maker-checker queues into actionable rows — no second SoR.
 * Decisions bind to domain decide paths; this module never mutates approval records.
 */

export type ApprovalWorkspace = 'global' | 'marketplace' | 'business';
export type ApprovalDecision = 'approve' | 'reject' | 'withdraw';
export type ApprovalType =
  | 'flag_request'
  | 'partner'
  | 'plan_proposal'
  | 'seo_version'
  | 'campaign_approval'
  | 'jit';

export interface ApprovalDecideBinding {
  /** Domain HTTP method (always POST for current maker-checker decides). */
  method: 'POST';
  /** Exact path per decision, relative to /api/v1 (no leading slash required). */
  paths: Partial<Record<ApprovalDecision, string>>;
  /** Extra body fields the domain requires (e.g. campaign snapshotHash). */
  body?: Record<string, unknown>;
  /** Whether reject requires a non-empty reason string. */
  rejectNeedsReason?: boolean;
}

export interface ActionableApprovalItem {
  id: string;
  type: ApprovalType;
  label: string;
  scope: string;
  resource: string;
  resourceDetail?: string;
  requester: string | null;
  requestedAt: string;
  ageSeconds: number;
  workspace: ApprovalWorkspace;
  to: string;
  actions: ApprovalDecision[];
  decide: ApprovalDecideBinding;
}

const TAKE = 25;

export function ageSeconds(requestedAt: Date | string, now = new Date()): number {
  const t = typeof requestedAt === 'string' ? Date.parse(requestedAt) : requestedAt.getTime();
  if (!Number.isFinite(t)) return 0;
  return Math.max(0, Math.floor((now.getTime() - t) / 1000));
}

/** Domains refuse self-approve; UI uses the same check to hide Approve. */
export function isSelfApprover(requester: string | null | undefined, actorSub: string | null | undefined): boolean {
  if (!requester || !actorSub) return false;
  return requester === actorSub;
}

/** Actions visible to the actor: withdraw only for the maker; approve never for the maker. */
export function actionsForActor(
  actions: readonly ApprovalDecision[],
  requester: string | null | undefined,
  actorSub: string | null | undefined,
): ApprovalDecision[] {
  const mine = isSelfApprover(requester, actorSub);
  return actions.filter((a) => {
    if (a === 'approve') return !mine;
    if (a === 'withdraw') return mine;
    return true; // reject: domains differ; still allow UI (server is authoritative)
  });
}

export function flagItem(row: {
  id: string;
  flagKey: string;
  scope: string;
  scopeId: string;
  requestedBy: string;
  createdAt: Date | string;
}, now = new Date()): ActionableApprovalItem {
  const scopeLabel = row.scopeId ? `${row.scope}:${row.scopeId}` : row.scope;
  return {
    id: `flag:${row.id}`,
    type: 'flag_request',
    label: `Flag ${row.flagKey} → OFF`,
    scope: scopeLabel,
    resource: row.id,
    resourceDetail: row.flagKey,
    requester: row.requestedBy,
    requestedAt: iso(row.createdAt),
    ageSeconds: ageSeconds(row.createdAt, now),
    workspace: 'global',
    to: '/flags',
    actions: ['approve', 'reject'],
    decide: {
      method: 'POST',
      paths: {
        approve: `admin/flags/requests/${row.id}/approve`,
        reject: `admin/flags/requests/${row.id}/reject`,
      },
    },
  };
}

export function partnerItem(row: {
  id: string;
  kind: string;
  name: string;
  market: string;
  requestedBy: string | null;
  updatedAt: Date | string;
  createdAt?: Date | string;
}, now = new Date()): ActionableApprovalItem {
  const at = row.updatedAt ?? row.createdAt ?? new Date();
  return {
    id: `partner:${row.id}`,
    type: 'partner',
    label: `${row.kind} · ${row.name}`,
    scope: row.market,
    resource: row.id,
    resourceDetail: row.kind,
    requester: row.requestedBy,
    requestedAt: iso(at),
    ageSeconds: ageSeconds(at, now),
    workspace: 'business',
    to: `/partner-onboarding/${row.id}`,
    actions: ['approve', 'reject'],
    decide: {
      method: 'POST',
      paths: {
        approve: `admin/onboarding/partners/${row.id}/approve`,
        reject: `admin/onboarding/partners/${row.id}/reject`,
      },
      rejectNeedsReason: true,
    },
  };
}

export function planProposalItem(row: {
  id: string;
  product: string;
  planKey: string;
  marketCode: string;
  interval: string;
  amount: string;
  currency: string;
  proposedBy: string;
  proposedAt: Date | string;
}, now = new Date()): ActionableApprovalItem {
  return {
    id: `plan:${row.id}`,
    type: 'plan_proposal',
    label: `${row.product} ${row.planKey} ${row.interval} ${row.amount} ${row.currency}`,
    scope: row.marketCode,
    resource: row.id,
    resourceDetail: `${row.product}/${row.planKey}`,
    requester: row.proposedBy,
    requestedAt: iso(row.proposedAt),
    ageSeconds: ageSeconds(row.proposedAt, now),
    workspace: 'business',
    to: '/kiorly-plans',
    actions: ['approve', 'reject', 'withdraw'],
    decide: {
      method: 'POST',
      paths: {
        approve: `admin/kiorly-plans/proposals/${row.id}/approve`,
        reject: `admin/kiorly-plans/proposals/${row.id}/reject`,
        withdraw: `admin/kiorly-plans/proposals/${row.id}/withdraw`,
      },
    },
  };
}

export function seoVersionItem(row: {
  id: string;
  surface: string;
  section: string;
  version: number;
  createdBy: string;
  createdAt: Date | string;
}, now = new Date()): ActionableApprovalItem {
  return {
    id: `seo:${row.id}`,
    type: 'seo_version',
    label: `SEO ${row.surface} · ${row.section} v${row.version}`,
    scope: row.surface,
    resource: row.id,
    resourceDetail: `${row.section}@${row.version}`,
    requester: row.createdBy,
    requestedAt: iso(row.createdAt),
    ageSeconds: ageSeconds(row.createdAt, now),
    workspace: 'global',
    to: '/seo',
    actions: ['approve', 'reject', 'withdraw'],
    decide: {
      method: 'POST',
      paths: {
        approve: `admin/seo-settings/${row.surface}/versions/${row.id}/approve`,
        reject: `admin/seo-settings/${row.surface}/versions/${row.id}/reject`,
        withdraw: `admin/seo-settings/${row.surface}/versions/${row.id}/withdraw`,
      },
    },
  };
}

export function campaignApprovalItem(row: {
  id: string;
  campaignId: string;
  kind: string;
  requestedBy: string;
  requestedAt: Date | string;
  snapshotHash: string;
  campaign?: { name?: string | null; market?: string | null; key?: string | null } | null;
}, now = new Date()): ActionableApprovalItem {
  const name = row.campaign?.name || row.campaign?.key || row.campaignId;
  return {
    id: `campaign:${row.id}`,
    type: 'campaign_approval',
    label: `Campaign ${name} · ${row.kind}`,
    scope: row.campaign?.market ?? '—',
    resource: row.id,
    resourceDetail: row.campaignId,
    requester: row.requestedBy,
    requestedAt: iso(row.requestedAt),
    ageSeconds: ageSeconds(row.requestedAt, now),
    workspace: 'marketplace',
    to: '/growth/approvals',
    actions: ['approve', 'reject'],
    decide: {
      method: 'POST',
      paths: {
        approve: `admin/growth/campaigns/approvals/${row.id}/decide`,
        reject: `admin/growth/campaigns/approvals/${row.id}/decide`,
      },
      body: { snapshotHash: row.snapshotHash },
      rejectNeedsReason: true,
    },
  };
}

/** Pending JIT elevation — decide paths bind to ControlCenterJitService (PAM). Activate stays on the JIT page. */
export function jitItem(row: {
  id: string;
  granteeSub: string;
  requestedBy: string | null;
  requestedRoles: string[];
  reason: string;
  scopeMarket?: string | null;
  scopeProduct?: string | null;
  createdAt: Date | string;
}, now = new Date()): ActionableApprovalItem {
  const roles = (row.requestedRoles ?? []).join(', ') || '—';
  const scopeParts = [row.scopeProduct, row.scopeMarket].filter(Boolean);
  return {
    id: `jit:${row.id}`,
    type: 'jit',
    label: `JIT ${roles} → ${row.granteeSub}`,
    scope: scopeParts.length ? scopeParts.join(':') : 'global',
    resource: row.id,
    resourceDetail: row.reason?.slice(0, 80) || undefined,
    requester: row.requestedBy,
    requestedAt: iso(row.createdAt),
    ageSeconds: ageSeconds(row.createdAt, now),
    workspace: 'global',
    to: '/control-center/jit',
    actions: ['approve', 'reject', 'withdraw'],
    decide: {
      method: 'POST',
      paths: {
        approve: `admin/internal/control-center/jit/${row.id}/approve`,
        reject: `admin/internal/control-center/jit/${row.id}/reject`,
        withdraw: `admin/internal/control-center/jit/${row.id}/cancel`,
      },
      rejectNeedsReason: true,
    },
  };
}

export const APPROVALS_INBOX_TAKE = TAKE;

function iso(d: Date | string): string {
  return typeof d === 'string' ? d : d.toISOString();
}
