import { LIVE_INGESTION, importCostCsv, parseDecimalToMinor, toCostLineDrafts } from './control-center-cost-records';
import { validateCostLine } from './control-center-cost-lines';

const H = 'cloud,billing_account,service,environment,product,period,currency,amount,charge_type,source_class';
const csv = [
  H,
  'aws,acct-1,Amazon RDS,prod,platform,2026-11,USD,123.45,usage,actual_invoiced',
  'aws,acct-1,Amazon EC2,prod,platform,2026-11,USD,76.55,usage,actual_invoiced',
  'aws,acct-1,Support credit,prod,platform,2026-11,USD,-10.00,credit,actual_invoiced',
  'aws,acct-1,Tax,prod,,2026-11,USD,5.00,tax,actual_invoiced',
  'aws,acct-1,Amazon S3,prod,UNTAGGED,2026-11,USD,1.5,usage,actual_invoiced',
  'aws,acct-1,Amazon RDS,prod,platform,2026-11,USD,123.45,usage,actual_invoiced',
].join('\n');

describe('decimal to minor, no floats', () => {
  it('parses exactly and refuses extra precision', () => {
    expect(parseDecimalToMinor('12', 'EGP')).toBe(1200n);
    expect(parseDecimalToMinor('0.5', 'EGP')).toBe(50n);
    expect(parseDecimalToMinor('-1.20', 'USD')).toBe(-120n);
    expect(parseDecimalToMinor('0.1', 'USD')).toBe(10n);
    for (const bad of ['1.234', '1e3', '.5', '', 'abc', '1,000', '1.']) expect(parseDecimalToMinor(bad, 'USD')).toBeNull();
    expect(parseDecimalToMinor('1', 'XXX')).toBeNull();
  });
});

describe('manual CSV import (the only ingestion path today)', () => {
  it('normalizes rows, skips an exact duplicate row, reports no issues', () => {
    const r = importCostCsv(csv);
    expect(r.issues).toEqual([]);
    expect(r.duplicatesSkipped).toBe(1);
    expect(r.records).toHaveLength(5);
    expect(r.records[0]).toMatchObject({ cloud: 'AWS', service: 'Amazon RDS', environment: 'prod', product: 'platform', amountMinor: '12345', origin: 'MANUAL_CSV' });
    expect(r.records[4].product).toBeNull();
  });
  it('re-importing the same file yields identical row hashes (idempotent)', () => {
    expect(importCostCsv(csv).records.map((x) => x.rowHash)).toEqual(importCostCsv(csv).records.map((x) => x.rowHash));
  });
  it('reports bad rows with line numbers and keeps the good ones', () => {
    const r = importCostCsv([H, 'aws,a,S,prod,p,2026-11,USD,1.234,usage,actual_invoiced', 'gcp,a,S,prod,p,2026-11,USD,1,usage,actual_invoiced', 'aws,a,S,prod,p,2026-1,USD,1,usage,actual_invoiced', 'aws,a,S,prod,p,2026-11,XXX,1,usage,actual_invoiced', 'aws,a,S,prod,p,2026-11,USD,1,usage,forecast', 'aws,a,S,prod,p,2026-11,USD,1,usage,actual_invoiced', 'aws,a,S'].join('\n'));
    expect(r.issues.map((i) => [i.line, i.code])).toEqual([[2, 'AMOUNT_INVALID'], [3, 'CLOUD_INVALID'], [4, 'PERIOD_INVALID'], [5, 'CURRENCY_INVALID'], [6, 'SOURCE_CLASS_INVALID'], [8, 'MALFORMED_ROW']]);
    expect(r.records).toHaveLength(1);
  });
  it('no import means no cost: an empty file or wrong header yields no records', () => {
    expect(importCostCsv('').records).toEqual([]);
    expect(importCostCsv('').issues[0].code).toBe('EMPTY_FILE');
    expect(importCostCsv('a,b\n1,2').issues[0].code).toBe('HEADER_MISMATCH');
  });
  it('bounded row count', () => {
    expect(importCostCsv([H, ...Array(6).fill('aws,a,S,prod,p,2026-11,USD,1,usage,actual_invoiced')].join('\n'), { maxRows: 5 }).issues[0].code).toBe('TOO_MANY_ROWS');
  });
});

describe('records to cost line drafts', () => {
  const { drafts, skippedTaxMinor, refused } = toCostLineDrafts(importCostCsv(csv).records, 'owner-sub', 'B1');
  it('nets credits inside the group: 12345 + 7655 - 1000 = 19000; UNTAGGED stays its own shared draft of 150', () => {
    expect(drafts.map((d) => [d.product, d.amountMinor])).toEqual([['platform', 19_000n], [null, 150n]]);
    expect(refused).toEqual([]);
  });
  it('keeps tax out of contribution cost and reports it', () => {
    expect(skippedTaxMinor).toEqual({ USD: 500n });
  });
  it('every draft passes cost line validation and is deterministic', () => {
    for (const d of drafts) expect(validateCostLine(d).ok).toBe(true);
    expect(toCostLineDrafts(importCostCsv(csv).records, 'owner-sub', 'B1').drafts.map((d) => d.sourceRef)).toEqual(drafts.map((d) => d.sourceRef));
  });
  it('a negative group total is refused (needs a dated correction)', () => {
    const r = toCostLineDrafts(importCostCsv([H, 'aws,a,S,prod,p,2026-11,USD,-5.00,credit,actual_invoiced'].join('\n')).records, 'o', 'B2');
    expect(r.drafts).toEqual([]);
    expect(r.refused).toHaveLength(1);
  });
});

describe('live ingestion is blocked and invents nothing', () => {
  it('is BLOCKED_EXTERNAL and names read-only permissions only', () => {
    expect(LIVE_INGESTION.status).toBe('BLOCKED_EXTERNAL');
    expect(LIVE_INGESTION.aws.iamActions).toContain('ce:GetCostAndUsage');
    const all = JSON.stringify(LIVE_INGESTION);
    expect(all).not.toMatch(/ce:(Update|Create|Delete|Put)|s3:Put|iam:/);
  });
});
