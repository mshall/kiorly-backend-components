export { CommissionsModule } from './commissions.module';
export { commissionCoreProviders } from './commissions-core.module';
export { CommissionPolicyGovernanceModule } from './commission-policy-governance.module';
export { CommissionsOwnerRuntimeModule } from './commissions-owner-runtime.module';
export {
  CommissionsOwnerHostModule,
  CommissionsOwnerCounselSourceModule,
  COUNSEL_SOURCE_FLAG,
  isCounselSourceFlagOn,
  replicaSnapshotReader,
  buildReplicaCounselSource,
  type CommissionsOwnerHostOptions,
  type CommissionsOwnerCounselSourceOptions,
  type ReplicaRecordDelegate,
} from './commissions-owner-host.module';
export { OwnerCounselGateService } from './owner-counsel-gate.service';
export { COLLECTION_GATE_PORT, COLLECTION_GATE_UNBOUND, collectionGateRefusal, type CollectionGatePort } from './collection-gate-port';
export { CommissionClaimsService, isCommissionClaimEvent } from './commission-claims.service';
export { CommissionCollectionService } from './commission-collection.service';
export { CommissionQueryService } from './commission-query.service';
export { canCommission, commissionCapabilitiesOf, commissionRolesFor, COMMISSION_ACCESS } from './commission-access';
// G22 finance documents: the partner invoice route reuses the partner statement's request signature check.
export { CommissionPartnerStatementService, type PartnerStatementReq, type PartnerStatementAuth } from './commission-partner-statement.service';

export { CommissionRateService } from './commission-rate.service';
export * from './commission-rate';
export { CommissionPolicyService } from './commission-policy.service';
export * from './commission-policy';
// D-62: configurable payment-processing fees, commission rules and tax configuration (configuration only; never collects).
export * from './acquisition-fee-config';
export { installCommissionDefaults, SEEDED_DEFAULT, RECOMMENDED_RATES, RECOMMENDED_MARKET_SETTINGS, RECOMMENDED_DISCLOSURE, DEFAULTS_VERSION, defaultsSeedEnabled } from './commission-defaults';
export { buildBilingualPdf, type PdfSection, type PdfRow } from './bilingual-pdf';
export { labSettlementLines, type LabSettlementLine } from './lab-settlement-lines';
// Partner credential scheme shared with the Health Passport partner route (one set of per-organisation Clinic secrets, one mode switch).
export { clinicAuthMode, clinicOrgSecret } from './commission-partner-signing';
export { MarketplaceCommissionService } from './marketplace-commission.service';
export {
  calculateMarketplaceCommission,
  mxAmountMinor,
  EG_MARKETPLACE_DRAFTS,
  EGP as MX_EGP,
} from './marketplace-commission';
export { installMarketplaceCommissionDrafts, marketplaceCommissionSeedEnabled } from './marketplace-commission-seed';
// V5-F (provider-site booking attribution) consumes these types and the source constants.
export { MX_BOOKING_SOURCES, type MxBookingSource, type MxCalcInput, type MxCalcResult, type MxRuleRow } from './marketplace-commission';
