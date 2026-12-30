import { Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { ApiError } from '../common/errors';
import { growthKey } from '../common/privacy-hash';
import { PrismaService } from '../prisma/prisma.service';
import {
  PatientService, runOwnerBookingIdentity, requestOwnerDsarExport, statusOwnerDsarExport, type OwnerDsarDeps,
} from '../patient/patient-public';
import {
  PassportPartnerAuthService, PassportRedeemService, runOwnerPassportRedeem,
  type PassportPartnerAuth, type PassportPartnerReq, type CleanRedeemInput, type RedeemInput,
} from '../passport/passport-public';
import { FlagsService } from '../control-plane/control-plane-public';
import { PortRegistry } from './port-registry';

/**
 * Q-716 owner privacy port registration on `patient-identity`: F1 `passportRedeemComplete`, F2 `bookingIdentityOwner`, F3 `dsarExportGenerateOwner`
 * and `dsarExportStatusOwner`. Additive self-contained provider so no sibling handler or `PatientService` file is edited. Full DSAR export payload is
 * NEVER registered as a port op (`deliverOwnerDsarExport` stays an owner-internal rights-workflow helper). Optional dependencies fail closed 503 with a
 * fixed code rather than throwing raw TypeError or falling back to an in-process shortcut when a port dependency is absent.
 */
@Injectable()
export class OwnerPrivacyPortWiring implements OnModuleInit {
  constructor(
    private readonly registry: PortRegistry,
    @Optional() private readonly patients?: PatientService,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly partnerAuth?: PassportPartnerAuthService,
    @Optional() private readonly passportRedeem?: PassportRedeemService,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  private unavailable(): never {
    throw new ApiError(503, 'OWNER_PRIVACY_PORT_UNAVAILABLE', 'Owner privacy port dependency is unavailable');
  }

  private dsarDeps(): OwnerDsarDeps {
    const prisma = this.prisma; const patients = this.patients;
    if (!prisma || !patients) this.unavailable();
    const p = prisma!;
    return {
      findSession: (sid) => p.authSession.findUnique({ where: { sid }, select: { sub: true, revokedAt: true } }),
      upsertExport: async ({ id, sub, result, now }) => {
        const row = await p.dataRequest.upsert({
          where: { id },
          update: {},
          create: { id, sub, kind: 'EXPORT', status: 'COMPLETED', result: result as never, requestedAt: now, completedAt: now },
        });
        return { id: row.id, requestedAt: row.requestedAt, result: row.result };
      },
      findExport: async (id) => p.dataRequest.findUnique({ where: { id }, select: { id: true, sub: true, kind: true, status: true, result: true, requestedAt: true, completedAt: true } }) as never,
      audit: async (ev) => {
        await p.auditLog.create({ data: { actor: ev.actorSub, action: ev.action, resource: 'DataRequest', resourceId: ev.resourceId ?? null, metadata: { code: ev.code } } });
      },
      buildExport: (sub) => patients!.buildExport(sub),
    };
  }

  onModuleInit(): void {
    this.registry.register('patient-identity', 'passportRedeemComplete', async (input: unknown) => {
      if (!this.partnerAuth || !this.passportRedeem) this.unavailable();
      const pa = this.partnerAuth!; const pr = this.passportRedeem!;
      return runOwnerPassportRedeem<PassportPartnerAuth>(
        {
          authenticate: (req) => pa.authenticate(req as PassportPartnerReq),
          executeRedeem: (a, clean: CleanRedeemInput) => pr.redeem(a, clean as RedeemInput),
          assertFlagEnabled: async (key: string, fctx?: { market?: string }) => {
            if (!this.moduleRef) throw new ApiError(403, 'FEATURE_DISABLED', 'This capability is temporarily unavailable.');
            let f: FlagsService | undefined;
            try { f = this.moduleRef.get<FlagsService>(FlagsService, { strict: false }); } catch { f = undefined; }
            if (!f || typeof f.assertEnabled !== 'function') throw new ApiError(403, 'FEATURE_DISABLED', 'This capability is temporarily unavailable.');
            await f.assertEnabled(key, fctx ?? {});
          },
        },
        input,
      );
    });
    this.registry.register('patient-identity', 'bookingIdentityOwner', async (input: unknown) => {
      if (!this.prisma) this.unavailable();
      const p = this.prisma!;
      return runOwnerBookingIdentity({ profile: p.patientProfile as never, dependant: p.dependant as never }, input, { nowMs: Date.now() });
    });
    this.registry.register('patient-identity', 'dsarExportGenerateOwner', async (input: unknown) =>
      requestOwnerDsarExport(this.dsarDeps(), input, { nowMs: Date.now(), ticketKey: growthKey('dsar-delivery') }));
    this.registry.register('patient-identity', 'dsarExportStatusOwner', async (input: unknown) =>
      statusOwnerDsarExport(this.dsarDeps(), input, { nowMs: Date.now(), ticketKey: growthKey('dsar-delivery') }));
  }
}
