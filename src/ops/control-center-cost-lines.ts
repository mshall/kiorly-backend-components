/**
 * Control Center manual cost lines (strategic slice 2). Pure rules: validation, maker-checker state machine, immutability, corrections, authorization.
 * Persistence is in control-center-cost-lines.service.ts (not wired; see the PR note). No new ledger: these lines are management-accounting inputs
 * labelled by source class, never postings. Individual compensation data is refused by construction (no payroll category, free text screened).
 */
import { createHash } from 'node:crypto';
import { canFinance } from '../auth/auth-public';

export const COST_SOURCE_CLASSES = ['ACTUAL_INVOICED', 'ACTUAL_ACCRUED', 'ALLOCATED', 'ESTIMATED', 'FORECAST', 'UNAVAILABLE'] as const;
export type CostSourceClass = (typeof COST_SOURCE_CLASSES)[number];

/** Which section of the contribution waterfall a category sits in. There is deliberately no payroll or per-person category. */
export const COST_CATEGORIES = {
  CLOUD_HOSTING: 'DIRECT',
  CLOUD_DATA: 'DIRECT',
  PSP_FEES: 'DIRECT',
  MESSAGING_COMMS: 'DIRECT',
  THIRD_PARTY_SERVICES: 'DIRECT',
  SUPPORT_TOOLING: 'VARIABLE_OPEX',
  SOFTWARE_LICENCES: 'VARIABLE_OPEX',
  OTHER_VARIABLE: 'VARIABLE_OPEX',
  ACQUISITION_PAID: 'ACQUISITION',
  ACQUISITION_OTHER: 'ACQUISITION',
} as const;
export type CostCategory = keyof typeof COST_CATEGORIES;
export type CostSection = (typeof COST_CATEGORIES)[CostCategory];

export const COST_STATUSES = ['PENDING_CHECK', 'APPROVED', 'REJECTED'] as const;
export type CostStatus = (typeof COST_STATUSES)[number];

export const CURRENCY_EXPONENT: Readonly<Record<string, number>> = { EGP: 2, USD: 2, EUR: 2, SAR: 2, AED: 2, GBP: 2 };

/** Free text that signals individual compensation data. Refused, not redacted. */
const COMPENSATION_RE = /\b(salar(y|ies)|payroll|wages?|bonus(es)?|stipend|compensation|take[- ]home|ctc|pay ?slip|commission payout|per[- ]person pay)\b/i;
const PHI_OR_PERSON_KEYS = ['employeeRef', 'employeeId', 'staffId', 'person', 'userId', 'patientId', 'nationalId'];

export interface CostLineInput {
  category: string;
  amountMinor?: bigint | null; // null only for UNAVAILABLE
  currency: string;
  period: string; // YYYY-MM, calendar month, Africa/Cairo
  sourceClass: string;
  owner: string; // accountable internal owner (principal sub), not a payee
  market?: string; // default EG
  product?: string | null; // null = shared (goes to allocation)
  environment?: string | null;
  vendor?: string | null;
  sourceRef?: string | null; // invoice or import row reference; de-duplication key
  note?: string | null;
  supersedesId?: string | null; // a correction is a new dated entry pointing at the line it corrects
  [extra: string]: unknown;
}

export type ValidatedCostLine = {
  category: CostCategory; section: CostSection; amountMinor: bigint | null; currency: string; period: string; sourceClass: CostSourceClass;
  owner: string; market: string; product: string | null; environment: string | null; vendor: string | null; sourceRef: string | null; note: string; supersedesId: string | null;
};
export type Validation = { ok: true; value: ValidatedCostLine } | { ok: false; errors: string[] };

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_MINOR = 10n ** 15n;
const clean = (s: unknown, max: number): string | null => (typeof s === 'string' && s.trim() ? s.trim().slice(0, max) : null);

export function validateCostLine(i: CostLineInput): Validation {
  const errors: string[] = [];
  for (const k of PHI_OR_PERSON_KEYS) if (k in i) errors.push(`FIELD_NOT_ALLOWED:${k}`);
  const category = i.category as CostCategory;
  if (!(category in COST_CATEGORIES)) errors.push('CATEGORY_INVALID');
  if (!COST_SOURCE_CLASSES.includes(i.sourceClass as CostSourceClass)) errors.push('SOURCE_CLASS_INVALID');
  if (typeof i.currency !== 'string' || !(i.currency in CURRENCY_EXPONENT)) errors.push('CURRENCY_INVALID');
  if (typeof i.period !== 'string' || !PERIOD_RE.test(i.period)) errors.push('PERIOD_INVALID');
  const owner = clean(i.owner, 120);
  if (!owner) errors.push('OWNER_REQUIRED');
  if (i.sourceClass === 'UNAVAILABLE') {
    if (i.amountMinor != null) errors.push('UNAVAILABLE_MUST_HAVE_NO_AMOUNT');
  } else if (typeof i.amountMinor !== 'bigint') errors.push('AMOUNT_REQUIRED');
  else if (i.amountMinor < 0n || i.amountMinor > MAX_MINOR) errors.push('AMOUNT_OUT_OF_RANGE');
  const note = clean(i.note, 500) ?? '';
  for (const [name, text] of [['note', note], ['vendor', clean(i.vendor, 120) ?? ''], ['sourceRef', clean(i.sourceRef, 120) ?? '']] as const) {
    if (COMPENSATION_RE.test(text)) errors.push(`COMPENSATION_DATA_REFUSED:${name}`);
  }
  if (i.sourceClass === 'ACTUAL_INVOICED' && !clean(i.sourceRef, 120)) errors.push('INVOICE_REFERENCE_REQUIRED');
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    value: {
      category, section: COST_CATEGORIES[category], amountMinor: i.sourceClass === 'UNAVAILABLE' ? null : (i.amountMinor as bigint),
      currency: i.currency, period: i.period, sourceClass: i.sourceClass as CostSourceClass, owner: owner as string,
      market: clean(i.market, 8)?.toUpperCase() ?? 'EG', product: clean(i.product, 40), environment: clean(i.environment, 40), vendor: clean(i.vendor, 120),
      sourceRef: clean(i.sourceRef, 120), note, supersedesId: clean(i.supersedesId, 64),
    },
  };
}

