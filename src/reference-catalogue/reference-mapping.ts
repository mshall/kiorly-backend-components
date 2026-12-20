import { createHash } from 'node:crypto';
import { DENTAL_PROCEDURE_CATEGORIES, DENTAL_TOOTH_SCOPES, isValidDentalProcedureCode, isValidGtin, isValidLoincNum, normaliseSearchText, type ReferenceCatalogueKind } from '@kiorly/contracts';

/**
 * Column mapping, row normalisation and validation for the catalogues (medicines, lab tests, and since contracts 1.70.0 imaging procedures and curated dental procedures). Pure functions. The platform never supplies content: a value is either in the uploaded file or it is null.
 * Headers are matched by alias (case, spaces and punctuation ignored); a super admin may override any field with an exact file header (`mapping`).
 */
export type Severity = 'ERROR' | 'WARNING';
export interface RowIssue { rowNo: number | null; severity: Severity; code: string; message: string }
export interface StagedRow { rowNo: number; itemKey: string; code: string; nameEn: string; nameAr: string | null; subtitle: string | null; form: string | null; groupKey: string | null; lifecycle: string | null; sortKey: string; searchText: string; payload: Record<string, unknown>; rowHash: string }
export interface FieldDef { key: string; aliases: string[]; required?: boolean }

const f = (key: string, aliases: string[], required = false): FieldDef => ({ key, aliases: [key, ...aliases], required });

export const DRUG_FIELDS: FieldDef[] = [
  f('edaRegNo', ['Reg No', 'Registration Number', 'Registration No', 'Reg Number', 'RegNo', 'EDA Registration Number', 'Registration Code'], true),
  f('tradeNameEn', ['Trade Name', 'TradeName', 'Product Name', 'Name', 'Trade Name (English)', 'Brand Name'], true),
  f('tradeNameAr', ['Trade Name (Arabic)', 'Arabic Name', 'Trade Name Ar', 'Name Arabic', 'Brand Name Arabic']),
  f('genericName', ['Generic Name', 'Generic', 'Generics', 'Active Ingredient', 'Active Substance', 'Scientific Name']),
  f('strength', ['Strength', 'Concentration']),
  f('strengthUnit', ['Strength Unit', 'Unit of Strength']),
  f('dosageForm', ['Dosage Form', 'Pharmaceutical Form', 'Form']),
  f('route', ['Route', 'Route of Administration']),
  f('packDetails', ['Pack unit and details', 'Pack Details', 'Pack', 'Package', 'Packages']),
  f('packSize', ['Pack Size', 'Pack Count', 'Units per Pack']),
  f('applicant', ['Applicant', 'Applicant Name', 'Marketing Authorisation Holder', 'MAH']),
  f('manufacturer', ['Company Name', 'Company', 'Manufacturer']),
  f('productType', ['Product Type', 'Type']),
  f('registrationStatus', ['License Status', 'Licence Status', 'Registration Status', 'Status']),
  f('regDate', ['Registration Date', 'Reg Date']),
  f('regExpiry', ['Reg Expiry date', 'Registration Expiry', 'Expiry Date', 'Reg Expiry']),
  f('legalStatus', ['Legal Status', 'Prescription Status', 'Dispensing Category']),
  f('storageCondition', ['Storage Condition', 'Storage']),
  f('sourcePriceStatus', ['Price Status']),
  f('atcCode', ['ATC', 'ATC Code']),
  f('gtin', ['GTIN', 'Barcode', 'EAN', 'GTIN Barcode']),
  f('publicPrice', ['Public Price', 'Price', 'Retail Price']),
  f('publicPriceAsOf', ['Public Price As Of', 'Price As Of', 'Price Date']),
  f('publicPriceSource', ['Public Price Source', 'Price Source']),
];

