import { describe, expect, it, beforeEach } from '@jest/globals';
import type { RoleAssignment } from '../auth/assignments-public';
import {
  REPORT_DOMAINS,
  REPORT_DOMAIN_CATALOGUE,
  catalogueForPrincipal,
  nextRunAt,
  parseReportFilters,
  parseSavedView,
  parseSchedule,
  filterReportRowsToMarkets,
  reportDomainOf,
  reportGovernorMayRevoke,
  reportMarketsToQuery,
  reportingDenial,
  reportingEnabled,
  reportingOwnsExportDomain,
  revalidateReportAuth,
  scheduleIdsOwnedBy,
  shouldDiscloseScheduled,
} from './control-center-reporting';
import {
  CONTROL_CENTER_EXPORT_RETENTION_HOURS,
  assertNoClinicalColumns,
  authorizeExportDownload,
  buildSecureExportRow,
  csvCell,
  planApproveExport,
  planExportRequest,
  planRevokeExport,
  renderAggregateCsv,
  sealGeneratedExport,
  toCsv,
} from './control-center-secure-export';
import {
  clearExportArtifactsForTests,
  getExportArtifact,
  revokeExportArtifact,
  revokeExportArtifactsForActor,
  verifyExportDownloadToken,
} from './control-center-export-ttl';

const owner: RoleAssignment = {
  role: 'platform_owner',
  productScope: 'global',
  countries: ['*'],
  verticals: ['*'],
  status: 'ACTIVE',
  source: 'claim',
};