/** Stable content hash stored at approval so later tampering is detectable. */
export function costLineHash(v: ValidatedCostLine): string {
  return createHash('sha256').update(JSON.stringify([v.category, v.amountMinor?.toString() ?? null, v.currency, v.period, v.sourceClass, v.owner, v.market, v.product, v.environment, v.vendor, v.sourceRef, v.supersedesId])).digest('hex');
}

// ---------- authorization (finance scope; deny by default) ----------

export type CostAction = 'read' | 'submit' | 'approve' | 'correct';
/** All cost-line actions sit under GLOBAL_FINANCIAL_GOVERNANCE (platform-wide money). Read needs read; every write needs write. A role with only a product scope is denied. */
export function costLineAccess(roles: readonly string[], action: CostAction): boolean {
  return canFinance(roles, 'GLOBAL_FINANCIAL_GOVERNANCE', action === 'read' ? 'read' : 'write');
}

export type Denial = { ok: false; code: 'FORBIDDEN_FINANCE_SCOPE' | 'SELF_APPROVAL' | 'NOT_PENDING' | 'IMMUTABLE' | 'REASON_REQUIRED' | 'SUPERSEDE_TARGET_NOT_APPROVED' };

export interface CostLineRow { id: string; status: CostStatus; makerSub: string; checkerSub?: string | null; }

/** Independent checker rule: write scope, a different principal than the maker, and only from PENDING_CHECK. */
export function decide(row: CostLineRow, actor: { sub: string; roles: readonly string[] }, decision: 'APPROVE' | 'REJECT', reason?: string): { ok: true; status: CostStatus } | Denial {
  if (!costLineAccess(actor.roles, 'approve')) return { ok: false, code: 'FORBIDDEN_FINANCE_SCOPE' };
  if (row.status === 'APPROVED' || row.status === 'REJECTED') return { ok: false, code: row.status === 'APPROVED' ? 'IMMUTABLE' : 'NOT_PENDING' };
  if (actor.sub === row.makerSub) return { ok: false, code: 'SELF_APPROVAL' };
  if (decision === 'REJECT' && !clean(reason, 500)) return { ok: false, code: 'REASON_REQUIRED' };
  return { ok: true, status: decision === 'APPROVE' ? 'APPROVED' : 'REJECTED' };
}

/** Approved lines never change. Any edit attempt is refused; the only way to change a figure is a new entry that supersedes it. */
export function canEdit(row: Pick<CostLineRow, 'status'>): { ok: true } | Denial {
  return row.status === 'PENDING_CHECK' ? { ok: true } : { ok: false, code: 'IMMUTABLE' };
}

/** A correction must target an APPROVED line and is itself a new line that needs its own independent approval. */
export function canCorrect(target: Pick<CostLineRow, 'status'>, actor: { roles: readonly string[] }): { ok: true } | Denial {
  if (!costLineAccess(actor.roles, 'correct')) return { ok: false, code: 'FORBIDDEN_FINANCE_SCOPE' };
  return target.status === 'APPROVED' ? { ok: true } : { ok: false, code: 'SUPERSEDE_TARGET_NOT_APPROVED' };
}

/**
 * Lines that count: APPROVED, not superseded by another APPROVED line, and de-duplicated by (sourceRef, category, currency, period).
 * A superseding line replaces its target in full (it states the corrected amount, not a delta). Duplicates beyond the first approved are reported, not counted.
 */
export interface CountableLine extends ValidatedCostLine { id: string; status: CostStatus; approvedAt: string }
export function effectiveLines(lines: readonly CountableLine[]): { counted: CountableLine[]; superseded: string[]; duplicates: string[] } {
  const approved = lines.filter((l) => l.status === 'APPROVED').sort((a, b) => (a.approvedAt < b.approvedAt ? -1 : a.approvedAt > b.approvedAt ? 1 : a.id < b.id ? -1 : 1));
  const supersededIds = new Set(approved.map((l) => l.supersedesId).filter((x): x is string => !!x));
  const counted: CountableLine[] = []; const superseded: string[] = []; const duplicates: string[] = [];
  const seen = new Set<string>();
  for (const l of approved) {
    if (supersededIds.has(l.id)) { superseded.push(l.id); continue; }
    if (l.sourceRef) {
      const k = [l.sourceRef, l.category, l.currency, l.period].join('|');
      if (seen.has(k) && !l.supersedesId) { duplicates.push(l.id); continue; }
      seen.add(k);
    }
    counted.push(l);
  }
  return { counted, superseded, duplicates };
}
