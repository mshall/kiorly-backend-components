import { describe, expect, it } from '@jest/globals';
import { buildRuntimeStatus } from './runtime-status';

const NOW = 1_800_000_000_000;
const STARTED = NOW - 90_500;

describe('runtime status (design 3.1): what is this release', () => {
  it('reports role, artifact and uptime, and unknown for every section without a source', () => {
    const s = buildRuntimeStatus({ role: 'admin', artifactId: 'sha-abc', startedAtMs: STARTED }, undefined, NOW);
    expect(s).toEqual({
      role: 'admin',
      artifact: { id: 'sha-abc' },
      uptimeSeconds: 90,
      flagSnapshot: { state: 'unknown', id: null, ageSeconds: null },
      authKeys: { state: 'unknown', ageSeconds: null },
      schema: { state: 'unknown', expected: null, seen: null },
    });
  });

  it('never invents an artifact id', () => {
    expect(buildRuntimeStatus({ role: 'admin', artifactId: null, startedAtMs: STARTED }, undefined, NOW).artifact).toEqual({ id: null });
    expect(buildRuntimeStatus({ role: 'admin', artifactId: 'bad id; x', startedAtMs: STARTED }, undefined, NOW).artifact).toEqual({ id: null });
  });

  it('reads the optional sources: flag snapshot age, auth key set age, schema expected versus seen', () => {
    const s = buildRuntimeStatus(
      { role: 'admin', artifactId: 'sha-abc', startedAtMs: STARTED },
      {
        flagSnapshot: () => ({ id: 'snap-9', loadedAtMs: NOW - 12_000 }),
        authKeys: () => ({ loadedAtMs: NOW - 61_000, state: 'warm' }),
        schema: () => ({ expected: '20271224100000_x', seen: '20271224100000_x' }),
      },
      NOW,
    );
    expect(s.flagSnapshot).toEqual({ state: 'loaded', id: 'snap-9', ageSeconds: 12 });
    expect(s.authKeys).toEqual({ state: 'warm', ageSeconds: 61 });
    expect(s.schema).toEqual({ state: 'match', expected: '20271224100000_x', seen: '20271224100000_x' });
  });

  it('a schema mismatch and a missing seen version are never reported as a match', () => {
    const mk = (seen: string | null) => buildRuntimeStatus({ role: 'admin', artifactId: null, startedAtMs: STARTED }, { schema: () => ({ expected: 'b', seen }) }, NOW).schema;
    expect(mk('a').state).toBe('mismatch');
    expect(mk(null).state).toBe('unknown');
  });

  it('a throwing source degrades only its own section to unknown (the route never fails)', () => {
    const s = buildRuntimeStatus(
      { role: 'admin', artifactId: null, startedAtMs: STARTED },
      { flagSnapshot: () => { throw new Error('boom'); }, authKeys: () => ({ loadedAtMs: NOW - 1_000, state: 'warm' }) },
      NOW,
    );
    expect(s.flagSnapshot.state).toBe('unknown');
    expect(s.authKeys.state).toBe('warm');
  });

  it('an unknown auth key state string from a source is refused, not echoed', () => {
    const s = buildRuntimeStatus({ role: 'admin', artifactId: null, startedAtMs: STARTED }, { authKeys: () => ({ loadedAtMs: NOW, state: 'fine' as never }) }, NOW);
    expect(s.authKeys.state).toBe('unknown');
  });

  it('carries no secret-shaped field names', () => {
    const s = JSON.stringify(buildRuntimeStatus({ role: 'admin', artifactId: 'sha', startedAtMs: STARTED }, undefined, NOW));
    expect(s).not.toMatch(/"(secret|token|password|dsn|url|host|origin)"/i);
  });
});