export const LAB_FIELDS: FieldDef[] = [
  f('loincNum', ['LOINC_NUM', 'LOINC Num', 'LOINC', 'LOINC Code', 'Code'], true),
  f('longCommonName', ['LONG_COMMON_NAME', 'Long Common Name', 'Name', 'Display Name'], true),
  f('shortName', ['SHORTNAME', 'Short Name']),
  f('component', ['COMPONENT']),
  f('property', ['PROPERTY']),
  f('timeAspect', ['TIME_ASPCT', 'Time Aspect']),
  f('system', ['SYSTEM', 'Specimen']),
  f('scale', ['SCALE_TYP', 'Scale']),
  f('method', ['METHOD_TYP', 'Method']),
  f('class', ['CLASS', 'Class']),
  f('exampleUcumUnits', ['EXAMPLE_UCUM_UNITS', 'Example UCUM Units', 'Units', 'UCUM']),
  f('loincStatus', ['STATUS', 'LOINC Status']),
  f('versionFirstReleased', ['VersionFirstReleased', 'Version First Released']),
  f('versionLastChanged', ['VersionLastChanged', 'Version Last Changed']),
  f('externalCopyrightNotice', ['EXTERNAL_COPYRIGHT_NOTICE', 'External Copyright Notice']),
  f('nameAr', ['Arabic Name', 'Long Common Name Arabic', 'Name Arabic', 'LONG_COMMON_NAME_AR', 'ar-JO Long Common Name']),
  f('componentAr', ['Component Arabic', 'COMPONENT_AR']),
  f('systemAr', ['System Arabic', 'SYSTEM_AR']),
  f('arabicSource', ['Arabic Source', 'Arabic Layer']),
  f('whoEdlCategory', ['WHO EDL Category', 'WHO Category']),
];

/** Contracts 1.70.0: the LOINC/RSNA Radiology Playbook file (LoincRsnaRadiologyPlaybook.csv column names, plus a few plain aliases). */
export const RAD_FIELDS: FieldDef[] = [
  f('loincNum', ['LoincNumber', 'LOINC_NUM', 'LOINC Number', 'LOINC', 'LOINC Code'], true),
  f('longCommonName', ['LongCommonName', 'LONG_COMMON_NAME', 'Long Common Name', 'Name'], true),
  f('rpid', ['RPID', 'RadLex Playbook ID', 'PartNumber RPID']),
  f('modality', ['Rad.Modality.Modality Type', 'Modality', 'Modality Type']),
  f('modalitySubtype', ['Rad.Modality.Modality Subtype', 'Modality Subtype']),
  f('anatomicRegion', ['Rad.Anatomic Location.Region Imaged', 'Region Imaged', 'Anatomic Region', 'Body Region']),
  f('anatomicFocus', ['Rad.Anatomic Location.Imaging Focus', 'Imaging Focus', 'Anatomic Focus']),
  f('laterality', ['Rad.Anatomic Location.Laterality', 'Laterality']),
  f('view', ['Rad.View.Aggregation', 'Rad.View.View Type', 'View', 'View Type']),
  f('timing', ['Rad.Timing', 'Timing']),
  f('pharmaceutical', ['Rad.Pharmaceutical.Substance Given', 'Pharmaceutical', 'Contrast']),
  f('reason', ['Rad.Reason for Exam', 'Reason for Exam', 'Reason']),
  f('loincStatus', ['STATUS', 'LOINC Status', 'Status']),
  f('loincVersion', ['LOINC Version', 'LoincVersion']),
  f('playbookVersion', ['Playbook Version', 'PlaybookVersion']),
  f('nameAr', ['Arabic Name', 'Name Arabic', 'Long Common Name Arabic']),
  f('arabicSource', ['Arabic Source', 'Arabic Layer']),
];

/** Contracts 1.70.0: the Kiorly-curated dental procedure list (codes KXD-0000). Every row needs both names, a category and a tooth scope. */
export const DENTAL_FIELDS: FieldDef[] = [
  f('procedureCode', ['Code', 'Procedure Code', 'KXD Code'], true),
  f('nameEn', ['Name', 'Name (English)', 'English Name', 'Procedure'], true),
  f('nameAr', ['Name (Arabic)', 'Arabic Name', 'Name Arabic'], true),
  f('category', ['Category', 'Procedure Category'], true),
  f('toothScope', ['Tooth Scope', 'Scope', 'Recorded Against'], true),
  f('surfacesRequired', ['Surfaces Required', 'Surfaces']),
  f('descriptionEn', ['Description', 'Description (English)']),
  f('descriptionAr', ['Description (Arabic)', 'Arabic Description']),
  f('mappedSystem', ['Mapped System', 'External System']),
  f('mappedCode', ['Mapped Code', 'External Code']),
];

