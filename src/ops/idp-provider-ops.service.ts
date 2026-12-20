import { Injectable } from '@nestjs/common';
import { AuthUser } from '../common/auth';
import { forbidden, badRequest, unavailable } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import {
  assertGovernedLifecycleTransition,
  IdpLifecycleTransitionError,
  parseLifecycleState,
  type IdpProviderLifecycleState,
  type ProviderLifecycleRecord,
} from './idp-provider-lifecycle';
import {
  hasIdentityProviderPermission,
  IDENTITY_PROVIDER_PERMISSIONS,
  type IdentityProviderPermission,
} from './idp-provider-permissions';
import {
  buildIdpProviderOpsHub,
  identityProviderMutationDenial,
  identityProviderOpsDenial,
  permissionForLifecycleTarget,
} from './idp-provider-ops';
import { buildMultiProviderConfigSummary, CAPABILITY_HIGHLIGHTS } from './idp-provider-contract';
import { applyPassportLifecycleTransition } from './idp-provider-lifecycle-bridge';
import { lifecycleFromPassportConfigs } from './idp-provider-lifecycle-projection';
import {
  PassportIdpControlPlaneClient,
  PassportIdpControlPlaneError,
} from './passport-idp-control-plane.client';

@Injectable()
export class IdpProviderOpsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passportIdp: PassportIdpControlPlaneClient,
  ) {}

  /** Test helper: forget Passport lifecycle cache. */
  static resetProjectionForTests(client?: PassportIdpControlPlaneClient): void {
    client?.invalidateLifecycleCache();
  }

  private assertEnabled(): void {
    const d = identityProviderOpsDenial();
    if (d) throw forbidden(d.code, d.message, { key: d.key, scope: d.scope });
  }

  private assertPerm(u: AuthUser, permission: IdentityProviderPermission): void {
    if (!hasIdentityProviderPermission({ roles: u.roles ?? [] }, permission)) {
      throw forbidden('FORBIDDEN_IDP_PERMISSION', `Missing ${permission}`, {
        permission,
        hint: 'Marketplace/Business super admins do not auto-receive identity.provider.*',
      });
    }
  }

  private requireBearer(operatorBearer: string | undefined): string {
    const t = String(operatorBearer ?? '').trim();
    if (!t) throw forbidden('OPERATOR_BEARER_REQUIRED', 'Operator Passport bearer token is required for IdP control-plane calls');
    return t;
  }

  private async audit(u: AuthUser, action: string, resourceId: string | null, metadata: Record<string, unknown>) {
    try {
      await this.prisma.auditLog.create({
        data: {
          actor: u.sub,
          action,
          resource: 'identity-providers',
          resourceId: resourceId ?? undefined,
          metadata: metadata as object,
        },
      });
    } catch {
      // Best-effort marketplace audit; Passport remains authoritative.
    }
  }

  private async fetchLifecycle(bearer: string): Promise<ProviderLifecycleRecord[]> {
    try {
      const configs = await this.passportIdp.listConfigs(bearer);
      return lifecycleFromPassportConfigs(configs);
    } catch (e) {
      if (e instanceof PassportIdpControlPlaneError && e.status >= 500) {
        throw unavailable('PASSPORT_IDP_UNAVAILABLE', e.message, { code: e.code });
      }
      throw e;
    }
  }

  private async passportSummary(bearer: string) {
    try {
      const [summary, modes] = await Promise.all([
        this.passportIdp.summary(bearer),
        this.passportIdp.modes(bearer),
      ]);
      const local = buildMultiProviderConfigSummary();
      const operatingMode = String(modes.mode ?? summary.operatingMode ?? local.operatingMode);
      return {
        ...local,
        operatingMode: operatingMode as typeof local.operatingMode,
        notes: [
          ...local.notes,
          'Operating mode and lifecycle rows are authoritative from Passport /api/v1/idp (CLOSE-009).',
        ],
        contractSeam: {
          ...local.contractSeam,
          accountRef: 'mshall/kiorly-account#72',
          accountSha: '23aad33',
        },
      };
    } catch (e) {
      if (e instanceof PassportIdpControlPlaneError) {
        throw unavailable('PASSPORT_IDP_UNAVAILABLE', e.message, { code: e.code, status: e.status });
      }
      throw e;
    }
  }

  async hub(u: AuthUser, operatorBearer?: string) {
    this.assertEnabled();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.READ);
    const bearer = this.requireBearer(operatorBearer);
    const lifecycle = await this.fetchLifecycle(bearer);
    const summary = await this.passportSummary(bearer);
    const hub = buildIdpProviderOpsHub({ roles: u.roles ?? [] }, lifecycle);
    return { ...hub, summary, stubs: this.wiredStubs(hub.stubs) };
  }

  private wiredStubs<T extends { configuration: { status: string }; migrationCenter: { status: string }; securityHealth: { status: string; oidcProbe: string } }>(
    stubs: T,
  ): T {
    return {
      ...stubs,
      configuration: { ...stubs.configuration, status: 'WIRED' },
      migrationCenter: { ...stubs.migrationCenter, status: 'WIRED' },
      securityHealth: { ...stubs.securityHealth, status: 'WIRED', oidcProbe: 'PASSPORT_CP' },
    };
  }

  private async passportCall<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof PassportIdpControlPlaneError) {
        if (e.status >= 500) throw unavailable('PASSPORT_IDP_UNAVAILABLE', e.message, { code: e.code });
        if (e.status === 403) throw forbidden(e.code, e.message, e.detail ?? {});
        if (e.status === 404) throw badRequest(e.code, e.message, e.detail ?? {});
        if (e.status === 409) throw badRequest(e.code, e.message, e.detail ?? {});
        throw badRequest(e.code, e.message, e.detail ?? {});
      }
      throw e;
    }
  }

  private assertWrites(): void {
    const writeDeny = identityProviderMutationDenial();
    if (writeDeny) {
      throw forbidden(writeDeny.code, writeDeny.message, {
        key: writeDeny.key,
        scope: writeDeny.scope,
        capability: writeDeny.capability,
      });
    }
  }

  summary(u: AuthUser, operatorBearer?: string) {
    this.assertEnabled();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.READ);
    return this.passportSummary(this.requireBearer(operatorBearer));
  }

  async capabilities(u: AuthUser, operatorBearer?: string) {
    this.assertEnabled();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.READ);
    try {
      const cp = await this.passportIdp.capabilities(this.requireBearer(operatorBearer));
      return { highlights: CAPABILITY_HIGHLIGHTS, passport: cp };
    } catch {
      return { highlights: CAPABILITY_HIGHLIGHTS, passport: null };
    }
  }

  lifecycle(u: AuthUser, operatorBearer?: string) {
    this.assertEnabled();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.READ);
    return this.fetchLifecycle(this.requireBearer(operatorBearer));
  }

  async auditLog(u: AuthUser, operatorBearer?: string) {
    this.assertEnabled();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.AUDIT_READ);
    try {
      return await this.passportIdp.auditRecent(this.requireBearer(operatorBearer));
    } catch (e) {
      if (e instanceof PassportIdpControlPlaneError) {
        throw unavailable('PASSPORT_IDP_UNAVAILABLE', e.message, { code: e.code });
      }
      throw e;
    }
  }

  async configs(u: AuthUser, operatorBearer?: string) {
    this.assertEnabled();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.READ);
    const configs = await this.passportIdp.listConfigs(this.requireBearer(operatorBearer));
    return { configs };
  }

  async health(u: AuthUser, operatorBearer?: string) {
    this.assertEnabled();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.READ);
    return this.passportIdp.health(this.requireBearer(operatorBearer));
  }

  /** FINAL-GAP-07 / IDP-10 / IDP-L: Passport recovery config (no secrets). */
  async recovery(u: AuthUser, operatorBearer?: string) {
    this.assertEnabled();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.RECOVERY);
    try {
      return await this.passportIdp.recoveryConfig(this.requireBearer(operatorBearer));
    } catch (e) {
      if (e instanceof PassportIdpControlPlaneError) {
        throw unavailable('PASSPORT_IDP_UNAVAILABLE', e.message, { code: e.code, status: e.status });
      }
      throw e;
    }
  }

  async modes(u: AuthUser, operatorBearer?: string) {
    this.assertEnabled();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.READ);
    return this.passportIdp.modes(this.requireBearer(operatorBearer));
  }

  async approvals(u: AuthUser, operatorBearer?: string) {
    this.assertEnabled();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.READ);
    return this.passportIdp.listApprovals(this.requireBearer(operatorBearer));
  }

  /**
   * Propose / apply a governed lifecycle transition via Passport control plane.
   * Requires fresh MFA step-up on the route; mutations honour admin-writes kill switch.
   */
  async transition(
    u: AuthUser,
    operatorBearer: string | undefined,
    body: { id?: string; to?: string; note?: string; approvalId?: string },
  ): Promise<ProviderLifecycleRecord> {
    this.assertEnabled();
    const writeDeny = identityProviderMutationDenial();
    if (writeDeny) {
      throw forbidden(writeDeny.code, writeDeny.message, {
        key: writeDeny.key,
        scope: writeDeny.scope,
        capability: writeDeny.capability,
      });
    }

    const bearer = this.requireBearer(operatorBearer);
    const id = String(body.id ?? '').trim();
    if (!id) throw badRequest('IDP_LIFECYCLE_ID_REQUIRED', 'id is required');
    let to: IdpProviderLifecycleState;
    try {
      to = parseLifecycleState(String(body.to ?? ''));
    } catch {
      throw badRequest('IDP_LIFECYCLE_STATE_INVALID', 'to must be a known lifecycle state');
    }

    const rows = await this.fetchLifecycle(bearer);
    const row = rows.find((r) => r.id === id);
    if (!row) throw badRequest('IDP_LIFECYCLE_NOT_FOUND', `Unknown lifecycle id ${id}`);

    this.assertPerm(u, permissionForLifecycleTarget(to));

    try {
      assertGovernedLifecycleTransition({
        from: row.state,
        to,
        actorSub: u.sub,
        makerSub: row.makerSub,
        checkerSub: row.checkerSub,
      });
    } catch (e) {
      if (e instanceof IdpLifecycleTransitionError) {
        throw forbidden(e.code, e.message, { from: e.from, to: e.to });
      }
      throw e;
    }

    await applyPassportLifecycleTransition(this.passportIdp, bearer, row.state, to, body);
    this.passportIdp.invalidateLifecycleCache();
    const nextRows = await this.fetchLifecycle(bearer);
    const next = nextRows.find((r) => r.id === id) ?? nextRows.find((r) => r.provider === row.provider && r.revision === row.revision);
    if (!next) throw unavailable('PASSPORT_IDP_STALE', 'Passport updated but lifecycle row not found after transition');

    await this.audit(u, 'identity_providers.lifecycle.transition', id, {
      from: row.state,
      to,
      provider: row.provider,
      revision: row.revision,
      approvalId: body.approvalId ?? undefined,
    });
    return { ...next, note: body.note != null ? String(body.note).slice(0, 500) : next.note };
  }

  /** FINAL-GAP-09: Passport-authoritative provider management aggregate (no process-local Maps). */
  async providerManagement(u: AuthUser, operatorBearer?: string) {
    this.assertEnabled();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.READ);
    return this.passportCall(() => this.passportIdp.providerManagement(this.requireBearer(operatorBearer)));
  }

  async migrationReadiness(u: AuthUser, operatorBearer?: string) {
    this.assertEnabled();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.READ);
    return this.passportCall(() => this.passportIdp.migrationReadiness(this.requireBearer(operatorBearer)));
  }

  async listMigrationJobs(u: AuthUser, operatorBearer?: string) {
    this.assertEnabled();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.READ);
    return this.passportCall(() => this.passportIdp.listMigrationJobs(this.requireBearer(operatorBearer)));
  }

  async getMigrationJob(u: AuthUser, operatorBearer: string | undefined, jobId: string) {
    this.assertEnabled();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.READ);
    return this.passportCall(() => this.passportIdp.getMigrationJob(this.requireBearer(operatorBearer), jobId));
  }

  async createSyntheticCohort(u: AuthUser, operatorBearer: string | undefined, body: Record<string, unknown>) {
    this.assertEnabled();
    this.assertWrites();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.MIGRATION_PLAN);
    const result = await this.passportCall(() =>
      this.passportIdp.createSyntheticCohort(this.requireBearer(operatorBearer), body),
    );
    await this.audit(u, 'identity_providers.migration.cohort_created', String((result as { id?: string }).id ?? ''), {
      sourceProvider: body.sourceProvider,
      count: body.count,
    });
    return result;
  }

  async createMigrationJob(u: AuthUser, operatorBearer: string | undefined, body: Record<string, unknown>) {
    this.assertEnabled();
    this.assertWrites();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.MIGRATION_PLAN);
    const result = await this.passportCall(() =>
      this.passportIdp.createMigrationJob(this.requireBearer(operatorBearer), body),
    );
    await this.audit(u, 'identity_providers.migration.job_created', String((result as { jobId?: string }).jobId ?? ''), {
      direction: body.direction,
      cohortId: body.cohortId,
    });
    return result;
  }

  async migrationPreview(u: AuthUser, operatorBearer: string | undefined, jobId: string) {
    this.assertEnabled();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.MIGRATION_PLAN);
    return this.passportCall(() => this.passportIdp.migrationPreview(this.requireBearer(operatorBearer), jobId));
  }

  async migrationExecute(u: AuthUser, operatorBearer: string | undefined, jobId: string, body: Record<string, unknown>) {
    this.assertEnabled();
    this.assertWrites();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.MIGRATION_APPLY);
    const result = await this.passportCall(() =>
      this.passportIdp.migrationExecute(this.requireBearer(operatorBearer), jobId, body),
    );
    await this.audit(u, 'identity_providers.migration.execute', jobId, { approvalId: body.approvalId });
    return result;
  }

  async migrationResume(u: AuthUser, operatorBearer: string | undefined, jobId: string, body: Record<string, unknown>) {
    this.assertEnabled();
    this.assertWrites();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.MIGRATION_APPLY);
    const result = await this.passportCall(() =>
      this.passportIdp.migrationResume(this.requireBearer(operatorBearer), jobId, body),
    );
    await this.audit(u, 'identity_providers.migration.resume', jobId, { approvalId: body.approvalId });
    return result;
  }

  async migrationRetry(u: AuthUser, operatorBearer: string | undefined, jobId: string, body: Record<string, unknown>) {
    this.assertEnabled();
    this.assertWrites();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.MIGRATION_APPLY);
    const result = await this.passportCall(() =>
      this.passportIdp.migrationRetry(this.requireBearer(operatorBearer), jobId, body),
    );
    await this.audit(u, 'identity_providers.migration.retry', jobId, { approvalId: body.approvalId });
    return result;
  }

  async migrationReconcile(u: AuthUser, operatorBearer: string | undefined, jobId: string, body: Record<string, unknown>) {
    this.assertEnabled();
    this.assertWrites();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.MIGRATION_APPLY);
    const result = await this.passportCall(() =>
      this.passportIdp.migrationReconcile(this.requireBearer(operatorBearer), jobId, body),
    );
    await this.audit(u, 'identity_providers.migration.reconcile', jobId, { canonicalSub: body.canonicalSub });
    return result;
  }

  async migrationRollback(u: AuthUser, operatorBearer: string | undefined, jobId: string, body: Record<string, unknown>) {
    this.assertEnabled();
    this.assertWrites();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.ROLLBACK_EXECUTE);
    const result = await this.passportCall(() =>
      this.passportIdp.migrationRollback(this.requireBearer(operatorBearer), jobId, body),
    );
    await this.audit(u, 'identity_providers.migration.rollback', jobId, { approvalId: body.approvalId });
    return result;
  }

  async migrationHistory(u: AuthUser, operatorBearer: string | undefined, jobId: string) {
    this.assertEnabled();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.AUDIT_READ);
    return this.passportCall(() => this.passportIdp.migrationHistory(this.requireBearer(operatorBearer), jobId));
  }

  async migrationEvidence(u: AuthUser, operatorBearer: string | undefined, jobId: string) {
    this.assertEnabled();
    this.assertPerm(u, IDENTITY_PROVIDER_PERMISSIONS.AUDIT_READ);
    const result = await this.passportCall(() =>
      this.passportIdp.migrationEvidence(this.requireBearer(operatorBearer), jobId),
    );
    await this.audit(u, 'identity_providers.migration.evidence_export', jobId, { secretsIncluded: false });
    return result;
  }
}