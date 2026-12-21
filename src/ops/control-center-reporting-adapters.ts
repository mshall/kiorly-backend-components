/**
 * Reporting domain adapters (CLOSE-025). Maps each catalogue domain to an existing SoR adapter.
 * Callers must distinguish zero rows from missing adapters, auth denial, and hard failures — never invent zeros.
 */
import type { ReportDomain } from './control-center-reporting';

export type ReportSourceOutcome = 'OK' | 'ZERO' | 'UNAVAILABLE' | 'UNAUTHORIZED' | 'FAILED';

export type ReportDomainLoadResult = {
  outcome: ReportSourceOutcome;
  rows: Record<string, unknown>[];
  detail?: string;
};

const EXEC_DOMAINS: ReadonlySet<ReportDomain> = new Set([
  'executive',
  'marketplace',
  'business',
  'country',
  'vertical',
]);
const CS_DOMAINS: ReadonlySet<ReportDomain> = new Set(['cs', 'adoption', 'retention']);

export function reportDomainAdapterKind(
  domain: ReportDomain,
): 'executive' | 'customer_success' | 'none' {
  if (EXEC_DOMAINS.has(domain)) return 'executive';
  if (CS_DOMAINS.has(domain)) return 'customer_success';
  return 'none';
}

export function classifyReportLoad(input: {
  domain: ReportDomain;
  rows: Record<string, unknown>[];
  adapterPresent: boolean;
  authDenied?: boolean;
  error?: unknown;
}): ReportDomainLoadResult {
  if (input.authDenied) {
    return { outcome: 'UNAUTHORIZED', rows: [], detail: 'assignment_or_role' };
  }
  if (input.error) {
    const msg = (input.error as Error)?.message ?? String(input.error);
    return { outcome: 'FAILED', rows: [], detail: msg.slice(0, 160) };
  }
  if (!input.adapterPresent) {
    return { outcome: 'UNAVAILABLE', rows: [], detail: `no_adapter:${input.domain}` };
  }
  if (!input.rows.length) return { outcome: 'ZERO', rows: [] };
  return { outcome: 'OK', rows: input.rows };
}