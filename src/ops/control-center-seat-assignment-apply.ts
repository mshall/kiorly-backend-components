/**
 * FINAL-013 / CLOSE-001 / CLOSE-002: marketplace projection of structured Control Center seats under a
 * Passport MigrationApproval (Account #59 / MAPR-).
 *
 * Provenance rules (CLOSE-001):
 * - The client sends an approval REFERENCE (`approvalId`) only. Inline approval objects, client-declared
 *   deployment env and client-supplied owner snapshots are refused (`CLIENT_AUTHORITY_REJECTED`).
 * - The authoritative record is fetched server-to-server from Passport (`GET …/approvals/:id`) and
 *   verified against the deployment binding derived from SERVER config only (`serverDeploymentBinding`).
 * - The approval binds the full structured payload: the approved Passport mappings must equal the
 *   submitted mappings exactly, and the operator must echo the server-computed
 *   `structuredAssignmentsDigest` (every seat dimension, env and policy version) they reviewed in dry run.
 *
 * Authority rules (CLOSE-002 / FINAL-GAP-04): Passport owns role assignments. The marketplace only
 * materialises a projection AFTER Passport has executed the approval, never ahead of it, and never
 * writes Passport. When Passport returns `structuredAssignments`, those seats are projected —
 * flat `toRoles` catalog synthesis is compatibility-only and must not expand beyond Passport.
 * This module never touches IdP persistence tables (`idp_*`) and never flips
 * CONTROL_CENTER_LEGACY_BROAD_WORKSPACE. Elevation kill-switch is enforced by `validateMigrationApplyRequest`.
 * Projection rows are NOT an authorization authority — JWT `kx_role_assignments` from Passport are.
 */
import { createHash } from 'node:crypto';
import {
  MIGRATION_APPROVAL_ID_PATTERN,
  SEC04_MIGRATION_POLICY_VERSION,
  canonicalizeMigrationMappings,
  computeMigrationMappingsDigest,
  proposeStructuredAssignmentBinding,
  proposeStructuredBindingsForRoles,
  protectLastPlatformOwner,
  validateMigrationApplyRequest,
  type MigrationApplyMapping,
  type StructuredAssignmentBinding,
} from './control-center-migration';

/** Passport `MIGRATION_APPROVAL_POLICY.version` this marketplace build accepts (kiorly-account dev-idp). */
export const PASSPORT_MAPR_POLICY_VERSIONS: readonly string[] = ['cc-mig-approval-v1'];

/** Body fields that would let the caller assert its own authority; refused on every path. */
export const CLIENT_AUTHORITY_FIELDS = [
  'maprApproval',
  'approval',
  'approvalRecord',
  'deploymentEnv',
  'environment',
  'targetEnvironment',
  'identityRealm',
  'currentPlatformOwners',
  'approvedBy',
  'executionStatus',
] as const;

/** Structured-seat payload version folded into `structuredAssignmentsDigest`. */
export const STRUCTURED_SEAT_DIGEST_VERSION = 'cc-seat-proj-v1';

type Refusal = { ok: false; code: string; message: string; details?: Record<string, unknown> };

/** Passport `viewApproval` response (kiorly-account `control-center-migration.ts`), as returned server-to-server. */
export type PassportMaprRecord = {
  approvalId: string;
  migrationRequestId?: string | null;
  requestedBy?: string | null;
  approvedBy?: string | null;
  mappings: Array<{ passportSub: string; fromRoles: string[]; toRoles: string[] }>;
  mappingsDigest: string;
  targetEnvironment: string;
  identityRealm: string;
  policyVersion: string;
  approvalStatus: string;
  executionStatus: string;
  approvedAt?: string | null;
  executedAt?: string | null;
  executedBy?: string | null;
  expiresAt?: string | null;
  revokedAt?: string | null;
  /** Optional: when Passport binds the structured seat payload itself, it must equal ours. */
  structuredAssignmentsDigest?: string | null;
  /**
   * FINAL-GAP-04: Passport SoR structured seats after MAPR execution.
   * When present, marketplace projection MUST use these — never invent authority from flat toRoles alone.
   */
  structuredAssignments?: ReadonlyArray<{
    passportSub: string;
    role: string;
    productScope?: string;
    countries?: readonly string[];
    verticals?: readonly string[];
    organizations?: readonly string[];
    tenants?: readonly string[];
    facilities?: readonly string[];
    branches?: readonly string[];
    resources?: readonly string[];
    permissions?: readonly string[];
    permissionRefs?: readonly string[];
    status?: string;
    effectiveFrom?: string | null;
    effectiveUntil?: string | null;
    assignmentVersion?: number;
    approvalRef?: string | null;
    policyVersion?: string;
  }> | null;
  authority?: 'PASSPORT';
};

