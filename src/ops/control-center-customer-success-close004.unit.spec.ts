/**
 * CLOSE-004: Customer Success SoR prefetch uses assignment tuple OR queries — no global take:5000 scans.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from '@jest/globals';
import type { AuthRoleAssignment } from '../common/auth';
import {
  CS_APPLICATION_DB_FIELDS,
  csPrefetchOrgRefIn,
  csRecordPrefetchWhere,
  csScopeFor,
} from './control-center-customer-success-scope';

const seat = (countries: string[], extra: Partial<AuthRoleAssignment> = {}): AuthRoleAssignment => ({
  role: 'kiorly_support',
  productScope: 'business',
  countries,
  verticals: ['*'],
  status: 'ACTIVE',
  ...extra,
});

describe('CLOSE-004 customer success scoped SoR prefetch', () => {
  it('service source does not use take: 5000 table scans', () => {
    const src = readFileSync(join(__dirname, 'control-center-customer-success.service.ts'), 'utf8');
    expect(src).not.toMatch(/take:\s*5000/);
    expect(src).toMatch(/\bcsRecordPrefetchWhere\b/);
    expect(src).toMatch(/\bdistinct:\s*\[\s*'orgRef'\s*]/);
  });

  it('tuple OR where never crosses org and tenant unions (prefetch orgRef in)', () => {
    const scope = csScopeFor(
      {
        roles: ['kiorly_support'],
        assignments: [
          seat(['EG'], { organizations: ['org_a'], tenants: ['tn_a'] }),
          seat(['EG'], { organizations: ['org_b'], tenants: ['tn_b'] }),
        ],
      },
      { CONTROL_CENTER_MARKETS: 'EG,SA' },
    );
    expect(csPrefetchOrgRefIn(scope, ['tn_a', 'tn_b', 'tn_other'])).toEqual(['tn_a', 'tn_b']);
    const w = csRecordPrefetchWhere(scope, CS_APPLICATION_DB_FIELDS, {
      orgRefIn: csPrefetchOrgRefIn(scope, ['tn_a', 'tn_b']),
    });
    expect(w.AND).toEqual(
      expect.arrayContaining([
        {
          OR: [
            { countryCode: { in: ['EG'] }, orgRef: { in: ['tn_a'] } },
            { countryCode: { in: ['EG'] }, orgRef: { in: ['tn_b'] } },
          ],
        },
        { orgRef: { in: ['tn_a', 'tn_b'] } },
      ]),
    );
  });
});