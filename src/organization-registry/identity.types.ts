/** The five canonical record kinds this context indexes. Patient identity stays with EMPI and is deliberately not one of them. */
export const ENTITY_TYPES = ['PRACTITIONER', 'ORGANIZATION', 'FACILITY', 'BRANCH', 'WORKFORCE'] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];

export const TABLE: Record<EntityType, string> = {
  PRACTITIONER: 'RegistryPractitioner', ORGANIZATION: 'MasterOrganization', FACILITY: 'RegistryFacility', BRANCH: 'RegistryBranch', WORKFORCE: 'WorkforceIdentity',
};

/** Classifications describe an organization; none of them grants a clinical or regulated capability. */
export const ORG_CLASSIFICATIONS = [
  'CLINIC_ORGANIZATION', 'DENTAL_ORGANIZATION', 'PHARMACY', 'PHARMACY_CHAIN', 'LABORATORY', 'RADIOLOGY', 'NURSING_COMPANY', 'HOME_HEALTHCARE',
  'HOSPITAL', 'HOSPITAL_GROUP', 'SURGICAL_CENTER', 'MEDICAL_TOURISM_COMPANY', 'INSURER', 'TPA', 'CORPORATE_SPONSOR', 'INTEGRATION_PARTNER', 'OTHER',
] as const;
export const PROFESSIONS = ['PHYSICIAN', 'SURGEON', 'DENTIST', 'NURSE', 'PHARMACIST', 'LAB_PROFESSIONAL', 'RADIOLOGIST', 'RADIOLOGY_TECHNICIAN', 'PHYSIOTHERAPIST', 'OTHER'] as const;
export const UNIT_KINDS = ['DEPARTMENT', 'COST_CENTER'] as const;
export const WORKFORCE_CATEGORIES = ['RECEPTIONIST', 'NURSE', 'PHARMACIST', 'LAB_TECHNICIAN', 'RADIOLOGY_TECHNICIAN', 'ADMINISTRATIVE', 'FINANCE', 'OPERATIONS', 'TOURISM_COORDINATOR', 'INTERPRETER', 'DRIVER', 'SUPPORT', 'OTHER'] as const;
export const MAPPING_PRODUCTS = ['KIOREX', 'KIORLY_ACCOUNT', 'KIORLY_CLINIC', 'KIORLY_NURSE', 'KIORLY_DENTAL', 'KIORLY_PHARMACY', 'KIORLY_LAB', 'KIORLY_RADIOLOGY', 'KIORLY_STAFF', 'SURGICAL_CARE', 'MEDICAL_TRAVEL', 'EXTERNAL'] as const;