export type DeploymentBinding = { environment: string; identityRealm: string };

/**
 * Deployment binding from SERVER config only. Mirrors Passport `deploymentFromEnv`:
 * KX_ENV → KIORLY_ENV → KIORLY_ENV → ENV_TAG, lower-cased, `kx-` stripped, `pro` → `prod`, empty → `local`.
 * Production with no declared env fails closed (never silently `local`). Realm = `passport:<OIDC issuer>`.
 */
export function serverDeploymentBinding(
  env: NodeJS.ProcessEnv,
  issuer: string,
): { ok: true; binding: DeploymentBinding } | Refusal {
  const raw = (env.KX_ENV ?? env.KIORLY_ENV ?? env.KIORLY_ENV ?? env.ENV_TAG ?? '').trim().toLowerCase().replace(/^kx-/, '');
  if (!raw && env.NODE_ENV === 'production') {
    return { ok: false, code: 'DEPLOYMENT_ENV_UNCONFIGURED', message: 'KX_ENV must be declared on production deployments before MAPR seat projection can run' };
  }
  const iss = String(issuer ?? '').trim().replace(/\/+$/, '');
  if (!iss) return { ok: false, code: 'IDENTITY_REALM_UNCONFIGURED', message: 'OIDC issuer is not configured; cannot bind MAPR approvals to an identity realm' };
  return { ok: true, binding: { environment: raw === '' ? 'local' : raw === 'pro' ? 'prod' : raw, identityRealm: `passport:${iss}` } };
}

/** Refuse any body field through which the caller could assert approval, environment or owner state. */
export function rejectClientAuthorityFields(body: Record<string, unknown>): Refusal | null {
  const present = CLIENT_AUTHORITY_FIELDS.filter((k) => body != null && Object.prototype.hasOwnProperty.call(body, k));
  if (!present.length) return null;
  return {
    ok: false,
    code: 'CLIENT_AUTHORITY_REJECTED',
    message: 'Send the approvalId reference only; approval records, deployment env and owner snapshots are resolved server-side from Passport',
    details: { fields: present },
  };
}

const sameStringSet = (a: readonly string[], b: readonly string[]) => {
  const sa = new Set(a);
  return sa.size === new Set(b).size && b.every((x) => sa.has(x));
};

/**
 * Verify a Passport-fetched MAPR against the submitted mappings and the server deployment binding.
 * Projection requires Passport to have EXECUTED the approval (CLOSE-002: never ahead of Passport).
 */
