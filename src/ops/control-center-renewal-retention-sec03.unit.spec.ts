/**
 * CLOSE-003 / CLOSE-004: Renewal & Retention uses the same assignment-tuple kernel as Customer Success.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from '@jest/globals';

describe('CLOSE-003 / CLOSE-004 renewal-retention tuple scope', () => {
  it('service uses csScopeFor and rejects ownership-id Cartesian unions', () => {
    const src = readFileSync(join(__dirname, 'control-center-renewal-retention.service.ts'), 'utf8');
    expect(src).not.toMatch(/import\s*\{[^}]*\bownershipIdsFromAssignments\b[^}]*\}/);
    expect(src).toMatch(/\bcsScopeFor\b/);
    expect(src).toMatch(/\bcsOrgRowInScope\b/);
  });
});