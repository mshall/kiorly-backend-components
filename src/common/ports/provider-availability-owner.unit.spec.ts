import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** AH-C2 F7 (W540): the three provider availability policy tables (migration 20271218900001 of the Provider ledger) have an owner in the shipped model database map: PROVIDER. FIXTURE_TESTED. */
describe('ProviderAvailability ownership declaration', () => {
  it('the model database map says PROVIDER for all three tables', () => {
    const shipped = JSON.parse(readFileSync(join(process.cwd(), 'src/model-databases.json'), 'utf8')) as Record<string, string>;
    for (const m of ['ProviderAvailabilityAudit', 'ProviderAvailabilityPolicy', 'ProviderAvailabilityPolicySet']) expect(shipped[m]).toBe('PROVIDER');
  });
});