export function verifyPassportMaprRecord(input: {
  approvalId: string;
  mappingsDigest: string;
  mappings: readonly MigrationApplyMapping[];
  record: PassportMaprRecord | null | undefined;
  binding: DeploymentBinding;
  acceptedPolicyVersions?: readonly string[];
}): { ok: true; record: PassportMaprRecord } | Refusal {
  const rec = input.record;
  if (!rec || typeof rec !== 'object') return { ok: false, code: 'APPROVAL_UNKNOWN', message: 'Passport returned no MigrationApproval for approvalId' };
  if (!MIGRATION_APPROVAL_ID_PATTERN.test(input.approvalId) || rec.approvalId !== input.approvalId) {
    return { ok: false, code: 'APPROVAL_UNKNOWN', message: 'Passport record does not match the requested approvalId' };
  }
  const approvalStatus = String(rec.approvalStatus ?? '').toLowerCase();
  if (approvalStatus === 'revoked' || rec.revokedAt) return { ok: false, code: 'APPROVAL_REVOKED', message: 'MigrationApproval was revoked in Passport' };
  if (approvalStatus !== 'approved') {
    return { ok: false, code: 'APPROVAL_NOT_APPROVED', message: 'MigrationApproval is not approved in Passport', details: { approvalStatus: rec.approvalStatus ?? null } };
  }
  if (String(rec.executionStatus ?? '').toLowerCase() !== 'executed') {
    return {
      ok: false,
      code: 'APPROVAL_NOT_EXECUTED',
      message: 'Passport has not executed this MigrationApproval; the marketplace projection never runs ahead of Passport',
      details: { executionStatus: rec.executionStatus ?? null },
    };
  }
  if (!rec.approvedBy || !rec.requestedBy) return { ok: false, code: 'APPROVER_UNAUTHORIZED', message: 'Passport record is missing requester or approver' };
  if (rec.approvedBy === rec.requestedBy) return { ok: false, code: 'SELF_APPROVAL_FORBIDDEN', message: 'Passport record shows the requester approved their own migration' };
  if (String(rec.targetEnvironment ?? '') !== input.binding.environment) {
    return {
      ok: false,
      code: 'APPROVAL_ENV_MISMATCH',
      message: 'MigrationApproval was issued for another deployment environment',
      details: { approvalEnv: rec.targetEnvironment ?? null, deploymentEnv: input.binding.environment },
    };
  }
  if (String(rec.identityRealm ?? '').replace(/\/+$/, '') !== input.binding.identityRealm) {
    return { ok: false, code: 'APPROVAL_REALM_MISMATCH', message: 'MigrationApproval was issued in another identity realm' };
  }
  const accepted = input.acceptedPolicyVersions ?? PASSPORT_MAPR_POLICY_VERSIONS;
  if (!accepted.includes(String(rec.policyVersion ?? ''))) {
    return { ok: false, code: 'APPROVAL_POLICY_STALE', message: 'MigrationApproval policy version is not accepted by this build', details: { policyVersion: rec.policyVersion ?? null } };
  }
  const recDigest = String(rec.mappingsDigest ?? '').trim().toLowerCase();
  if (!Array.isArray(rec.mappings) || !rec.mappings.length) {
    return { ok: false, code: 'APPROVAL_RECORD_INTEGRITY', message: 'Passport record carries no mappings' };
  }
  const recMappings = rec.mappings.map((m) => ({
    passportSub: String(m?.passportSub ?? ''),
    fromRoles: Array.isArray(m?.fromRoles) ? m.fromRoles.map(String) : [],
    toRoles: Array.isArray(m?.toRoles) ? m.toRoles.map(String) : [],
  }));
  if (computeMigrationMappingsDigest(recMappings) !== recDigest) {
    return { ok: false, code: 'APPROVAL_RECORD_INTEGRITY', message: 'Passport record mappings do not re-hash to its digest' };
  }
  if (recDigest !== input.mappingsDigest.toLowerCase()) {
    return { ok: false, code: 'APPROVAL_DIGEST_MISMATCH', message: 'Submitted mappings digest differs from the approved Passport record' };
  }
  const approved = canonicalizeMigrationMappings(recMappings);
  const submitted = canonicalizeMigrationMappings(input.mappings);
  const exact = approved.length === submitted.length && approved.every((a, i) => {
    const s = submitted[i]!;
    return a.passportSub === s.passportSub && sameStringSet(a.fromRoles, s.fromRoles) && sameStringSet(a.toRoles, s.toRoles);
  });
  if (!exact) return { ok: false, code: 'MAPPINGS_NOT_APPROVED', message: 'Submitted mappings differ from the approved Passport record' };
  return { ok: true, record: rec };
}

export type PlannedSeatAssignment = {
  passportSub: string;
  binding: StructuredAssignmentBinding;
  fromRoles: readonly string[];
  toRoles: readonly string[];
};