export const fieldsFor = (kind: ReferenceCatalogueKind): FieldDef[] => (kind === 'DRUG_EG' ? DRUG_FIELDS : kind === 'LAB_LOINC' ? LAB_FIELDS : kind === 'RAD_LOINC_PLAYBOOK' ? RAD_FIELDS : DENTAL_FIELDS);
/** External systems a curated dental row may never map to without a licence record (contracts 1.70.0): the import refuses them. */
const UNLICENSED_DENTAL_SYSTEMS = /^(cdt|ada[\s_-]*cdt|snomed([\s_-]*ct)?)$/i;
const normHeader = (h: string) => h.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, '');

export interface MappingResult { byField: Record<string, number>; headerOf: Record<string, string>; unmapped: string[]; missingRequired: string[] }
/** `override`: { fieldKey: exact header text of the file }. Aliases fill the rest. A header is used by at most one field. */
export function detectMapping(kind: ReferenceCatalogueKind, headers: string[], override: Record<string, string> = {}): MappingResult {
  const fields = fieldsFor(kind);
  const byField: Record<string, number> = {}; const used = new Set<number>();
  for (const [key, header] of Object.entries(override)) {
    const i = headers.findIndex((h) => h === header);
    if (i >= 0 && fields.some((x) => x.key === key) && !used.has(i)) { byField[key] = i; used.add(i); }
  }
  for (const fd of fields) {
    if (byField[fd.key] !== undefined) continue;
    const want = new Set(fd.aliases.map(normHeader));
    const i = headers.findIndex((h, ix) => !used.has(ix) && want.has(normHeader(h)));
    if (i >= 0) { byField[fd.key] = i; used.add(i); }
  }
  return {
    byField, headerOf: Object.fromEntries(Object.entries(byField).map(([k, i]) => [k, headers[i]!])),
    unmapped: headers.filter((_h, i) => !used.has(i) && headers[i]!.trim() !== ''),
    missingRequired: fields.filter((x) => x.required && byField[x.key] === undefined).map((x) => x.key),
  };
}

// ───────────── value helpers ─────────────
const ARABIC_INDIC = '٠١٢٣٤٥٦٧٨٩', EXT = '۰۱۲۳۴۵۶۷۸۹';
const westernDigits = (s: string) => s.replace(/[٠-٩]/g, (d) => String(ARABIC_INDIC.indexOf(d))).replace(/[۰-۹]/g, (d) => String(EXT.indexOf(d)));
const clean = (v: string | undefined): string | null => { if (v === undefined) return null; const s = v.normalize('NFC').replace(/\s+/g, ' ').trim(); return s === '' ? null : s; };
const keyOf = (v: string | undefined): string | null => { const s = clean(v); return s === null ? null : westernDigits(s); };
const hasReplacement = (s: string | null) => !!s && s.includes('�');

/** ISO date from ISO, d/m/y, d-m-y or an Excel serial number. null when it is not a date. */
export function parseDate(raw: string | null): string | null {
  if (!raw) return null; const s = westernDigits(raw.trim());
  let m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/.exec(s);
  if (!m) { const d = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s); if (d) m = [s, d[3]!, d[2]!.padStart(2, '0'), d[1]!.padStart(2, '0')] as unknown as RegExpExecArray; }
  if (!m && /^\d{5}(\.\d+)?$/.test(s) && Number(s) > 20000 && Number(s) < 80000) { const dt = new Date(Date.UTC(1899, 11, 30) + Math.floor(Number(s)) * 86400000); return dt.toISOString().slice(0, 10); }
  if (!m) return null;
  const iso = `${m[1]}-${m[2]}-${m[3]}`; const dt = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== iso ? null : iso;
}
const parseDecimal = (raw: string | null): string | null => { if (!raw) return null; const s = westernDigits(raw).replace(/[,\s]/g, ''); return /^\d{1,10}(\.\d{1,4})?$/.test(s) ? s : null; };

export const rowHashOf = (code: string, nameEn: string, nameAr: string | null, payload: Record<string, unknown>) =>
  createHash('sha256').update(JSON.stringify([code, nameEn, nameAr, Object.keys(payload).sort().map((k) => [k, payload[k] ?? null])])).digest('hex');

export interface BuildContext { sourceVersion: string | null; maxIssues?: number }
export interface BuildResult { rows: StagedRow[]; issues: RowIssue[]; errorCount: number; warningCount: number; distinct: Record<string, Array<{ value: string; count: number }>> }

const CAP = 2000;

