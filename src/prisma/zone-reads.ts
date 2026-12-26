import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { PrismaService } from './prisma.service';
import type { EntitySetScope } from '../common/ports/entity-set-scope';

/**
 * Boundary rule R4 (Docs/SERVICE_SEPARATION_DESIGN.md sections 5, 6 and 9): SHARED platform code must not touch a table owned by the MARKETPLACE or PROVIDER zone.
 * It reads through this read port instead. The owning zone registers a read-only view of its own table at start-up (`ZoneReads.provide`, from an adapter that
 * lives in the owner's module); shared code asks for it by model name (`ZoneReads.of`). Neither side imports the other: this file is the only shared surface.
 *  - Read operations only: writes stay with the owner (the type has no write methods).
 *  - In the monolith the reader IS the owner's Prisma delegate, so queries and results are identical to a direct call.
 *  - Stage 4 swaps a reader for a signed HTTP read of the owner service; callers do not change.
 *  - A reader that nobody registered (the owning zone is not part of this deployment) answers 503 instead of silently returning nothing, unless a remote resolver
 *    (stage 4: `useRemote`, installed only when the http transport is on) supplies a signed-HTTP reader of the owning service; a local reader always wins.
 */
type ReadOp = 'findMany' | 'findFirst' | 'findFirstOrThrow' | 'findUnique' | 'findUniqueOrThrow' | 'count' | 'aggregate' | 'groupBy';
type Delegates = { [K in keyof PrismaService as PrismaService[K] extends { findMany: unknown } ? K : never]: PrismaService[K] };
export type ZoneReader<D extends keyof Delegates> = Pick<Delegates[D], Extract<keyof Delegates[D], ReadOp>>;
/** Scoped findMany view (AH-C2 P12-13b): the optional scope is checked by the owner policy, never passed to Prisma as a filter. */
type RelFindMany = PrismaService['identityRelationship']['findMany'];
/** The 14 policy columns (`PLATFORM_ZONE_READ_POLICY.IdentityRelationship.selectFields`): the owner never returns `reason`, `market`, `version` or other unlisted columns, so the type must not promise them. */
type ScopedRelRow = Pick<Awaited<ReturnType<RelFindMany>>[number], 'id' | 'type' | 'sourceKind' | 'sourceId' | 'targetKind' | 'targetId' | 'branchId' | 'allBranches' | 'permissions' | 'restrictions' | 'status' | 'validFrom' | 'validTo' | 'evidenceRef'>;
export interface ScopedZoneReader { findMany: (args?: Parameters<RelFindMany>[0], scope?: EntitySetScope) => Promise<ScopedRelRow[]>; }