describe('ENT-03 Unified Reporting Center', () => {
  it('documents all required domains and clinicalForbidden on every row', () => {
    expect(REPORT_DOMAINS).toEqual([
      'executive',
      'marketplace',
      'business',
      'finance',
      'subscription',
      'cs',
      'provider_registry',
      'adoption',
      'retention',
      'marketing',
      'support',
      'compliance',
      'ops',
      'identity_security',
      'audit',
      'country',
      'vertical',
    ]);
    expect(REPORT_DOMAIN_CATALOGUE).toHaveLength(REPORT_DOMAINS.length);
    for (const d of REPORT_DOMAIN_CATALOGUE) {
      expect(d.clinicalForbidden).toBe(true);
      expect(d.sourcePath.length).toBeGreaterThan(0);
      expect(d.columns.length).toBeGreaterThan(0);
      expect(d.descriptionEn.length).toBeGreaterThan(0);
      expect(d.descriptionAr.length).toBeGreaterThan(0);
    }
  });

  it('R11-02: one assignment must authorize the report domain and its markets', () => {
    const env = { CONTROL_CENTER_REPORTING_ENABLED: 'true', CONTROL_CENTER_MARKETS: 'EG,SA' };
    const financeEg: RoleAssignment = {
      role: 'kiorly_finance',
      productScope: 'business',
      countries: ['EG'],
      verticals: ['*'],
      status: 'ACTIVE',
      source: 'claim',
    };
    const supportSa: RoleAssignment = {
      role: 'kiorly_support',
      productScope: 'business',
      countries: ['SA'],
      verticals: ['*'],
      status: 'ACTIVE',
      source: 'claim',
    };
    const principal = { sub: 'mix', roles: ['kiorly_finance', 'kiorly_support'], assignments: [financeEg, supportSa] };
    expect(revalidateReportAuth(principal, 'subscription', { env, market: 'EG' })).toMatchObject({ ok: true, markets: ['EG'] });
    expect(revalidateReportAuth(principal, 'subscription', { env, market: 'SA' })).toMatchObject({
      ok: false,
      code: 'FORBIDDEN_COUNTRY',
    });
    expect(revalidateReportAuth(principal, 'subscription', { env })).toMatchObject({ ok: true, markets: ['EG'], canExport: true });
    expect(revalidateReportAuth(principal, 'cs', { env, needExport: true })).toMatchObject({ ok: false, code: 'FORBIDDEN_ROLE' });
    const opsEg: RoleAssignment = { ...financeEg, role: 'kiorly_ops' };
    expect(revalidateReportAuth({ sub: 'ops', roles: ['kiorly_ops'], assignments: [opsEg] }, 'cs', { env, market: 'EG' })).toMatchObject({
      ok: true,
      markets: ['EG'],
      canExport: false,
    });
    expect(
      revalidateReportAuth({ sub: 'ops', roles: ['kiorly_ops'], assignments: [opsEg] }, 'cs', { env, market: 'EG', needExport: true }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN_ROLE' });
    expect(reportGovernorMayRevoke(principal, 'subscription', 'SA')).toBe(false);
    const ownerSa: RoleAssignment = { ...owner, countries: ['SA'] };
    expect(reportGovernorMayRevoke({ sub: 'gov', roles: ['platform_owner'], assignments: [ownerSa] }, 'subscription', 'SA')).toBe(true);
  });

  it('R11-02: omitted market queries every authorized market and never defaults to EG', () => {
    expect(reportMarketsToQuery(['AE', 'SA'])).toEqual(['AE', 'SA']);
    expect(reportMarketsToQuery(['AE', 'SA'], 'EG')).toEqual([]);
    expect(reportMarketsToQuery([], null)).toEqual([]);
    expect(reportMarketsToQuery(['AE'], 'ae')).toEqual(['AE']);
    const kept = filterReportRowsToMarkets(
      [{ market: 'AE', orgRef: 'a' }, { market: 'EG', orgRef: 'b' }, { market: null, orgRef: 'c' }],
      ['AE'],
    );
    expect(kept).toEqual([{ market: 'AE', orgRef: 'a' }]);
  });
  it('flag is OFF by default', () => {
    expect(reportingEnabled({})).toBe(false);
    expect(reportingDenial({})).toMatchObject({ code: 'FEATURE_DISABLED', key: 'CONTROL_CENTER_REPORTING_ENABLED' });
    expect(reportingEnabled({ CONTROL_CENTER_REPORTING_ENABLED: 'true' })).toBe(true);
  });

  it('revalidateReportAuth denies when feature off, role missing, assignment revoked, or offboarded', () => {
    const env = { CONTROL_CENTER_REPORTING_ENABLED: 'true' };
    expect(revalidateReportAuth({ sub: 'a', roles: ['platform_owner'] }, 'executive', { env }).ok).toBe(true);
    expect(revalidateReportAuth({ sub: 'a', roles: ['support'] }, 'finance', { env })).toMatchObject({
      ok: false,
      code: 'FORBIDDEN_ROLE',
    });
    const revoked: RoleAssignment = { ...owner, status: 'REVOKED' };
    expect(
      revalidateReportAuth({ sub: 'a', roles: ['platform_owner'], assignments: [revoked] }, 'executive', {
        env,
        requireEffectiveAssignment: true,
      }),
    ).toMatchObject({ ok: false, code: 'ASSIGNMENT_REVOKED' });
    expect(
      revalidateReportAuth({ sub: 'a', roles: ['platform_owner'] }, 'executive', { env, offboarded: true }),
    ).toMatchObject({ ok: false, code: 'OFFBOARDED' });
  });

  it('scheduled disclosure stops after assignment revoke', () => {
    const env = { CONTROL_CENTER_REPORTING_ENABLED: 'true' };
    const ok = shouldDiscloseScheduled(
      { sub: 'a', roles: ['platform_owner'], assignments: [owner] },
      'executive',
      { env },
    );
    expect(ok.disclose).toBe(true);
    const stop = shouldDiscloseScheduled(
      { sub: 'a', roles: ['platform_owner'], assignments: [{ ...owner, status: 'REVOKED' }] },
      'executive',
      { env },
    );
    expect(stop.disclose).toBe(false);
    if (!stop.disclose) expect(stop.reason.code).toBe('ASSIGNMENT_REVOKED');
  });

  it('catalogue filters by principal roles', () => {
    const env = { CONTROL_CENTER_REPORTING_ENABLED: 'true' };
    // catalogueForPrincipal calls revalidate which checks the flag via process.env — override via reportingEnabled path
    const prev = process.env.CONTROL_CENTER_REPORTING_ENABLED;
    process.env.CONTROL_CENTER_REPORTING_ENABLED = 'true';
    try {
      const all = catalogueForPrincipal({ sub: 'a', roles: ['platform_owner'] });
      expect(all.length).toBe(REPORT_DOMAINS.length);
      const support = catalogueForPrincipal({ sub: 'a', roles: ['support'] });
      expect(support.map((d) => d.domain)).toEqual(expect.arrayContaining(['support', 'executive']));
      expect(support.map((d) => d.domain)).not.toEqual(expect.arrayContaining(['finance']));
    } finally {
      if (prev === undefined) delete process.env.CONTROL_CENTER_REPORTING_ENABLED;
      else process.env.CONTROL_CENTER_REPORTING_ENABLED = prev;
    }
    void env;
  });

  it('parseReportFilters / saved view / schedule validate inputs', () => {
    expect(parseReportFilters({ domain: 'nope' })).toMatchObject({ code: 'DOMAIN_UNKNOWN' });
    const f = parseReportFilters({ domain: 'executive', market: 'eg', groupBy: 'market' });
    expect(f).toMatchObject({ domain: 'executive', market: 'EG', groupBy: 'market' });
    const domain = reportDomainOf('executive')!;
    expect(parseSavedView({ name: 'x' }, domain)).toMatchObject({ code: 'NAME_REQUIRED' });
    expect(parseSavedView({ name: 'Exec EG', columns: ['key', 'value'] }, domain)).toMatchObject({
      name: 'Exec EG',
      domain: 'executive',
    });
    expect(parseSchedule({ cron: 'hourly' }, domain)).toMatchObject({ code: 'CRON_UNKNOWN' });
    expect(parseSchedule({ cron: 'daily', columns: ['key'] }, domain)).toMatchObject({ cron: 'daily' });
  });

  it('nextRunAt advances daily/weekly/monthly', () => {
    const from = new Date('2026-12-14T10:00:00.000Z');
    expect(nextRunAt('daily', from).toISOString()).toBe('2026-12-15T06:00:00.000Z');
    expect(nextRunAt('monthly', from).getUTCDate()).toBe(1);
  });

  it('scheduleIdsOwnedBy selects non-revoked owner rows', () => {
    expect(
      scheduleIdsOwnedBy('a', [
        { id: '1', ownerSub: 'a', status: 'ACTIVE' },
        { id: '2', ownerSub: 'a', status: 'REVOKED' },
        { id: '3', ownerSub: 'b', status: 'ACTIVE' },
      ]),
    ).toEqual(['1']);
  });
});

describe('ENT-04 Secure Export framework', () => {
  beforeEach(() => clearExportArtifactsForTests());

  it('csvCell neutralises formula injection', () => {
    expect(csvCell('=HYPERLINK("x")')).toContain("'=HYPERLINK");
    expect(toCsv(['a'], [['=1+1'], ['ok']])).toContain("'=1+1");
  });

  it('planExportRequest requires feature flag, export role, and denies clinical columns', () => {
    expect(planExportRequest({ sub: 'a', roles: ['platform_owner'] }, { domain: 'executive' })).toMatchObject({
      code: 'FEATURE_DISABLED',
    });
    const prev = process.env.CONTROL_CENTER_REPORTING_ENABLED;
    process.env.CONTROL_CENTER_REPORTING_ENABLED = 'true';
    try {
      const ok = planExportRequest({ sub: 'a', roles: ['platform_owner'] }, { domain: 'executive', columns: ['key'] });
      expect(ok).toMatchObject({ ok: true, status: 'QUEUED' });
      const needsApproval = planExportRequest({ sub: 'a', roles: ['platform_owner'] }, { domain: 'finance' });
      expect(needsApproval).toMatchObject({ ok: true, status: 'PENDING_APPROVAL', requiresApproval: true });
      expect(assertNoClinicalColumns(['diagnosis'])).toMatchObject({ code: 'FORBIDDEN_CLINICAL_DATA' });
    } finally {
      if (prev === undefined) delete process.env.CONTROL_CENTER_REPORTING_ENABLED;
      else process.env.CONTROL_CENTER_REPORTING_ENABLED = prev;
    }
  });

  it('approval refuses self-approve; revoke drops artifact; download revalidates', async () => {
    const prev = process.env.CONTROL_CENTER_REPORTING_ENABLED;
    process.env.CONTROL_CENTER_REPORTING_ENABLED = 'true';
    try {
      const planned = planExportRequest({ sub: 'a', roles: ['platform_owner'] }, { domain: 'audit' });
      expect(planned).toMatchObject({ ok: true, status: 'PENDING_APPROVAL' });
      if (!('ok' in planned) || !planned.ok) return;
      const row = buildSecureExportRow(planned, 'a');
      expect(planApproveExport(row, 'a')).toMatchObject({ code: 'SELF_APPROVAL' });
      const approved = planApproveExport(row, 'b');
      expect(approved).toMatchObject({ patch: { status: 'QUEUED', approverSub: 'b' } });

      const sealed = await sealGeneratedExport({ ...row, status: 'QUEUED' }, toCsv(['key'], [['v']]), { rows: 1, truncated: false });
      expect((await getExportArtifact(sealed.artifact.id))?.rows).toBe(1);
      expect(CONTROL_CENTER_EXPORT_RETENTION_HOURS).toBe(24);

      const ready = { ...row, ...sealed.patch, status: 'READY' as const, artifactId: sealed.artifact.id };
      const dl = await authorizeExportDownload(
        { sub: 'a', roles: ['platform_owner'] },
        ready,
        sealed.token,
        { verifyToken: verifyExportDownloadToken },
      );
      expect(dl.ok).toBe(true);

      const scoped = {
        ...ready,
        domain: 'provider_registry' as const,
        resourceScope: { product: 'business', organizations: ['org_a'], tenants: ['org_a'] },
        filters: { ...ready.filters, domain: 'provider_registry' as const },
      };
      const stillInScope = await authorizeExportDownload(
        { sub: 'a', roles: ['platform_owner'] },
        scoped,
        sealed.token,
        { verifyToken: verifyExportDownloadToken, currentOrganizations: ['org_a'], currentTenants: ['org_a'] },
      );
      expect(stillInScope.ok).toBe(true);
      const reduced = await authorizeExportDownload(
        { sub: 'a', roles: ['platform_owner'] },
        scoped,
        sealed.token,
        { verifyToken: verifyExportDownloadToken, currentOrganizations: ['org_b'], currentTenants: ['org_b'] },
      );
      expect(reduced).toMatchObject({ ok: false, code: 'FORBIDDEN_SCOPE' });

      const revoked = planRevokeExport(ready, 'a', 'left company');
      expect(revoked).toMatchObject({ artifactId: sealed.artifact.id });
      if ('artifactId' in revoked) await revokeExportArtifact(revoked.artifactId!);
      expect(await getExportArtifact(sealed.artifact.id)).toBeNull();

      const afterRevoke = await authorizeExportDownload(
        { sub: 'a', roles: ['platform_owner'] },
        { ...ready, status: 'REVOKED', revokedAt: new Date() },
        sealed.token,
        { verifyToken: verifyExportDownloadToken },
      );
      expect(afterRevoke).toMatchObject({ ok: false, code: 'EXPORT_REVOKED' });
    } finally {
      if (prev === undefined) delete process.env.CONTROL_CENTER_REPORTING_ENABLED;
      else process.env.CONTROL_CENTER_REPORTING_ENABLED = prev;
    }
  });

  it('R11-18: provider_registry is a dedicated export domain (not cs)', () => {
    const prev = process.env.CONTROL_CENTER_REPORTING_ENABLED;
    process.env.CONTROL_CENTER_REPORTING_ENABLED = 'true';
    try {
      expect(reportDomainOf('provider_registry')?.exportRoles).toEqual(expect.arrayContaining(['kiorly_admin', 'business_super_admin']));
      expect(reportDomainOf('provider_registry')?.columns).not.toEqual(expect.arrayContaining(['phone', 'email', 'amountMinor']));
      const csSeat = planExportRequest({ sub: 'a', roles: ['kiorly_ops'] }, { domain: 'provider_registry' });
      expect(csSeat).toMatchObject({ code: 'FORBIDDEN_ROLE' });
      const ok = planExportRequest({ sub: 'a', roles: ['kiorly_admin'] }, { domain: 'provider_registry', columns: ['orgRef', 'market'] });
      expect(ok).toMatchObject({ ok: true, status: 'QUEUED' });
      if ('ok' in ok && ok.ok) expect(ok.input.domain).toBe('provider_registry');
      expect(reportingOwnsExportDomain('provider_registry')).toBe(false);
      expect(reportingOwnsExportDomain('cs')).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.CONTROL_CENTER_REPORTING_ENABLED;
      else process.env.CONTROL_CENTER_REPORTING_ENABLED = prev;
    }
  });

  it('revokeExportArtifactsForActor clears all of an actor (offboard)', async () => {
    const prev = process.env.CONTROL_CENTER_REPORTING_ENABLED;
    process.env.CONTROL_CENTER_REPORTING_ENABLED = 'true';
    try {
      const planned = planExportRequest({ sub: 'gone', roles: ['platform_owner'] }, { domain: 'executive' });
      if (!('ok' in planned) || !planned.ok) return;
      const row = buildSecureExportRow(planned, 'gone');
      const sealed = await sealGeneratedExport(row, renderAggregateCsv(['key'], [{ key: '1' }]).csv, { rows: 1, truncated: false });
      expect(await revokeExportArtifactsForActor('gone')).toBeGreaterThanOrEqual(1);
      expect(await getExportArtifact(sealed.artifact.id)).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.CONTROL_CENTER_REPORTING_ENABLED;
      else process.env.CONTROL_CENTER_REPORTING_ENABLED = prev;
    }
  });
});