export function buildRows(kind: ReferenceCatalogueKind, headers: string[], data: string[][], mapping: MappingResult, ctx: BuildContext): BuildResult {
  const issues: RowIssue[] = []; let errorCount = 0, warningCount = 0;
  const add = (rowNo: number | null, severity: Severity, code: string, message: string) => { if (severity === 'ERROR') errorCount++; else warningCount++; if (issues.length < (ctx.maxIssues ?? CAP)) issues.push({ rowNo, severity, code, message }); };
  for (const k of mapping.missingRequired) add(null, 'ERROR', 'MISSING_COLUMN', `The required column "${k}" was not found in the file header`);
  const rows: StagedRow[] = [];
  const distinctMap: Record<string, Map<string, number>> = {};
  const bump = (field: string, v: string | null) => { if (!v) return; (distinctMap[field] ??= new Map()).set(v, (distinctMap[field]!.get(v) ?? 0) + 1); };
  if (mapping.missingRequired.length) return { rows, issues, errorCount, warningCount, distinct: {} };
  const seen = new Map<string, number>(); const nameKey = new Map<string, number>();
  const get = (r: string[], field: string) => (mapping.byField[field] === undefined ? undefined : r[mapping.byField[field]!]);

  data.forEach((r, i) => {
    const rowNo = i + 2; // 1 = header
    const before = errorCount;
    const text = (field: string) => { const v = clean(get(r, field)); if (hasReplacement(v)) add(rowNo, 'ERROR', 'REPLACEMENT_CHARACTER', `"${field}" contains a replacement character (bad encoding); re-export the file as UTF-8`); return v; };
    const payload: Record<string, unknown> = {};
    if (kind === 'DRUG_EG') {
      const regNo = keyOf(get(r, 'edaRegNo')); const name = text('tradeNameEn');
      if (!regNo) add(rowNo, 'ERROR', 'MISSING_REG_NO', 'Registration number is empty');
      if (!name) add(rowNo, 'ERROR', 'MISSING_NAME', 'Trade name is empty');
      for (const k of ['tradeNameAr', 'genericName', 'strength', 'strengthUnit', 'dosageForm', 'route', 'packDetails', 'applicant', 'manufacturer', 'productType', 'registrationStatus', 'legalStatus', 'storageCondition', 'sourcePriceStatus', 'publicPriceSource']) payload[k] = text(k);
      payload.edaRegNo = regNo; payload.tradeNameEn = name;
      const upper = (v: unknown) => (typeof v === 'string' ? v.toUpperCase() : v);
      payload.productType = upper(payload.productType); payload.registrationStatus = upper(payload.registrationStatus);
      const pack = keyOf(get(r, 'packSize')); payload.packSize = null;
      if (pack) { if (/^\d{1,6}$/.test(pack)) payload.packSize = Number(pack); else add(rowNo, 'WARNING', 'BAD_PACK_SIZE', `Pack size "${pack}" is not a whole number; kept in pack details only`); }
      for (const k of ['regDate', 'regExpiry', 'publicPriceAsOf']) { const raw = clean(get(r, k)); const d = parseDate(raw); if (raw && !d) add(rowNo, 'ERROR', 'BAD_DATE', `"${k}" is not a date (use YYYY-MM-DD): ${raw.slice(0, 40)}`); payload[k] = d; }
      if (payload.regDate && payload.regExpiry && String(payload.regExpiry) < String(payload.regDate)) add(rowNo, 'WARNING', 'EXPIRY_BEFORE_REGISTRATION', 'Expiry date is before the registration date');
      const gtin = keyOf(get(r, 'gtin'))?.replace(/[\s-]/g, '') ?? null;
      if (gtin && !isValidGtin(gtin)) add(rowNo, 'ERROR', 'BAD_GTIN', `GTIN ${gtin.slice(0, 20)} is not 8, 12, 13 or 14 digits with a valid check digit`);
      payload.gtin = gtin; payload.atcCode = clean(get(r, 'atcCode'))?.toUpperCase() ?? null;
      if (payload.atcCode && !/^[A-Z]\d{2}([A-Z]([A-Z]\d{2})?)?$|^[A-Z]\d{2}[A-Z]{2}\d{2}$/.test(String(payload.atcCode))) add(rowNo, 'WARNING', 'ATC_FORMAT', `ATC code "${payload.atcCode}" does not look like an ATC code`);
      const priceRaw = clean(get(r, 'publicPrice')); const price = parseDecimal(priceRaw);
      if (priceRaw && !price) add(rowNo, 'ERROR', 'BAD_PRICE', `Public price "${priceRaw.slice(0, 20)}" is not a number`);
      payload.publicPrice = price;
      if (price && (!payload.publicPriceAsOf || !payload.publicPriceSource)) add(rowNo, 'ERROR', 'PRICE_WITHOUT_SOURCE', 'A public price needs its as-of date and its source in the same row; an undated price is never accepted');
      if (!price) { payload.publicPriceAsOf = null; payload.publicPriceSource = null; }
      if (!payload.genericName && (!payload.productType || payload.productType === 'HUMAN')) add(rowNo, 'WARNING', 'MISSING_GENERIC', 'Generic name is empty');
      if (payload.tradeNameEn) { const nk = [name, payload.applicant, payload.strength, payload.dosageForm].map((x) => normaliseSearchText(String(x ?? ''))).join('|'); const prev = nameKey.get(nk); if (prev !== undefined) add(rowNo, 'WARNING', 'DUPLICATE_NAME_APPLICANT_STRENGTH', `Same trade name, applicant, strength and form as row ${prev}`); else nameKey.set(nk, rowNo); }
      bump('dosageForm', payload.dosageForm as string | null); bump('productType', payload.productType as string | null); bump('registrationStatus', payload.registrationStatus as string | null);
      if (!regNo || !name || errorCount > before) { /* row kept out of staging below */ }
      const itemKey = regNo ?? '';
      if (errorCount === before && regNo && name) {
        const prevRow = seen.get(itemKey);
        if (prevRow !== undefined) { add(rowNo, 'ERROR', 'DUPLICATE_KEY', `Registration number ${itemKey.slice(0, 40)} already appears in row ${prevRow}`); return; }
        seen.set(itemKey, rowNo);
        const search = normaliseSearchText([regNo, name, payload.tradeNameAr, payload.genericName, payload.applicant, payload.manufacturer, payload.strength, payload.gtin].filter(Boolean).join(' '));
        rows.push({ rowNo, itemKey, code: regNo, nameEn: name, nameAr: (payload.tradeNameAr as string | null) ?? null, subtitle: (payload.genericName as string | null) ?? null, form: (payload.dosageForm as string | null) ?? null, groupKey: (payload.productType as string | null) ?? null, lifecycle: (payload.registrationStatus as string | null) ?? null, sortKey: normaliseSearchText(name).slice(0, 120) || itemKey, searchText: search, payload, rowHash: rowHashOf(regNo, name, (payload.tradeNameAr as string | null) ?? null, payload) });
      } else if (regNo && seen.has(regNo) === false && errorCount > before) { /* invalid row: reported only */ }
    } else if (kind === 'RAD_LOINC_PLAYBOOK') {
      const loinc = keyOf(get(r, 'loincNum')); const name = text('longCommonName');
      if (!loinc) add(rowNo, 'ERROR', 'MISSING_LOINC', 'LOINC code is empty');
      else if (!isValidLoincNum(loinc)) add(rowNo, 'ERROR', 'BAD_LOINC_CHECK_DIGIT', `LOINC code ${loinc.slice(0, 20)} is malformed or its check digit is wrong`);
      if (!name) add(rowNo, 'ERROR', 'MISSING_NAME', 'Long common name is empty');
      for (const k of ['modalitySubtype', 'anatomicRegion', 'anatomicFocus', 'laterality', 'view', 'timing', 'pharmaceutical', 'reason', 'loincVersion', 'playbookVersion', 'nameAr', 'arabicSource']) payload[k] = text(k);
      payload.loincNum = loinc; payload.longCommonName = name;
      payload.modality = clean(get(r, 'modality'))?.toUpperCase() ?? null;
      payload.rpid = keyOf(get(r, 'rpid'))?.toUpperCase() ?? null;
      if (payload.rpid && !/^RPID\d{1,7}$/.test(String(payload.rpid))) add(rowNo, 'WARNING', 'RPID_FORMAT', `"${String(payload.rpid).slice(0, 20)}" does not look like a RadLex Playbook identifier (RPID and digits)`);
      payload.loincStatus = clean(get(r, 'loincStatus'))?.toUpperCase() ?? null;
      if (payload.loincStatus && !['ACTIVE', 'TRIAL', 'DISCOURAGED', 'DEPRECATED'].includes(String(payload.loincStatus))) add(rowNo, 'WARNING', 'UNKNOWN_STATUS', `LOINC status "${payload.loincStatus}" is not one of ACTIVE, TRIAL, DISCOURAGED, DEPRECATED`);
      bump('modality', payload.modality as string | null); bump('anatomicRegion', payload.anatomicRegion as string | null); bump('loincStatus', payload.loincStatus as string | null);
      if (errorCount === before && loinc && name) {
        const prevRow = seen.get(loinc);
        if (prevRow !== undefined) { add(rowNo, 'ERROR', 'DUPLICATE_KEY', `LOINC code ${loinc} already appears in row ${prevRow}`); return; }
        seen.set(loinc, rowNo);
        const search = normaliseSearchText([loinc, name, payload.rpid, payload.modality, payload.anatomicRegion, payload.anatomicFocus, payload.nameAr].filter(Boolean).join(' '));
        rows.push({ rowNo, itemKey: loinc, code: loinc, nameEn: name, nameAr: (payload.nameAr as string | null) ?? null, subtitle: (payload.anatomicFocus as string | null) ?? (payload.anatomicRegion as string | null) ?? null, form: (payload.modality as string | null) ?? null, groupKey: (payload.modality as string | null) ?? null, lifecycle: (payload.loincStatus as string | null) ?? null, sortKey: normaliseSearchText(name).slice(0, 120) || loinc, searchText: search, payload, rowHash: rowHashOf(loinc, name, (payload.nameAr as string | null) ?? null, payload) });
      }
    } else if (kind === 'DENTAL_PROCEDURE_CURATED') {
      const code = keyOf(get(r, 'procedureCode'))?.toUpperCase() ?? null; const name = text('nameEn'); const nameAr = text('nameAr');
      if (!code) add(rowNo, 'ERROR', 'MISSING_CODE', 'Procedure code is empty');
      else if (!isValidDentalProcedureCode(code)) add(rowNo, 'ERROR', 'BAD_DENTAL_CODE', `Procedure code "${code.slice(0, 20)}" is not KXD- and four digits (the list is Kiorly-curated; CDT and SNOMED CT codes are not accepted)`);
      if (!name) add(rowNo, 'ERROR', 'MISSING_NAME', 'English name is empty');
      if (!nameAr) add(rowNo, 'ERROR', 'MISSING_NAME_AR', 'Arabic name is empty');
      const category = clean(get(r, 'category'))?.toUpperCase().replace(/[\s-]+/g, '_') ?? null;
      if (!category || !(DENTAL_PROCEDURE_CATEGORIES as readonly string[]).includes(category)) add(rowNo, 'ERROR', 'BAD_CATEGORY', `Category "${(category ?? '').slice(0, 30)}" is not one of ${DENTAL_PROCEDURE_CATEGORIES.join(', ')}`);
      const scope = clean(get(r, 'toothScope'))?.toUpperCase() ?? null;
      if (!scope || !(DENTAL_TOOTH_SCOPES as readonly string[]).includes(scope)) add(rowNo, 'ERROR', 'BAD_TOOTH_SCOPE', `Tooth scope "${(scope ?? '').slice(0, 30)}" is not one of ${DENTAL_TOOTH_SCOPES.join(', ')}`);
      const surf = clean(get(r, 'surfacesRequired'))?.toLowerCase() ?? null;
      payload.surfacesRequired = surf === null ? null : ['yes', 'true', '1', 'y', 'نعم'].includes(surf) ? true : ['no', 'false', '0', 'n', 'لا'].includes(surf) ? false : null;
      if (surf !== null && payload.surfacesRequired === null) add(rowNo, 'WARNING', 'BAD_SURFACES_FLAG', `"Surfaces required" value "${surf.slice(0, 10)}" is not yes or no; left empty`);
      if (payload.surfacesRequired === true && scope !== 'SURFACE') add(rowNo, 'WARNING', 'SURFACES_WITHOUT_SURFACE_SCOPE', 'Surfaces are required but the tooth scope is not SURFACE');
      for (const k of ['descriptionEn', 'descriptionAr', 'mappedSystem', 'mappedCode']) payload[k] = text(k);
      if (payload.mappedSystem && UNLICENSED_DENTAL_SYSTEMS.test(String(payload.mappedSystem))) add(rowNo, 'ERROR', 'UNLICENSED_MAPPING', `No licence is on file for ${String(payload.mappedSystem).slice(0, 20)}: remove the mapped code (CDT is licensed by the ADA, SNOMED CT needs a national licence)`);
      if (!!payload.mappedSystem !== !!payload.mappedCode) add(rowNo, 'ERROR', 'INCOMPLETE_MAPPING', 'A mapped code needs its system, and a mapped system needs its code');
      payload.procedureCode = code; payload.nameEn = name; payload.nameAr = nameAr; payload.category = category; payload.toothScope = scope;
      bump('category', category); bump('toothScope', scope);
      if (errorCount === before && code && name && nameAr) {
        const prevRow = seen.get(code);
        if (prevRow !== undefined) { add(rowNo, 'ERROR', 'DUPLICATE_KEY', `Procedure code ${code} already appears in row ${prevRow}`); return; }
        seen.set(code, rowNo);
        const search = normaliseSearchText([code, name, nameAr, payload.descriptionEn, payload.descriptionAr].filter(Boolean).join(' '));
        rows.push({ rowNo, itemKey: code, code, nameEn: name, nameAr, subtitle: (payload.descriptionEn as string | null) ?? null, form: scope, groupKey: category, lifecycle: null, sortKey: code, searchText: search, payload, rowHash: rowHashOf(code, name, nameAr, payload) });
      }
    } else {
      const loinc = keyOf(get(r, 'loincNum')); const name = text('longCommonName');
      if (!loinc) add(rowNo, 'ERROR', 'MISSING_LOINC', 'LOINC code is empty');
      else if (!isValidLoincNum(loinc)) add(rowNo, 'ERROR', 'BAD_LOINC_CHECK_DIGIT', `LOINC code ${loinc.slice(0, 20)} is malformed or its check digit is wrong`);
      if (!name) add(rowNo, 'ERROR', 'MISSING_NAME', 'Long common name is empty');
      for (const k of ['shortName', 'component', 'property', 'timeAspect', 'system', 'scale', 'method', 'class', 'exampleUcumUnits', 'externalCopyrightNotice', 'nameAr', 'componentAr', 'systemAr', 'arabicSource', 'whoEdlCategory']) payload[k] = text(k);
      payload.loincNum = loinc; payload.longCommonName = name; void ctx;
      payload.loincStatus = clean(get(r, 'loincStatus'))?.toUpperCase() ?? null;
      if (payload.loincStatus && !['ACTIVE', 'TRIAL', 'DISCOURAGED', 'DEPRECATED'].includes(String(payload.loincStatus))) add(rowNo, 'WARNING', 'UNKNOWN_STATUS', `LOINC status "${payload.loincStatus}" is not one of ACTIVE, TRIAL, DISCOURAGED, DEPRECATED`);
      payload.versionFirstReleased = clean(get(r, 'versionFirstReleased')); payload.versionLastChanged = clean(get(r, 'versionLastChanged'));
      if (payload.nameAr && !payload.arabicSource) payload.arabicSource = null;
      bump('class', payload.class as string | null); bump('loincStatus', payload.loincStatus as string | null); bump('system', payload.system as string | null);
      if (errorCount === before && loinc && name) {
        const prevRow = seen.get(loinc);
        if (prevRow !== undefined) { add(rowNo, 'ERROR', 'DUPLICATE_KEY', `LOINC code ${loinc} already appears in row ${prevRow}`); return; }
        seen.set(loinc, rowNo);
        const search = normaliseSearchText([loinc, name, payload.shortName, payload.component, payload.nameAr, payload.componentAr, payload.system].filter(Boolean).join(' '));
        rows.push({ rowNo, itemKey: loinc, code: loinc, nameEn: name, nameAr: (payload.nameAr as string | null) ?? null, subtitle: (payload.component as string | null) ?? null, form: (payload.system as string | null) ?? null, groupKey: (payload.class as string | null) ?? null, lifecycle: (payload.loincStatus as string | null) ?? null, sortKey: normaliseSearchText(name).slice(0, 120) || loinc, searchText: search, payload, rowHash: rowHashOf(loinc, name, (payload.nameAr as string | null) ?? null, payload) });
      }
    }
  });
  const distinct = Object.fromEntries(Object.entries(distinctMap).map(([k, m]) => [k, [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 60).map(([value, count]) => ({ value, count }))]));
  void headers;
  return { rows, issues, errorCount, warningCount, distinct };
}