export type SeatAssignmentApplyPlan = {
  approvalId: string;
  mappingsDigest: string;
  structuredAssignmentsDigest: string;
  policyVersion: string;
  deployment: DeploymentBinding;
  mappings: MigrationApplyMapping[];
  namedPlatformOwnerSubs: string[];
  assignments: PlannedSeatAssignment[];
  provenance: {
    source: 'passport';
    approvalId: string;
    migrationRequestId: string | null;
    requestedBy: string;
    approvedBy: string;
    executedBy: string | null;
    executedAt: string | null;
    passportPolicyVersion: string;
    targetEnvironment: string;
    identityRealm: string;
  };
};

const sortedUnique = (xs: readonly string[]) => [...new Set(xs.map(String))].sort();

/** Canonical SHA-256 over every structured seat dimension (one row per seat), env and policy version. */
export function computeStructuredAssignmentsDigest(assignments: readonly PlannedSeatAssignment[]): string {
  const rows = assignments
    .map((a) => ({
      passportSub: a.passportSub,
      role: a.binding.role,
      productScope: String(a.binding.productScope),
      countries: sortedUnique(a.binding.countries),
      verticals: sortedUnique(a.binding.verticals),
      organizations: sortedUnique(a.binding.organizations),
      tenants: sortedUnique(a.binding.tenants),
      resources: sortedUnique(a.binding.resources),
      permissions: sortedUnique(a.binding.permissions),
      status: a.binding.effectivity.status,
      effectiveFrom: a.binding.effectivity.effectiveFrom,
      effectiveUntil: a.binding.effectivity.effectiveUntil,
      env: a.binding.env,
      policyVersion: a.binding.version,
    }))
    .sort((x, y) => (x.passportSub + '\u0000' + x.role < y.passportSub + '\u0000' + y.role ? -1 : 1));
  return createHash('sha256').update(JSON.stringify({ v: STRUCTURED_SEAT_DIGEST_VERSION, rows }), 'utf8').digest('hex');
}

/**
 * Plan the marketplace seat projection from a validated body + Passport-fetched record + server binding.
 * Pure: callers fetch the record, persist rows and revoke sessions. Inline approval objects are refused upstream.
 */
