import { describe, expect, it } from '@jest/globals';
import {
  builtVsUnavailableSummary, comparisonPeriods, execIntelligenceEnabled, executiveMetricDefinitions,
  previousEqualWindow, trendOf, unavailableFin02Kpis, EXEC_INTELLIGENCE_ENV, EXEC_TREND_KEYS,
} from './executive-intelligence';

describe('executive-intelligence (FIN-02)', () => {
  it('kill-switch defaults OFF (safe)', () => {
    expect(execIntelligenceEnabled({})).toBe(false);
    expect(execIntelligenceEnabled({ [EXEC_INTELLIGENCE_ENV]: 'true' })).toBe(true);
    expect(execIntelligenceEnabled({ [EXEC_INTELLIGENCE_ENV]: '1' })).toBe(true);
    expect(execIntelligenceEnabled({ [EXEC_INTELLIGENCE_ENV]: 'false' })).toBe(false);
  });

  it('catalog documents formula/SoT/currency/period/TZ/freshness/scope/limitations for every KPI', () => {
    const defs = executiveMetricDefinitions();
    expect(defs.length).toBeGreaterThan(30);
    for (const d of defs) {
      expect(d.key).toBeTruthy();
      expect(d.formula.length).toBeGreaterThan(8);
      expect(d.sourceOfTruth.length).toBeGreaterThan(3);
      expect(d.currency).toBeTruthy();
      expect(['window', 'point_in_time', 'snapshot']).toContain(d.period);
      expect(d.timeZone).toBe('Africa/Cairo'); // EXEC_INTELLIGENCE_TZ
      expect(['request_time', 'unavailable']).toContain(d.freshness);
      expect(d.scope.length).toBeGreaterThan(2);
      expect(d.limitations.length).toBeGreaterThan(5);
      expect(['BUILT', 'UNAVAILABLE']).toContain(d.evidence);
    }
  });

  it('GMV / estimated MRR / movement / ARPC / margin / CAC / LTV honesty labels', () => {
    const by = Object.fromEntries(executiveMetricDefinitions().map((d) => [d.key, d]));
    expect(by['marketplace.gmvMinor'].evidence).toBe('BUILT');
    expect(by['marketplace.gmvMinor'].limitations).toMatch(/NOT Kiorly revenue/i);
    expect(by['subscription.mrrMinor'].revenueKind).toBe('contracted_estimated');
    // CLOSE-018: authoritative MRR / ARR / ARPC / paid counts come from signed product billing reads.
    expect(by['subscription.mrrRecognizedMinor'].evidence).toBe('BUILT');
    expect(by['subscription.mrrContractedAuthoritativeMinor'].revenueKind).toBe('contracted_authoritative');
    expect(by['subscription.mrrContractedAuthoritativeMinor'].limitations).toMatch(/Dental/);
    expect(by['subscription.mrrContractedAuthoritativeMinor'].limitations).not.toMatch(/Dental excluded/);
    expect(by['subscription.mrrContractedAuthoritativeMinor'].sourceOfTruth).toMatch(/Dental/);
    expect(by['subscription.arrContractedAuthoritativeMinor'].formula).toMatch(/12 ×/);
    expect(by['subscription.mrrMinor'].limitations).toMatch(/never authoritative/);
    expect(by['subscription.nrrPct'].evidence).toBe('UNAVAILABLE');
    expect(by['financial.arpcMinor'].evidence).toBe('BUILT');
    expect(by['financial.arpcMinor'].limitations).toMatch(/never divided by LIVE connectivity/);
    expect(by['financial.marginPct'].evidence).toBe('UNAVAILABLE');
    expect(by['customer.cacMinor'].evidence).toBe('UNAVAILABLE');
    expect(by['customer.ltvMinor'].evidence).toBe('UNAVAILABLE');
    expect(by['orgs.standaloneVsConnected'].evidence).toBe('UNAVAILABLE');
  });

  it('unavailableFin02Kpis never invent zeros (null-bound reason codes)', () => {
    const keys = unavailableFin02Kpis().map((k) => k.key);
    expect(keys).toEqual(expect.arrayContaining([
      'financial.marginPct',
      'customer.cacMinor',
      'customer.ltvMinor',
      'ops.complianceExceptions',
    ]));
    // Emitted by the authoritative billing assembly (ok or unavailable) instead.
    expect(keys).not.toContain('orgs.paying');
    expect(keys).not.toContain('financial.arpcMinor');
    for (const s of unavailableFin02Kpis()) {
      expect(s.reasonCode).toMatch(/^[A-Z0-9_]+$/);
      expect(s.limitation.length).toBeGreaterThan(5);
    }
  });

  it('previousEqualWindow is contiguous and equal length', () => {
    const from = new Date('2026-12-01T00:00:00.000Z');
    const to = new Date('2026-12-14T00:00:00.000Z');
    const prev = previousEqualWindow(from, to);
    expect(prev.to.toISOString()).toBe(from.toISOString());
    expect(prev.to.getTime() - prev.from.getTime()).toBe(to.getTime() - from.getTime());
  });

  it('trendOf: unavailable when either side null; never invents deltaPct from missing previous', () => {
    expect(trendOf('k', 'marketplace', 10, null).direction).toBe('unavailable');
    expect(trendOf('k', 'marketplace', null, 10).delta).toBeNull();
    const up = trendOf('k', 'marketplace', 150, 100, { unit: 'count' });
    expect(up.direction).toBe('up');
    expect(up.delta).toBe(50);
    expect(up.deltaPct).toBe(50);
    const flat = trendOf('k', 'business', 0, 0);
    expect(flat.direction).toBe('flat');
    expect(flat.deltaPct).toBe(0);
  });

  it('builtVsUnavailableSummary exposes flag name and counts', () => {
    const s = builtVsUnavailableSummary();
    expect(s.flag).toBe(EXEC_INTELLIGENCE_ENV);
    expect(s.flagDefault).toBe('OFF');
    expect(s.builtCount + s.unavailableCount).toBe(executiveMetricDefinitions().length);
    expect(s.built).toContain('marketplace.gmvMinor');
    expect(s.unavailable).toContain('subscription.nrrPct');
  });

  it('comparisonPeriods carries Cairo TZ', () => {
    const cur = { from: new Date('2026-12-01Z'), to: new Date('2026-12-14Z') };
    const prev = previousEqualWindow(cur.from, cur.to);
    const c = comparisonPeriods('30d', cur, prev);
    expect(c.timeZone).toBe('Africa/Cairo'); // mirrors executive EXEC_TZ
    expect(c.period).toBe('30d');
  });

  it('trend key list is non-empty and stable', () => {
    expect(EXEC_TREND_KEYS.length).toBeGreaterThan(4);
    expect(EXEC_TREND_KEYS).toContain('marketplace.gmvMinor');
  });
});
