/**
 * P12-30-B: narrow public façade of the ops surface the owner-only audit-chain admin slice needs.
 *
 * Kept SEPARATE from `ops-public.ts`: that façade is what the provider service imports and `ops-growth-public.unit.spec.ts` (W433) pins that it does NOT carry
 * `OpsModule` (nor its controllers/providers). `AuditChainAdminModule` (module `audit-outbox`) imports `OpsModule`, `AuditIntegrityController` and
 * `InternalDashboardsService` from here, so every cross-module import still goes through a `*-public.ts` façade (module-boundaries rule).
 */
export { OpsModule } from './ops.module';
export { AuditIntegrityController } from './audit-integrity.controller';
export { InternalDashboardsService } from './internal-dashboards.service';
