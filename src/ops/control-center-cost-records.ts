/**
 * FinOps foundation (strategic slice 2): cloud-agnostic normalized cost-record contract and a MANUAL CSV import path.
 * No cloud billing access exists (AWS or Huawei). Nothing here calls a cloud API, and no cost figure is invented: with no import the answer is UNAVAILABLE.
 * Imported rows are drafts for the maker-checked cost lines (control-center-cost-lines.ts); they never count until independently approved.
 */
import { createHash } from 'node:crypto';
import { CURRENCY_EXPONENT, type CostLineInput } from './control-center-cost-lines';

export const CLOUDS = ['AWS', 'HUAWEI', 'OTHER'] as const;
export type Cloud = (typeof CLOUDS)[number];

/** The normalized record every source (manual CSV today, API ingestion later) must produce. Amount is a decimal string in minor units: no floats on the wire. */
export interface NormalizedCostRecord {
  cloud: Cloud;
  billingAccountRef: string; // opaque account alias, never a secret or key
  service: string; // provider service name as exported, e.g. "Amazon RDS"
  environment: string; // test | pilot | prod | UNTAGGED
  product: string | null; // product tag; null = UNTAGGED, treated as shared and sent through allocation
  period: string; // YYYY-MM
  currency: string;
  amountMinor: string;
  chargeType: 'USAGE' | 'FEE' | 'CREDIT' | 'TAX' | 'OTHER';
  sourceClass: 'ACTUAL_INVOICED' | 'ACTUAL_ACCRUED' | 'ESTIMATED';
  origin: 'MANUAL_CSV' | 'API_INGEST';
  rowHash: string; // sha256 of the normalized business fields: re-importing the same file never doubles cost
}

/** Live ingestion status. Evidence label BLOCKED_EXTERNAL: nothing below may be used until the founder grants read-only billing access. */
export const LIVE_INGESTION = {
  status: 'BLOCKED_EXTERNAL',
  reason: 'No billing access exists for AWS or Huawei Cloud; none was requested or used.',
  aws: {
    needed: 'A read-only IAM role in the management (payer) account, assumable by the platform with no write actions, secret by reference.',
    iamActions: ['ce:GetCostAndUsage', 'ce:GetCostForecast', 'ce:GetDimensionValues', 'ce:GetTags', 'ce:GetCostCategories', 'cur:DescribeReportDefinitions', 's3:ListBucket (CUR bucket only)', 's3:GetObject (CUR bucket only)'],
    note: 'Cost Explorer needs the cost allocation tags (product, environment) activated in Billing; untagged spend arrives as UNTAGGED and is allocated, not guessed.',
  },
  huawei: {
    needed: 'A read-only IAM user or agency in the Huawei Cloud account holding the Billing Center (BSS) query permissions only, plus the cost-tag activation.',
    iamActions: ['UNVERIFIED: exact BSS read-only action names must be confirmed in the Huawei IAM console before the request is made'],
  },
} as const;

export type ImportIssue = { line: number; code: string; detail?: string };
export interface ImportResult {
  records: NormalizedCostRecord[];
  issues: ImportIssue[];
  duplicatesSkipped: number;
  fileSha256: string;
}

const HEADER = ['cloud', 'billing_account', 'service', 'environment', 'product', 'period', 'currency', 'amount', 'charge_type', 'source_class'] as const;
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const CHARGE_TYPES = new Set(['USAGE', 'FEE', 'CREDIT', 'TAX', 'OTHER']);
const SOURCE_CLASSES = new Set(['ACTUAL_INVOICED', 'ACTUAL_ACCRUED', 'ESTIMATED']);

/** Decimal string to minor units with no floats. Rejects more fraction digits than the currency allows (no silent rounding of money). */
export function parseDecimalToMinor(text: string, currency: string): bigint | null {
  const exp = CURRENCY_EXPONENT[currency];
  if (exp === undefined) return null;
  const m = /^(-)?(\d{1,15})(?:\.(\d+))?$/.exec(text.trim());
  if (!m) return null;
  const frac = m[3] ?? '';
  if (frac.length > exp) return null;
  const v = BigInt(m[2] + frac.padEnd(exp, '0'));
  return m[1] ? -v : v;
}

/** Minimal RFC 4180 line splitter (quotes, doubled quotes). Newlines inside quoted fields are not supported and are rejected as malformed. */
function splitCsvLine(line: string): string[] | null {
  const out: string[] = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  if (q) return null;
  out.push(cur);
  return out;
}

