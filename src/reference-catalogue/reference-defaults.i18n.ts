/**
 * French and Spanish names and attribution lines of the four Kiorly reference catalogues (W2-MP-CONTENT, programme KIORLY_I18N_FR_ES).
 *
 * Scope: the catalogue ROWS Kiorly owns (name, attribution). The imported items (drug names, LOINC codes and names, procedures) are third-party data governed by their
 * licences and are NOT translated here: item names stay as the source publishes them (`nameEn`, `nameAr` on ReferenceItem are unchanged).
 *  - LOINC and RadLex notices are licence text that must be shown verbatim: marked `verbatim`, no translation can be saved for them.
 *  - The EDA and curated-dental attribution lines are legal wording (disclaimers): NEEDS_NATIVE_REVIEW, shown only after NATIVE_CRITICAL_APPROVED (counsel).
 * STATUS: MACHINE_DRAFT / NEEDS_NATIVE_REVIEW. Nothing is shown or sent by this file.
 */
import { registerContentSources } from '../content-i18n/content-i18n-sources-public';
import type { SourceItem } from '../content-i18n/content-i18n-sources-public';
import { CATALOGUE_DEFAULTS } from './reference-defaults';

const COPY: Record<string, { fr: { name: string; attribution?: string }; es: { name: string; attribution?: string } }> = {
  DRUG_EG: {
    fr: { name: "Médicaments enregistrés (Autorité égyptienne du médicament)", attribution: "Source : produits enregistrés tels que publiés par l'Autorité égyptienne du médicament (EDA), à la date enregistrée avec chaque importation. Les données d'enregistrement ne prouvent pas qu'un conditionnement donné est authentique et ne valent pas autorisation de délivrance. Vérifiez toujours le produit et son prix sur l'emballage et dans la recherche officielle de l'EDA." },
    es: { name: 'Medicamentos registrados (Autoridad Egipcia del Medicamento)', attribution: 'Fuente: productos registrados según los publica la Autoridad Egipcia del Medicamento (EDA), a la fecha registrada con cada importación. Los datos de registro no prueban que un envase concreto sea auténtico ni autorizan su dispensación. Compruebe siempre el producto y su precio en el envase y en la búsqueda oficial de la EDA.' },
  },
  LAB_LOINC: { fr: { name: 'Analyses de laboratoire (LOINC)' }, es: { name: 'Pruebas de laboratorio (LOINC)' } },
  RAD_LOINC_PLAYBOOK: { fr: { name: "Actes d'imagerie médicale (LOINC/RSNA Radiology Playbook)" }, es: { name: 'Procedimientos de diagnóstico por imagen (LOINC/RSNA Radiology Playbook)' } },
  DENTAL_PROCEDURE_CURATED: {
    fr: { name: "Actes dentaires (liste établie par Kiorly)", attribution: "Liste d'actes dentaires établie par Kiorly (codes KXD-). Ce n'est ni la CDT ni la SNOMED CT. Consignez l'acte réellement réalisé ; la liste est une aide à la dénomination, non une règle clinique ou de facturation." },
    es: { name: 'Procedimientos odontológicos (lista elaborada por Kiorly)', attribution: 'Lista de procedimientos odontológicos elaborada por Kiorly (códigos KXD-). No es CDT ni SNOMED CT. Registre el procedimiento realmente realizado; la lista es una ayuda de denominación, no una regla clínica ni de facturación.' },
  },
};

export function referenceSourceItems(): SourceItem[] {
  const out: SourceItem[] = [];
  for (const [kind, d] of Object.entries(CATALOGUE_DEFAULTS)) {
    const c = COPY[kind];
    if (!c) continue;
    out.push({ entity: 'REFERENCE_CATALOGUE', entityKey: kind, field: 'name', en: d.name, ar: d.nameAr, domain: 'ui', kind: 'plain', maxLength: 200, fr: { text: c.fr.name, review: 'MACHINE_DRAFT' }, es: { text: c.es.name, review: 'MACHINE_DRAFT' } });
    // the attribution has no Arabic twin in the row (it is one English text); licence notices are verbatim
    const verbatim = c.fr.attribution === undefined;
    out.push({ entity: 'REFERENCE_CATALOGUE', entityKey: kind, field: 'attribution', en: d.attributionText, ar: null, domain: 'legal', kind: 'plain', maxLength: 2000, verbatim,
      ...(verbatim ? {} : { fr: { text: c.fr.attribution!, review: 'NEEDS_NATIVE_REVIEW' as const }, es: { text: c.es.attribution!, review: 'NEEDS_NATIVE_REVIEW' as const } }) });
  }
  return out;
}

registerContentSources('REFERENCE_CATALOGUE', referenceSourceItems);