export function planSeatAssignmentApply(
  body: Record<string, unknown>,
  opts: {
    record: PassportMaprRecord | null | undefined;
    binding: DeploymentBinding;
    env?: NodeJS.ProcessEnv;
    acceptedPolicyVersions?: readonly string[];
    /** Dry run may omit the structured digest (it is what dry run returns). */
    requireStructuredDigest?: boolean;
  },
): { ok: true; plan: SeatAssignmentApplyPlan } | Refusal {
  const processEnv = opts.env ?? process.env;
  const authority = rejectClientAuthorityFields(body ?? {});
  if (authority) return authority;
  const preflight = validateMigrationApplyRequest(body ?? {}, processEnv);
  if (!preflight.ok) return preflight;

  const trusted = verifyPassportMaprRecord({
    approvalId: preflight.approvalId,
    mappingsDigest: preflight.mappingsDigest,
    mappings: preflight.mappings,
    record: opts.record,
    binding: opts.binding,
    acceptedPolicyVersions: opts.acceptedPolicyVersions,
  });
  if (!trusted.ok) return trusted;
  const rec = trusted.record;

  for (const sub of preflight.namedPlatformOwnerSubs) {
    const m = preflight.mappings.find((x) => x.passportSub === sub);
    if (!m || !m.toRoles.includes('platform_owner')) {
      return { ok: false, code: 'NAMED_OWNER_NOT_APPROVED', message: 'namedPlatformOwnerSubs may only list subjects the approved record moves to platform_owner', details: { passportSub: sub } };
    }
  }

  const assignments: PlannedSeatAssignment[] = [];
  const passportSeats = Array.isArray(rec.structuredAssignments) ? rec.structuredAssignments : [];
  if (passportSeats.length) {
    // FINAL-GAP-04: Passport SoR is authoritative — project those seats; do not re-derive from flat toRoles.
    const bySub = new Map(preflight.mappings.map((m) => [m.passportSub, m]));
    for (const seat of passportSeats) {
      const sub = String(seat.passportSub ?? '').trim();
      const role = String(seat.role ?? '').trim();
      if (!sub || !role) {
        return { ok: false, code: 'PASSPORT_STRUCTURED_MALFORMED', message: 'Passport structuredAssignments row is missing passportSub or role' };
      }
      const m = bySub.get(sub);
      if (!m) {
        return {
          ok: false,
          code: 'PROJECTION_EXPANDS_PASSPORT',
          message: 'Passport structured seat subject is outside the approved mappings; refusing unauthorized local expansion',
          details: { passportSub: sub },
        };
      }
      if (!m.toRoles.includes(role)) {
        return {
          ok: false,
          code: 'PROJECTION_EXPANDS_PASSPORT',
          message: 'Passport structured seat role is not in approved toRoles; refusing stale expanded permissions',
          details: { passportSub: sub, role },
        };
      }
      const named = preflight.namedPlatformOwnerSubs.includes(sub);
      const fallback = proposeStructuredAssignmentBinding(role, {
        founderNamedPlatformOwner: named,
        env: opts.binding.environment,
      });
      const permissions = sortedUnique([...(seat.permissions ?? seat.permissionRefs ?? fallback.permissions)]);
      assignments.push({
        passportSub: sub,
        fromRoles: m.fromRoles,
        toRoles: m.toRoles,
        binding: {
          role,
          family: fallback.family,
          productScope: (seat.productScope as typeof fallback.productScope) ?? fallback.productScope,
          countries: seat.countries?.length ? [...seat.countries] : [...fallback.countries],
          verticals: seat.verticals?.length ? [...seat.verticals] : [...fallback.verticals],
          organizations: seat.organizations?.length ? [...seat.organizations] : [...fallback.organizations],
          tenants: seat.tenants?.length ? [...seat.tenants] : [...fallback.tenants],
          resources: seat.resources?.length ? [...seat.resources] : [...fallback.resources],
          permissions,
          effectivity: {
            status: 'ACTIVE',
            effectiveFrom: null,
            effectiveUntil: null,
          },
          env: opts.binding.environment,
          version: seat.policyVersion ?? fallback.version,
        },
      });
    }
  } else {
    // Compat: older Passport without structuredAssignments still synthesizes from approved toRoles.
    for (const m of preflight.mappings) {
      const named = preflight.namedPlatformOwnerSubs.includes(m.passportSub);
      for (const binding of proposeStructuredBindingsForRoles(m.toRoles, { founderNamedPlatformOwner: named, env: opts.binding.environment })) {
        assignments.push({ passportSub: m.passportSub, binding, fromRoles: m.fromRoles, toRoles: m.toRoles });
      }
    }
  }
  const structuredAssignmentsDigest = computeStructuredAssignmentsDigest(assignments);
  const submitted = typeof body?.structuredAssignmentsDigest === 'string' ? body.structuredAssignmentsDigest.trim().toLowerCase() : '';
  if (opts.requireStructuredDigest !== false) {
    if (!/^[0-9a-f]{64}$/.test(submitted)) {
      return { ok: false, code: 'STRUCTURED_DIGEST_REQUIRED', message: 'structuredAssignmentsDigest from the dry run is required; run with dryRun:true and review the seats first' };
    }
    if (submitted !== structuredAssignmentsDigest) {
      return { ok: false, code: 'STRUCTURED_DIGEST_MISMATCH', message: 'structuredAssignmentsDigest differs from the seats the approved record produces on this deployment' };
    }
  }
  // When Passport only published a digest (no seat array), keep equality vs marketplace digest.
  // When Passport published structuredAssignments, marketplace digest is derived from those seats — Passport's
  // own digest algorithm may differ; authority is the seat list, not a second local synthesis.
  const passportStructured = typeof rec.structuredAssignmentsDigest === 'string' ? rec.structuredAssignmentsDigest.trim().toLowerCase() : '';
  if (passportStructured && !passportSeats.length && passportStructured !== structuredAssignmentsDigest) {
    return { ok: false, code: 'STRUCTURED_DIGEST_MISMATCH', message: 'Passport-bound structured digest differs from the seats this deployment would write' };
  }

  return {
    ok: true,
    plan: {
      approvalId: preflight.approvalId,
      mappingsDigest: preflight.mappingsDigest,
      structuredAssignmentsDigest,
      policyVersion: SEC04_MIGRATION_POLICY_VERSION,
      deployment: opts.binding,
      mappings: preflight.mappings,
      namedPlatformOwnerSubs: preflight.namedPlatformOwnerSubs,
      assignments,
      provenance: {
        source: 'passport',
        approvalId: rec.approvalId,
        migrationRequestId: rec.migrationRequestId ?? null,
        requestedBy: String(rec.requestedBy),
        approvedBy: String(rec.approvedBy),
        executedBy: rec.executedBy ?? null,
        executedAt: rec.executedAt ?? null,
        passportPolicyVersion: rec.policyVersion,
        targetEnvironment: rec.targetEnvironment,
        identityRealm: rec.identityRealm,
      },
    },
  };
}

