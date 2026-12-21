import { buildRows, detectMapping, fieldsFor } from './reference-mapping';
import { FEED_CLIENT_PRODUCTS, parseFeedClients } from './reference-feed-clients';
import { FEED_PRODUCTS } from './reference-catalogue.service';
import { CATALOGUE_DEFAULTS } from './reference-defaults';

/** Contracts 1.70.0: imaging (LOINC/RSNA Radiology Playbook) and curated dental procedure kinds. Every row here is SYNTHETIC and labelled TEST. */
const run = (kind: 'RAD_LOINC_PLAYBOOK' | 'DENTAL_PROCEDURE_CURATED', headers: string[], rows: string[][]) => buildRows(kind, headers, rows, detectMapping(kind, headers), { sourceVersion: 'TEST 0.0' });

describe('reference kinds 1.70.0 (TEST fixtures only)', () => {
  it('the Playbook maps the official column names and keeps modality, region and RPID', () => {
    const h = ['LoincNumber', 'LongCommonName', 'RPID', 'Rad.Modality.Modality Type', 'Rad.Anatomic Location.Region Imaged', 'STATUS'];
    expect(detectMapping('RAD_LOINC_PLAYBOOK', h).missingRequired).toEqual([]);
    const b = run('RAD_LOINC_PLAYBOOK', h, [['990101-8', 'TEST imaging A', 'rpid990001', 'ct', 'TEST region', 'active'], ['990111-7', 'TEST imaging B', 'X1', 'MR', '', 'ACTIVE']]);
    expect(b.errorCount).toBe(0);
    expect(b.rows[0]).toMatchObject({ itemKey: '990101-8', form: 'CT', groupKey: 'CT', lifecycle: 'ACTIVE', payload: { rpid: 'RPID990001', modality: 'CT', anatomicRegion: 'TEST region' } });
    expect(b.issues.map((i) => i.code)).toEqual(['RPID_FORMAT']); // a malformed identifier is a warning, the LOINC code is what keys the row
  });
  it('a Playbook row needs a valid LOINC code and a name', () => {
    const b = run('RAD_LOINC_PLAYBOOK', ['LoincNumber', 'LongCommonName'], [['990101-9', 'TEST'], ['990111-7', '']]);
    expect(b.rows).toEqual([]); expect(b.issues.map((i) => i.code).sort()).toEqual(['BAD_LOINC_CHECK_DIGIT', 'MISSING_NAME']);
  });
  it('dental rows need a KXD code, both names, a known category and tooth scope; CDT and SNOMED mappings are refused', () => {
    const h = ['Code', 'Name', 'Name (Arabic)', 'Category', 'Tooth Scope', 'Surfaces Required', 'Mapped System', 'Mapped Code'];
    const ok = run('DENTAL_PROCEDURE_CURATED', h, [['kxd-9002', 'TEST filling', 'حشو تجريبي', 'Restorative', 'surface', 'نعم', '', ''], ['KXD-9003', 'TEST extraction', 'خلع تجريبي', 'oral surgery', 'TOOTH', '', '', '']]);
    expect(ok.errorCount).toBe(0);
    expect(ok.rows[0]).toMatchObject({ itemKey: 'KXD-9002', groupKey: 'RESTORATIVE', form: 'SURFACE', payload: { surfacesRequired: true, nameAr: 'حشو تجريبي' } });
    expect(ok.rows[1]!.payload).toMatchObject({ category: 'ORAL_SURGERY', surfacesRequired: null });
    const bad = run('DENTAL_PROCEDURE_CURATED', h, [
      ['D2140', 'TEST', 'تجريبي', 'RESTORATIVE', 'TOOTH', '', '', ''], ['KXD-9004', 'TEST', '', 'RESTORATIVE', 'TOOTH', '', '', ''],
      ['KXD-9005', 'TEST', 'تجريبي', 'RESTORATIVE', 'TOOTH', '', 'SNOMED CT', '1234'], ['KXD-9006', 'TEST', 'تجريبي', 'RESTORATIVE', 'TOOTH', '', 'National schedule', ''],
      ['KXD-9007', 'TEST', 'تجريبي', 'MAGIC', 'EVERYWHERE', '', '', ''],
    ]);
    expect(bad.rows).toEqual([]);
    expect(bad.issues.map((i) => i.code).sort()).toEqual(['BAD_CATEGORY', 'BAD_DENTAL_CODE', 'BAD_TOOTH_SCOPE', 'INCOMPLETE_MAPPING', 'MISSING_NAME_AR', 'UNLICENSED_MAPPING']);
  });
  it('each kind has its own fields, feed product, catalogue row (export off) and feed client', () => {
    expect(fieldsFor('RAD_LOINC_PLAYBOOK').filter((f) => f.required).map((f) => f.key)).toEqual(['loincNum', 'longCommonName']);
    expect(fieldsFor('DENTAL_PROCEDURE_CURATED').filter((f) => f.required).map((f) => f.key)).toEqual(['procedureCode', 'nameEn', 'nameAr', 'category', 'toothScope']);
    expect(FEED_PRODUCTS.RAD_LOINC_PLAYBOOK).toEqual(['kiorly-radiology']); expect(FEED_PRODUCTS.DENTAL_PROCEDURE_CURATED).toEqual(['kiorly-dental']);
    expect(CATALOGUE_DEFAULTS.RAD_LOINC_PLAYBOOK.exportAllowed).toBe(false); expect(CATALOGUE_DEFAULTS.DENTAL_PROCEDURE_CURATED.exportAllowed).toBe(false);
    expect(FEED_CLIENT_PRODUCTS).toEqual(['kiorly-pharmacy', 'kiorly-lab', 'kiorly-radiology', 'kiorly-dental']);
    const S = (c: string) => c.repeat(40);
    expect(parseFeedClients(JSON.stringify([{ product: 'kiorly-radiology', keyId: 'radiology-key-1', secret: S('r') }, { product: 'kiorly-dental', keyId: 'dental-key-001', secret: S('d') }])).clients.map((c) => c.product)).toEqual(['kiorly-radiology', 'kiorly-dental']);
  });
});