export function importCostCsv(csv: string, opts: { maxRows?: number } = {}): ImportResult {
  const maxRows = opts.maxRows ?? 5000;
  const fileSha256 = createHash('sha256').update(csv).digest('hex');
  const lines = csv.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim() !== '');
  const issues: ImportIssue[] = [];
  const records: NormalizedCostRecord[] = [];
  const seen = new Set<string>();
  let duplicatesSkipped = 0;
  if (lines.length === 0) return { records, issues: [{ line: 0, code: 'EMPTY_FILE' }], duplicatesSkipped, fileSha256 };
  const head = splitCsvLine(lines[0])?.map((h) => h.trim().toLowerCase());
  if (!head || head.join(',') !== HEADER.join(',')) return { records, issues: [{ line: 1, code: 'HEADER_MISMATCH', detail: HEADER.join(',') }], duplicatesSkipped, fileSha256 };
  if (lines.length - 1 > maxRows) return { records, issues: [{ line: 0, code: 'TOO_MANY_ROWS', detail: String(maxRows) }], duplicatesSkipped, fileSha256 };
  for (let i = 1; i < lines.length; i++) {
    const n = i + 1;
    const f = splitCsvLine(lines[i]);
    if (!f || f.length !== HEADER.length) { issues.push({ line: n, code: 'MALFORMED_ROW' }); continue; }
    const [cloud, acct, service, env, product, period, currency, amount, chargeType, sourceClass] = f.map((x) => x.trim());
    const cl = cloud.toUpperCase(); const cur = currency.toUpperCase(); const ct = chargeType.toUpperCase(); const sc = sourceClass.toUpperCase();
    const bad = (code: string): void => { issues.push({ line: n, code }); };
    if (!(CLOUDS as readonly string[]).includes(cl)) { bad('CLOUD_INVALID'); continue; }
    if (!acct || !service) { bad('ACCOUNT_OR_SERVICE_MISSING'); continue; }
    if (!PERIOD_RE.test(period)) { bad('PERIOD_INVALID'); continue; }
    if (!(cur in CURRENCY_EXPONENT)) { bad('CURRENCY_INVALID'); continue; }
    if (!CHARGE_TYPES.has(ct)) { bad('CHARGE_TYPE_INVALID'); continue; }
    if (!SOURCE_CLASSES.has(sc)) { bad('SOURCE_CLASS_INVALID'); continue; }
    const minor = parseDecimalToMinor(amount, cur);
    if (minor === null) { bad('AMOUNT_INVALID'); continue; }
    const prod = product === '' || product.toUpperCase() === 'UNTAGGED' ? null : product.toLowerCase();
    const environment = env === '' ? 'UNTAGGED' : env.toLowerCase();
    const rowHash = createHash('sha256').update([cl, acct, service, environment, prod ?? '', period, cur, minor.toString(), ct].join('|')).digest('hex');
    if (seen.has(rowHash)) { duplicatesSkipped++; continue; }
    seen.add(rowHash);
    records.push({ cloud: cl as Cloud, billingAccountRef: acct, service, environment, product: prod, period, currency: cur, amountMinor: minor.toString(), chargeType: ct as NormalizedCostRecord['chargeType'], sourceClass: sc as NormalizedCostRecord['sourceClass'], origin: 'MANUAL_CSV', rowHash });
  }
  return { records, issues, duplicatesSkipped, fileSha256 };
}

/**
 * Aggregate normalized records into cost-line drafts (one per cloud, product, environment, period, currency, source class). Credits net inside the group; tax is kept
 * out (a separate draft would be needed, tax is not a contribution cost) and reported. A negative group total is refused: record it as a dated correction instead.
 */
export function toCostLineDrafts(records: readonly NormalizedCostRecord[], owner: string, batchRef: string): { drafts: CostLineInput[]; skippedTaxMinor: Record<string, bigint>; refused: string[] } {
  const groups = new Map<string, { r: NormalizedCostRecord; total: bigint }>();
  const skippedTaxMinor: Record<string, bigint> = {};
  for (const r of records) {
    if (r.chargeType === 'TAX') { skippedTaxMinor[r.currency] = (skippedTaxMinor[r.currency] ?? 0n) + BigInt(r.amountMinor); continue; }
    const k = [r.cloud, r.product ?? '', r.environment, r.period, r.currency, r.sourceClass].join('|');
    const g = groups.get(k) ?? { r, total: 0n };
    g.total += BigInt(r.amountMinor);
    groups.set(k, g);
  }
  const drafts: CostLineInput[] = []; const refused: string[] = [];
  for (const [k, g] of [...groups.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (g.total < 0n) { refused.push(k); continue; }
    drafts.push({
      category: 'CLOUD_HOSTING', amountMinor: g.total, currency: g.r.currency, period: g.r.period, sourceClass: g.r.sourceClass, owner,
      product: g.r.product, environment: g.r.environment, vendor: g.r.cloud,
      sourceRef: `import:${batchRef}:${createHash('sha256').update(k).digest('hex').slice(0, 16)}`,
      note: `Manual CSV import ${batchRef}; cloud ${g.r.cloud}`,
    });
  }
  return { drafts, skippedTaxMinor, refused };
}