/**
 * Server-side last Platform Owner gate over the marketplace projection (never a client snapshot).
 * Current owners = ACTIVE projected break-glass seats ∪ mapped subjects whose approved fromRoles hold break-glass.
 */
export function seatProjectionLastOwnerGate(input: {
  activeOwnerSeats: ReadonlyArray<{ passportSub: string; role: string }>;
  mappings: readonly MigrationApplyMapping[];
}): { ok: true } | Refusal {
  const owners = new Map<string, string[]>();
  for (const s of input.activeOwnerSeats) owners.set(s.passportSub, [...(owners.get(s.passportSub) ?? []), s.role]);
  for (const m of input.mappings) {
    if (m.fromRoles.some((r) => r === 'platform_owner' || r === 'super_admin')) owners.set(m.passportSub, [...m.fromRoles]);
  }
  if (!owners.size) return { ok: true };
  const gate = protectLastPlatformOwner({
    currentOwners: [...owners.entries()].map(([passportSub, roles]) => ({ passportSub, roles })),
    mappings: input.mappings,
  });
  return gate.ok ? { ok: true } : { ok: false, code: gate.code, message: gate.message };
}

/** Idempotency fingerprint of one apply request (same approval + same payload ⇒ same key). */
export function seatApplyRequestKey(plan: Pick<SeatAssignmentApplyPlan, 'approvalId' | 'mappingsDigest' | 'structuredAssignmentsDigest'>): string {
  return createHash('sha256').update(`${plan.approvalId}|${plan.mappingsDigest}|${plan.structuredAssignmentsDigest}`, 'utf8').digest('hex');
}

/** Row shape persisted for one structured seat (no Nest). */
export function seatAssignmentRowFromPlan(
  planned: PlannedSeatAssignment,
  meta: { approvalId: string; mappingsDigest: string; applyRunId: string; id: string },
): {
  id: string;
  passportSub: string;
  role: string;
  productScope: string;
  countries: string[];
  verticals: string[];
  organizations: string[];
  tenants: string[];
  resources: string[];
  permissions: string[];
  status: 'ACTIVE';
  effectiveFrom: null;
  effectiveUntil: null;
  env: string;
  policyVersion: string;
  approvalId: string;
  mappingsDigest: string;
  applyRunId: string;
  source: 'mapr_apply';
} {
  const b = planned.binding;
  return {
    id: meta.id,
    passportSub: planned.passportSub,
    role: b.role,
    productScope: String(b.productScope),
    countries: [...b.countries],
    verticals: [...b.verticals],
    organizations: [...b.organizations],
    tenants: [...b.tenants],
    resources: [...b.resources],
    permissions: [...b.permissions],
    status: 'ACTIVE',
    effectiveFrom: null,
    effectiveUntil: null,
    env: b.env,
    policyVersion: b.version,
    approvalId: meta.approvalId,
    mappingsDigest: meta.mappingsDigest,
    applyRunId: meta.applyRunId,
    source: 'mapr_apply',
  };
}
