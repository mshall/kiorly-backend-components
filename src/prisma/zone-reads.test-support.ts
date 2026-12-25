import { ZoneReads, type ZoneReadModel } from './zone-reads';

/** Unit-test seam: a ZoneReads whose readers are the delegates of a fake or real Prisma-shaped object (the in-process adapters do exactly this with the owner's delegate). */
export function zoneReadsOver(prisma: object, models: readonly ZoneReadModel[] = ALL_MODELS): ZoneReads {
  const reads = new ZoneReads();
  const db = prisma as Record<string, unknown>;
  for (const m of models) {
    const d = db[m[0].toLowerCase() + m.slice(1)];
    if (d) reads.provide(m, d as never);
  }
  return reads;
}

const ALL_MODELS: readonly ZoneReadModel[] = [
  'BookingIntent', 'ReconciliationRun', 'PharmacyOrder', 'Provider', 'MasterOrganization', 'RegistryFacility', 'RegistryBranch', 'RegistryPractitioner', 'RegistryAffiliation', 'IdentityRegistration', 'PartnerConnection', 'ProviderApplication', 'ProviderOpsCase', 'ProviderSuccessSignal', 'KiorlyPlanPriceProposal', 'ImagingFacilityRecord', 'LabFacilityRecord', 'LabBooking', 'GrowthCampaign', 'GrowthCampaignApproval', 'GrowthProviderProspect', 'GrowthRevenueFact', 'GrowthVisitorConsent', 'CorporateLead', 'SponsoredPromotionProjection', 'SeoQualityReport', 'GrowthConfigVersion', 'GrowthActivityPolicyVersion', 'MarketOnboardingPlan', 'CustomerSuccessAccount', 'RewardLedgerEntry', 'SeoSettingVersion', 'RaAgreement', 'TravelSupplierContract', 'TravelAgency', 'TravelAgencyMember', 'VerticalBooking', 'Lead', 'OpsStaffContact', 'PartnerLead', 'PartnerFunnelMark', 'SurgicalCase', 'SurgicalActorScope', 'FollowUpReminder', 'SharedRecord', 'PatientInsuranceMembership', 'PartnerRegistration',
];
