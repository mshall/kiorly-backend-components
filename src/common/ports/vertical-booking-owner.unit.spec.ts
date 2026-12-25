import { describe, expect, it } from '@jest/globals';
import { MARKETPLACE_OWNED_DELEGATES, PROVIDER_OWNED_DELEGATES } from './owner-reads.port';
import { ZONE_READ_OWNER } from './owner-port-catalogue';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * D09 wave 6 P2 (W528): the vertical booking table is declared PROVIDER-owned in every place the package states ownership, and the MARKETPLACE list keeps it for ONE transition
 * release (expand, then contract) so an older peer pin still answers. FIXTURE_TESTED (no database, no data).
 */
describe('VerticalBooking ownership declaration', () => {
  it('the zone read catalogue, the provider delegate list and the model database map all say PROVIDER', () => {
    expect(ZONE_READ_OWNER.VerticalBooking).toBe('PROVIDER');
    expect(PROVIDER_OWNED_DELEGATES).toContain('verticalBooking');
    const shipped = JSON.parse(readFileSync(join(process.cwd(), 'src/model-databases.json'), 'utf8')) as Record<string, string>;
    expect(shipped.VerticalBooking).toBe('PROVIDER');
  });

  it('keeps the marketplace delegate entry for the transition release only', () => {
    expect(MARKETPLACE_OWNED_DELEGATES).toContain('verticalBooking');
  });
});
