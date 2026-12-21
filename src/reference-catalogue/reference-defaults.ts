import { LOINC_REQUIRED_NOTICE, RADLEX_LICENCE_URL, type ReferenceCatalogueKind } from '@kiorly/contracts';

/**
 * The catalogue rows (configuration, never content). The migrations insert them; the service recreates a missing one with the same values, so a restored or truncated database still has them.
 * DRAFT WORDING: the EDA attribution and disclaimer await counsel review (launch guide LG-REF-04). The LOINC notice is the licence text, verbatim, from the contracts package.
 * DRAFT WORDING (contracts 1.70.0): the RadLex line and the curated dental line wait for the founder's dataset and licence check (launch guide LG-REF-11 and LG-REF-12); both catalogues stay empty and unexportable until then.
 */
export const RAD_PLAYBOOK_ATTRIBUTION = `${LOINC_REQUIRED_NOTICE}\nRadiology Playbook attributes (RadLex Playbook identifiers) are RadLex content of the Radiological Society of North America (RSNA), used under the RadLex licence (${RADLEX_LICENCE_URL}).`;
export const DENTAL_CURATED_ATTRIBUTION = 'Dental procedure list curated by Kiorly (codes KXD-). It is not CDT and not SNOMED CT. Record the procedure that was actually performed; the list is a naming aid, not a clinical or billing rule.';

export const CATALOGUE_DEFAULTS: Record<ReferenceCatalogueKind, { id: string; kind: ReferenceCatalogueKind; name: string; nameAr: string; attributionText: string; exportAllowed: boolean }> = {
  DRUG_EG: {
    id: 'rc_drug_eg', kind: 'DRUG_EG', name: 'Registered medicines (Egyptian Drug Authority)', nameAr: 'المستحضرات الدوائية المسجلة (هيئة الدواء المصرية)', exportAllowed: false,
    attributionText: 'Source: registered products as published by the Egyptian Drug Authority (EDA), shown as of the date recorded with each import. Registration data does not prove that a given pack is genuine and is not a clearance to dispense. Always confirm the product and its price on the pack and in the official EDA search.',
  },
  LAB_LOINC: { id: 'rc_lab_loinc', kind: 'LAB_LOINC', name: 'Laboratory tests (LOINC)', nameAr: 'الفحوص المعملية (LOINC)', exportAllowed: true, attributionText: LOINC_REQUIRED_NOTICE },
  RAD_LOINC_PLAYBOOK: { id: 'rc_rad_loinc_playbook', kind: 'RAD_LOINC_PLAYBOOK', name: 'Imaging procedures (LOINC/RSNA Radiology Playbook)', nameAr: 'إجراءات التصوير الطبي (دليل الأشعة LOINC/RSNA)', exportAllowed: false, attributionText: RAD_PLAYBOOK_ATTRIBUTION },
  DENTAL_PROCEDURE_CURATED: { id: 'rc_dental_procedure_curated', kind: 'DENTAL_PROCEDURE_CURATED', name: 'Dental procedures (Kiorly curated list)', nameAr: 'إجراءات طب الأسنان (قائمة كيورلي)', exportAllowed: false, attributionText: DENTAL_CURATED_ATTRIBUTION },
};
