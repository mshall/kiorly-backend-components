import { describe, expect, it } from '@jest/globals';
import {
  DEPENDENCY_STATES,
  PROBE_INTERVAL_MS,
  RUNTIME_DEPENDENCIES,
  STALE_AFTER_INTERVALS,
  buildDependencyReport,
  type DependencyProbeResult,
  type DependencyReport,
} from './dependency-report';

const NOW = 1_800_000_000_000;
const result = (over: Partial<DependencyProbeResult> = {}): DependencyProbeResult => ({
  dependency: 'marketplace',
  state: 'ok',
  completeness: 'full',
  source: 'peer /health/ready',
  observedAt: NOW - 1_000,
  lastOkAt: NOW - 1_000,
  ...over,
});

describe('dependency report (design 3.3): the first user of the unknown/stale/unauthorized vocabulary', () => {
  it('pins the vocabulary and the probe constants', () => {
    expect([...RUNTIME_DEPENDENCIES]).toEqual(['marketplace', 'provider', 'pay', 'passport', 'messaging', 'control-plane', 'event-bus']);
    expect([...DEPENDENCY_STATES]).toEqual(['ok', 'degraded', 'unavailable', 'unknown', 'stale', 'unauthorized']);
    expect(PROBE_INTERVAL_MS).toBe(15_000);
    expect(STALE_AFTER_INTERVALS).toBe(3);
  });

  it('with no probe result every dependency is unknown: never a default ok', () => {
    const r = buildDependencyReport(new Map(), NOW);
    expect(r.dependencies.map((d) => d.dependency)).toEqual([...RUNTIME_DEPENDENCIES]);
    for (const d of r.dependencies) {
      expect(d.state).toBe('unknown');
      expect(d.source).toBeNull();
      expect(d.observedAt).toBeNull();
      expect(d.ageSeconds).toBeNull();
      expect(d.lastOkAt).toBeNull();
      expect(d.peerArtifact).toBeNull();
      expect(d.completeness).toBeNull();
    }
    expect(JSON.stringify(r)).not.toContain('"ok"');
  });

  it('reports a fresh ok with its age, source and peer artifact', () => {
    const r = buildDependencyReport(new Map([['marketplace', result({ peerArtifact: { role: 'marketplace', artifactId: 'abc123' } })]]), NOW);
    const d = r.dependencies.find((x) => x.dependency === 'marketplace')!;
    expect(d).toMatchObject({ state: 'ok', source: 'peer /health/ready', ageSeconds: 1, completeness: 'full', peerArtifact: { role: 'marketplace', artifactId: 'abc123' } });
    expect(d.observedAt).toBe(new Date(NOW - 1_000).toISOString());
    expect(d.lastOkAt).toBe(new Date(NOW - 1_000).toISOString());
    expect(r.dependencies.filter((x) => x.state === 'unknown')).toHaveLength(RUNTIME_DEPENDENCIES.length - 1);
  });

  it('a result older than three probe intervals is stale, and a stale ok is never shown as ok', () => {
    const edge = NOW - STALE_AFTER_INTERVALS * PROBE_INTERVAL_MS;
    const atEdge = buildDependencyReport(new Map([['pay', result({ dependency: 'pay', observedAt: edge })]]), NOW);
    expect(atEdge.dependencies.find((x) => x.dependency === 'pay')!.state).toBe('ok');
    const past = buildDependencyReport(new Map([['pay', result({ dependency: 'pay', observedAt: edge - 1, lastOkAt: edge - 1 })]]), NOW);
    const d = past.dependencies.find((x) => x.dependency === 'pay')!;
    expect(d.state).toBe('stale');
    expect(d.lastOkAt).toBe(new Date(edge - 1).toISOString());
    expect(d.ageSeconds).toBe(Math.floor((NOW - (edge - 1)) / 1000));
  });

  it('keeps unavailable, degraded and unauthorized distinguishable and keeps partial completeness', () => {
    const m = new Map<string, DependencyProbeResult>([
      ['provider', result({ dependency: 'provider', state: 'unavailable', lastOkAt: undefined })],
      ['passport', result({ dependency: 'passport', state: 'unauthorized', source: 'signed port ping' })],
      ['messaging', result({ dependency: 'messaging', state: 'degraded', completeness: 'partial' })],
    ]);
    const r = buildDependencyReport(m as never, NOW);
    const by = Object.fromEntries(r.dependencies.map((d) => [d.dependency, d]));
    expect(by.provider).toMatchObject({ state: 'unavailable', lastOkAt: null });
    expect(by.passport).toMatchObject({ state: 'unauthorized', source: 'signed port ping' });
    expect(by.messaging).toMatchObject({ state: 'degraded', completeness: 'partial' });
  });

  it('a corrupt result (unknown state, future timestamp) is shown as unknown or unavailable, never ok', () => {
    const bad = buildDependencyReport(new Map([['pay', result({ dependency: 'pay', state: 'fine' as never })]]), NOW);
    expect(bad.dependencies.find((x) => x.dependency === 'pay')!.state).toBe('unavailable');
    const future = buildDependencyReport(new Map([['pay', result({ dependency: 'pay', observedAt: NOW + 60_000 })]]), NOW);
    expect(future.dependencies.find((x) => x.dependency === 'pay')!.state).toBe('unknown');
  });

  it('ignores a result for a dependency that is not in the vocabulary', () => {
    const r = buildDependencyReport(new Map([['rogue', result({ dependency: 'rogue' as never })]]) as never, NOW);
    expect(r.dependencies).toHaveLength(RUNTIME_DEPENDENCIES.length);
    expect(JSON.stringify(r)).not.toContain('rogue');
  });

  it('truncates and filters peer artifact fields (no free text passes through)', () => {
    const r = buildDependencyReport(new Map([['marketplace', result({ peerArtifact: { role: 'x'.repeat(500), artifactId: 'ok id; drop table' } })]]), NOW);
    const p = r.dependencies.find((x) => x.dependency === 'marketplace')!.peerArtifact!;
    expect((p.role ?? '').length).toBeLessThanOrEqual(64);
    expect(p.artifactId).toBeNull();
  });

  it('finite but out-of-range timestamps never raise and never report ok (F2)', () => {
    for (const bad of [-1e20, 1e20, 8.64e15 + 1, -8.64e15 - 1]) {
      for (const field of ['observedAt', 'lastOkAt'] as const) {
        const r = result({ dependency: 'pay', [field]: bad } as never);
        let rep: DependencyReport | undefined;
        expect(() => { rep = buildDependencyReport(new Map([['pay', r]]), NOW); }).not.toThrow();
        const d = rep!.dependencies.find((x) => x.dependency === 'pay')!;
        expect(d.state).not.toBe('ok');
        if (field === 'lastOkAt') expect(d.lastOkAt).toBeNull();
      }
    }
    const nan = buildDependencyReport(new Map([['pay', result({ dependency: 'pay', lastOkAt: Number.NaN })]]), NOW);
    expect(nan.dependencies.find((x) => x.dependency === 'pay')!.lastOkAt).toBeNull();
    const future = buildDependencyReport(new Map([['pay', result({ dependency: 'pay', lastOkAt: NOW + 60_000 })]]), NOW);
    expect(future.dependencies.find((x) => x.dependency === 'pay')!.lastOkAt).toBeNull();
  });
});