/** Model name -> read-only view. Add a model here only together with an adapter in its owner's module. */
export interface ZoneReadCatalogue {
  BookingIntent: ZoneReader<'bookingIntent'>;
  ReconciliationRun: ZoneReader<'reconciliationRun'>;
  PharmacyOrder: ZoneReader<'pharmacyOrder'>;
  Provider: ZoneReader<'provider'>;
  MasterOrganization: ZoneReader<'masterOrganization'>;
  RegistryFacility: ZoneReader<'registryFacility'>;
  RegistryBranch: ZoneReader<'registryBranch'>;
  RegistryPractitioner: ZoneReader<'registryPractitioner'>;
  RegistryAffiliation: ZoneReader<'registryAffiliation'>;
  IdentityRegistration: ZoneReader<'identityRegistration'>;
  PartnerConnection: ZoneReader<'partnerConnection'>;
  ProviderApplication: ZoneReader<'providerApplication'>;
  ProviderOpsCase: ZoneReader<'providerOpsCase'>;
  ProviderSuccessSignal: ZoneReader<'providerSuccessSignal'>;
  KiorlyPlanPriceProposal: ZoneReader<'kiorlyPlanPriceProposal'>;
  ImagingFacilityRecord: ZoneReader<'imagingFacilityRecord'>;
  LabFacilityRecord: ZoneReader<'labFacilityRecord'>;
  LabBooking: ZoneReader<'labBooking'>;
  GrowthCampaign: ZoneReader<'growthCampaign'>;
  GrowthCampaignApproval: ZoneReader<'growthCampaignApproval'>;
  GrowthProviderProspect: ZoneReader<'growthProviderProspect'>;
  GrowthRevenueFact: ZoneReader<'growthRevenueFact'>;
  GrowthVisitorConsent: ZoneReader<'growthVisitorConsent'>;
  CorporateLead: ZoneReader<'corporateLead'>;
  SponsoredPromotionProjection: ZoneReader<'sponsoredPromotionProjection'>;
  SeoQualityReport: ZoneReader<'seoQualityReport'>;
  GrowthConfigVersion: ZoneReader<'growthConfigVersion'>;
  GrowthActivityPolicyVersion: ZoneReader<'growthActivityPolicyVersion'>;
  MarketOnboardingPlan: ZoneReader<'marketOnboardingPlan'>;
  CustomerSuccessAccount: ZoneReader<'customerSuccessAccount'>;
  RewardLedgerEntry: ZoneReader<'rewardLedgerEntry'>;
  RefundDestinationChoice: ZoneReader<'refundDestinationChoice'>;
  SeoSettingVersion: ZoneReader<'seoSettingVersion'>;
  RaAgreement: ZoneReader<'raAgreement'>;
  TravelSupplierContract: ZoneReader<'travelSupplierContract'>;
  TravelAgency: ZoneReader<'travelAgency'>;
  TravelAgencyMember: ZoneReader<'travelAgencyMember'>;
  VerticalBooking: ZoneReader<'verticalBooking'>;
  Lead: ZoneReader<'lead'>;
  OpsStaffContact: ZoneReader<'opsStaffContact'>;
  PartnerLead: ZoneReader<'partnerLead'>;
  PartnerFunnelMark: ZoneReader<'partnerFunnelMark'>;
  SurgicalCase: ZoneReader<'surgicalCase'>;
  SurgicalActorScope: ZoneReader<'surgicalActorScope'>;
  FollowUpReminder: ZoneReader<'followUpReminder'>;
  SharedRecord: ZoneReader<'sharedRecord'>;
  PatientInsuranceMembership: ZoneReader<'patientInsuranceMembership'>;
  PartnerRegistration: ZoneReader<'partnerRegistration'>;
  PatientProfile: ZoneReader<'patientProfile'>; // AH-C2 P12-09: owned by the PLATFORM zone; a remote reader is allow-listed per operation (owner-port-catalogue)
  IdentityRelationship: ScopedZoneReader; // AH-C2 P12-13b: scoped findMany only (14-column policy, ENTITY_SET scope)
}
export type ZoneReadModel = keyof ZoneReadCatalogue;

@Injectable()
export class ZoneReads {
  private readonly readers = new Map<string, unknown>();
  private remote?: (model: ZoneReadModel) => unknown;

  /** Stage 4: where the owning zone is another service, a resolver answers with its signed-HTTP reader (undefined = no remote for this model, so the 503 stays). */
  useRemote(resolver: ((model: ZoneReadModel) => unknown) | undefined): void { this.remote = resolver; }

  /** The in-process reader only (what a SERVED read endpoint must use: it never answers from another remote). */
  local<K extends ZoneReadModel>(model: K): ZoneReadCatalogue[K] | undefined { return this.readers.get(model) as ZoneReadCatalogue[K] | undefined; }

  /** Called by the owning zone's adapter (OnModuleInit). The last registration wins, so a test or a remote adapter can replace the in-process reader. */
  provide<K extends ZoneReadModel>(model: K, reader: ZoneReadCatalogue[K]): void {
    this.readers.set(model, reader);
  }

  has(model: ZoneReadModel): boolean { return this.readers.has(model); }

  /** Read-only view of a zone-owned table. 503 when the owning zone is not loaded in this deployment. */
  of<K extends ZoneReadModel>(model: K): ZoneReadCatalogue[K] {
    const r = this.readers.get(model) ?? this.remote?.(model);
    if (!r) throw new ServiceUnavailableException({ code: 'ZONE_READ_UNAVAILABLE', message: `no read port is registered for ${model}: the zone that owns it is not part of this deployment` });
    return r as ZoneReadCatalogue[K];
  }
}
