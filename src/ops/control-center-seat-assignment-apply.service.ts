import { Inject, Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { AuthUser } from '../common/auth';
import { cfg } from '../common/config';
import { ApiError, badRequest, conflict, forbidden, unavailable } from '../common/errors';
import { newId } from '../common/ids';
import { PrismaService } from '../prisma/prisma.service';
import { AuthSessionService } from '../auth/auth-public';
import { OutboxService } from '../outbox/outbox-public';
import { ControlCenterJitService } from './control-center-jit.service';
import { invokeMigrationSessionRevocation, validateMigrationApplyRequest } from './control-center-migration';
import {
  planSeatAssignmentApply,
  rejectClientAuthorityFields,
  seatApplyRequestKey,
  seatAssignmentRowFromPlan,
  seatProjectionLastOwnerGate,
  serverDeploymentBinding,
  type PassportMaprRecord,
  type SeatAssignmentApplyPlan,
} from './control-center-seat-assignment-apply';
import { PASSPORT_MAPR_READER, PassportMaprFetchError, type PassportMaprReader } from './control-center-seat-assignment-passport';

/** Outbox event: post-commit session + JIT revocation for subjects whose projected seats changed (retried until DONE). */
export const SEAT_PROJECTION_REVOCATION_EVENT = 'ControlCenterSeatProjectionRevocation' as const;

const OWNER_ROLES = ['platform_owner', 'super_admin'];
/** Refusal codes that describe Passport record state (409) or deployment binding (403); the rest are request shape (400). */
const STATE_CODES = new Set(['APPROVAL_REVOKED', 'APPROVAL_NOT_APPROVED', 'APPROVAL_NOT_EXECUTED', 'APPROVAL_POLICY_STALE', 'LAST_PLATFORM_OWNER']);
const BINDING_CODES = new Set(['APPROVAL_ENV_MISMATCH', 'APPROVAL_REALM_MISMATCH', 'SELF_APPROVAL_FORBIDDEN', 'APPROVER_UNAUTHORIZED', 'FEATURE_DISABLED', 'PLATFORM_OWNER_REQUIRED']);
const UNAVAILABLE_CODES = new Set(['PASSPORT_UNAVAILABLE', 'DEPLOYMENT_ENV_UNCONFIGURED', 'IDENTITY_REALM_UNCONFIGURED']);

type Refusal = { code: string; message: string; details?: Record<string, unknown> };
const refusalError = (r: Refusal): ApiError =>
  STATE_CODES.has(r.code) ? conflict(r.code, r.message, r.details)
    : BINDING_CODES.has(r.code) ? forbidden(r.code, r.message, r.details)
      : UNAVAILABLE_CODES.has(r.code) ? unavailable(r.code, r.message, r.details)
        : badRequest(r.code, r.message, r.details);

class LastOwnerRefusal extends Error {
  constructor(readonly refusal: Refusal) { super(refusal.code); }
}

/**
 * FINAL-013 / CLOSE-001 / CLOSE-002: marketplace projection of structured CC seats under a Passport-executed MAPR.
 * The approval is fetched from Passport server-to-server; deployment env comes from server config; single consumption per
 * approvalId with idempotent retries; session/JIT revocation is durable through the outbox. Never writes Passport roles,
 * never touches IdP tables, never flips LEGACY_BROAD.
 */
@Injectable()
export class ControlCenterSeatAssignmentApplyService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly sessions?: AuthSessionService,
    @Optional() private readonly jit?: ControlCenterJitService,
    @Optional() private readonly outbox?: OutboxService,
    @Optional() @Inject(PASSPORT_MAPR_READER) private readonly reader?: PassportMaprReader,
  ) {}

  onModuleInit() {
    this.outbox?.register(SEAT_PROJECTION_REVOCATION_EVENT, async (e) => {
      const applyRunId = String((e.payload as { applyRunId?: unknown })?.applyRunId ?? '');
      if (applyRunId) await this.completeRevocation(applyRunId, 'outbox');
    });
  }

  private audit(u: { sub: string; roles?: string[] }, action: string, resourceId: string | null, metadata: Record<string, unknown>) {
    return this.prisma.auditLog.create({
      data: {
        actor: u.sub,
        action,
        resource: 'InternalBackOffice',
        resourceId: resourceId || undefined,
        metadata: { roles: u.roles ?? [], ...metadata } as object,
      },
    });
  }

  private async deny(u: AuthUser, approvalId: string | null, r: Refusal): Promise<never> {
    await this.audit(u, 'internal.control_center_seat_assignment_apply_denied', approvalId, { code: r.code, details: r.details ?? null });
    throw refusalError(r);
  }

  private async fetchRecord(u: AuthUser, approvalId: string, authorization: string | null): Promise<PassportMaprRecord> {
    if (!this.reader) return this.deny(u, approvalId, { code: 'PASSPORT_UNAVAILABLE', message: 'Passport MAPR reader is not wired; refusing (fail closed)' });
    try {
      return await this.reader.fetchApproval(approvalId, { callerAuthorization: authorization });
    } catch (e) {
      const reason = e instanceof PassportMaprFetchError ? e.reason : 'UNREACHABLE';
      const status = e instanceof PassportMaprFetchError ? e.status ?? null : null;
      await this.audit(u, 'internal.control_center_seat_assignment_apply_denied', approvalId, { code: `PASSPORT_${reason}`, passportStatus: status });
      if (reason === 'NOT_FOUND') throw badRequest('APPROVAL_UNKNOWN', 'Passport has no MigrationApproval with this id');
      if (reason === 'REFUSED') throw forbidden('PASSPORT_APPROVAL_REFUSED', 'Passport refused the approval read (platform_owner + fresh step-up required in Passport)', { passportStatus: status });
      throw unavailable('PASSPORT_UNAVAILABLE', 'Passport approval could not be verified; refusing (fail closed)', { reason });
    }
  }

  async apply(u: AuthUser, body: Record<string, unknown>, ctx: { authorization?: string | null } = {}) {
    const input = body ?? {};
    const claimedId = typeof input.approvalId === 'string' ? input.approvalId.slice(0, 64) : null;
    if (!u.roles.some((r) => OWNER_ROLES.includes(r))) {
      return this.deny(u, claimedId, { code: 'PLATFORM_OWNER_REQUIRED', message: 'Only a platform_owner may materialise Control Center seats (same actor gate as Passport apply)' });
    }
    const authority = rejectClientAuthorityFields(input);
    if (authority) return this.deny(u, claimedId, authority);
    const pre = validateMigrationApplyRequest(input);
    if (!pre.ok) return this.deny(u, pre.code === 'FEATURE_DISABLED' ? null : claimedId, pre);
    const binding = serverDeploymentBinding(process.env, cfg().oidcIssuer);
    if (!binding.ok) return this.deny(u, pre.approvalId, binding);

    const record = await this.fetchRecord(u, pre.approvalId, ctx.authorization ?? null);
    const dryRun = input.dryRun === true;
    const planned = planSeatAssignmentApply(input, { record, binding: binding.binding, requireStructuredDigest: !dryRun });
    if (!planned.ok) return this.deny(u, pre.approvalId, planned);
    const { plan } = planned;

    if (dryRun) {
      await this.audit(u, 'internal.control_center_seat_assignment_apply_dry_run', plan.approvalId, {
        mappingsDigest: plan.mappingsDigest, structuredAssignmentsDigest: plan.structuredAssignmentsDigest, seats: plan.assignments.length,
      });
      return {
        status: 'DRY_RUN' as const,
        approvalId: plan.approvalId,
        mappingsDigest: plan.mappingsDigest,
        structuredAssignmentsDigest: plan.structuredAssignmentsDigest,
        deployment: plan.deployment,
        provenance: plan.provenance,
        seats: plan.assignments.map((a) => ({ passportSub: a.passportSub, ...a.binding })),
        legacyBroadUnchanged: true,
      };
    }

    const requestKey = seatApplyRequestKey(plan);
    const existing = await this.prisma.controlCenterSeatAssignmentApplyRun.findUnique({ where: { approvalId: plan.approvalId } });
    if (existing) return this.replayOutcome(u, existing, plan, requestKey);

    const applyRunId = newId('kx_csar');
    const rows = plan.assignments.map((a) =>
      seatAssignmentRowFromPlan(a, { id: newId('kx_csa'), approvalId: plan.approvalId, mappingsDigest: plan.mappingsDigest, applyRunId }),
    );
    const subs = [...new Set(plan.mappings.map((m) => m.passportSub))].sort();
    const results = plan.mappings.map((m) => ({
      passportSub: m.passportSub,
      status: 'applied' as const,
      fromRoles: m.fromRoles,
      toRoles: m.toRoles,
      seatCount: plan.assignments.filter((a) => a.passportSub === m.passportSub).length,
    }));

    try {
      await this.prisma.$transaction(async (tx) => {
        // Serialise projections touching the same subject (two different approvals must not interleave supersede/create).
        for (const sub of subs) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`cc_seat_projection:${sub}`}))`;
        const activeOwnerSeats = await tx.controlCenterSeatAssignment.findMany({
          where: { status: 'ACTIVE', role: { in: OWNER_ROLES } },
          select: { passportSub: true, role: true },
        });
        const gate = seatProjectionLastOwnerGate({ activeOwnerSeats, mappings: plan.mappings });
        if (!gate.ok) throw new LastOwnerRefusal(gate);
        await tx.controlCenterSeatAssignment.updateMany({
          where: { passportSub: { in: subs }, status: 'ACTIVE' },
          data: { status: 'SUPERSEDED' },
        });
        await tx.controlCenterSeatAssignmentApplyRun.create({
          data: {
            id: applyRunId,
            approvalId: plan.approvalId,
            mappingsDigest: plan.mappingsDigest,
            policyVersion: plan.policyVersion,
            actorSub: u.sub,
            status: 'APPLIED',
            results: results as object,
            structuredDigest: plan.structuredAssignmentsDigest,
            requestKey,
            deploymentEnv: plan.deployment.environment,
            identityRealm: plan.deployment.identityRealm,
            provenance: plan.provenance as object,
            revocationStatus: 'PENDING',
          },
        });
        if (rows.length) await tx.controlCenterSeatAssignment.createMany({ data: rows });
        if (this.outbox) {
          await this.outbox.enqueue(tx as never, {
            type: SEAT_PROJECTION_REVOCATION_EVENT,
            aggregateType: 'ControlCenterSeatAssignmentApplyRun',
            aggregateId: applyRunId,
            payload: { applyRunId, approvalId: plan.approvalId, passportSubs: subs },
            dedupeKey: `cc-seat-revoke:${applyRunId}`,
          });
        }
      });
    } catch (e) {
      if (e instanceof LastOwnerRefusal) return this.deny(u, plan.approvalId, e.refusal);
      if ((e as { code?: string }).code === 'P2002') {
        const again = await this.prisma.controlCenterSeatAssignmentApplyRun.findUniqueOrThrow({ where: { approvalId: plan.approvalId } });
        return this.replayOutcome(u, again, plan, requestKey);
      }
      throw e;
    }

    let sessionRevocations: Awaited<ReturnType<ControlCenterSeatAssignmentApplyService['completeRevocation']>> = [];
    let revocationStatus: 'DONE' | 'PENDING' = 'DONE';
    try {
      sessionRevocations = await this.completeRevocation(applyRunId, 'inline');
    } catch {
      revocationStatus = 'PENDING'; // the outbox row retries until DONE
    }

    const saved = await this.prisma.controlCenterSeatAssignment.findMany({
      where: { applyRunId, status: 'ACTIVE' },
      orderBy: [{ passportSub: 'asc' }, { role: 'asc' }],
    });
    await this.audit(u, 'internal.control_center_seat_assignment_applied', plan.approvalId, {
      applyRunId,
      mappingsDigest: plan.mappingsDigest,
      structuredAssignmentsDigest: plan.structuredAssignmentsDigest,
      policyVersion: plan.policyVersion,
      deploymentEnv: plan.deployment.environment,
      passportApprovedBy: plan.provenance.approvedBy,
      passportRequestedBy: plan.provenance.requestedBy,
      assignmentCount: saved.length,
      passportSubs: subs,
      revocationStatus,
      legacyBroadUnchanged: true,
    });

    return {
      status: 'APPLIED' as const,
      approvalId: plan.approvalId,
      mappingsDigest: plan.mappingsDigest,
      structuredAssignmentsDigest: plan.structuredAssignmentsDigest,
      policyVersion: plan.policyVersion,
      deployment: plan.deployment,
      provenance: plan.provenance,
      applyRunId,
      assignments: saved,
      sessionRevocations,
      revocationStatus,
      legacyBroadUnchanged: true,
      evidence: 'BUILT / FIXTURE_TESTED (CLOSE-001): projection under a Passport-fetched, executed MAPR; server-derived env; single consumption; outbox revocation; Passport roles untouched; LEGACY_BROAD unchanged',
    };
  }

  /** Same approval + same payload ⇒ idempotent ALREADY_APPLIED; same approval + different payload ⇒ 409 replay refused. */
  private async replayOutcome(
    u: AuthUser,
    existing: { id: string; approvalId: string; mappingsDigest: string; requestKey: string | null; structuredDigest: string | null; revocationStatus: string | null },
    plan: SeatAssignmentApplyPlan,
    requestKey: string,
  ) {
    const same = existing.requestKey ? existing.requestKey === requestKey : existing.mappingsDigest === plan.mappingsDigest;
    if (!same) {
      await this.audit(u, 'internal.control_center_seat_assignment_apply_replay_refused', plan.approvalId, { applyRunId: existing.id });
      throw conflict('APPROVAL_CONSUMED', 'This MigrationApproval was already consumed by a different seat payload; file a new request in Passport');
    }
    const assignments = await this.prisma.controlCenterSeatAssignment.findMany({
      where: { applyRunId: existing.id, status: 'ACTIVE' },
      orderBy: [{ passportSub: 'asc' }, { role: 'asc' }],
    });
    await this.audit(u, 'internal.control_center_seat_assignment_apply_replay', plan.approvalId, { applyRunId: existing.id, assignments: assignments.length });
    return {
      status: 'ALREADY_APPLIED' as const,
      approvalId: plan.approvalId,
      mappingsDigest: plan.mappingsDigest,
      structuredAssignmentsDigest: existing.structuredDigest ?? plan.structuredAssignmentsDigest,
      policyVersion: plan.policyVersion,
      applyRunId: existing.id,
      assignments,
      sessionRevocations: [],
      revocationStatus: existing.revocationStatus ?? 'DONE',
      legacyBroadUnchanged: true,
    };
  }

  /** Idempotent post-commit revocation for one apply run (inline first, outbox retries). */
  async completeRevocation(applyRunId: string, via: 'inline' | 'outbox') {
    const run = await this.prisma.controlCenterSeatAssignmentApplyRun.findUnique({ where: { id: applyRunId } });
    if (!run || run.revocationStatus !== 'PENDING') return [];
    const subs = [...new Set(((run.results ?? []) as Array<{ passportSub?: string }>).map((r) => String(r?.passportSub ?? '')).filter(Boolean))];
    const revocations = await invokeMigrationSessionRevocation(subs, {
      revokeSessions: async (sub) => (this.sessions ? this.sessions.revokeAllForSub(sub) : { count: 0 }),
      revokeJit: async (sub) => {
        if (!this.jit) return { revoked: 0 };
        return { revoked: await this.jit.revokeAllForGrantee(run.actorSub, sub, `mapr seat projection ${run.approvalId}`) };
      },
    });
    const done = await this.prisma.controlCenterSeatAssignmentApplyRun.updateMany({
      where: { id: applyRunId, revocationStatus: 'PENDING' },
      data: { revocationStatus: 'DONE', revokedAt: new Date() },
    });
    if (done.count) {
      await this.audit({ sub: run.actorSub }, 'internal.control_center_seat_assignment_revoked', run.approvalId, { applyRunId, via, passportSubs: subs });
    }
    return revocations;
  }

  async listForSub(u: AuthUser, passportSub: string) {
    const sub = String(passportSub ?? '').trim();
    if (!sub) throw badRequest('PASSPORT_SUB_REQUIRED', 'passportSub is required');
    const rows = await this.prisma.controlCenterSeatAssignment.findMany({
      where: { passportSub: sub, status: 'ACTIVE' },
      orderBy: [{ role: 'asc' }, { createdAt: 'asc' }],
    });
    await this.audit(u, 'internal.control_center_seat_assignment_listed', sub, { count: rows.length });
    // FINAL-GAP-04: listing is projection inventory only — never treat as live authz authority.
    return {
      passportSub: sub,
      assignments: rows,
      authority: 'PASSPORT' as const,
      projection: true,
      authorizationAuthority: 'PASSPORT_JWT_CLAIMS' as const,
      note: 'Durable rows are a MAPR projection; security-sensitive authz uses Passport kx_role_assignments claims, not these rows',
    };
  }
}
