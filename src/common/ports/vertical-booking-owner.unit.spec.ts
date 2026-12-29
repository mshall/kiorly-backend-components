import { describe, expect, it } from '@jest/globals';
import { MARKETPLACE_OWNED_ACCESS_OPS, MARKETPLACE_OWNED_DELEGATES, PROVIDER_OWNED_ACCESS_OPS, PROVIDER_OWNED_DELEGATES, readViews } from './owner-reads.port';
import { ZONE_READ_OWNER } from './owner-port-catalogue';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * D09 wave 6 P2 (W528): the vertical booking table is declared PROVIDER-owned in every place the package states ownership. P5 contract step (W566): the MARKETPLACE lists no longer carry it
 * (expand was 0.27.0, contract is this release). FIXTURE_TESTED (no database, no data).
 */
describe('VerticalBooking ownership declaration', () => {
  it('the zone read catalogue, the provider delegate list and the model database map all say PROVIDER', () => {
    expect(ZONE_READ_OWNER.VerticalBooking).toBe('PROVIDER');
    expect(PROVIDER_OWNED_DELEGATES).toContain('verticalBooking');
    const shipped = JSON.parse(readFileSync(join(process.cwd(), 'src/model-databases.json'), 'utf8')) as Record<string, string>;
    expect(shipped.VerticalBooking).toBe('PROVIDER');
  });

  it('CONTRACT step: the MARKETPLACE delegate list and the MARKETPLACE access operations no longer name the table (the PROVIDER entry stays)', () => {
    expect(MARKETPLACE_OWNED_DELEGATES).not.toContain('verticalBooking');
    expect(Object.keys(MARKETPLACE_OWNED_ACCESS_OPS)).not.toContain('verticalBooking');
    expect(PROVIDER_OWNED_DELEGATES).toContain('verticalBooking');
    expect(PROVIDER_OWNED_ACCESS_OPS as Record<string, unknown>).not.toHaveProperty('verticalBooking'); // the remote write surface is NOT widened by this release
  });

  it('fail closed: a client that no longer has a delegate does not fail at boot, it refuses at call time (late-bound view)', async () => {
    const stub = {} as never; // a PrismaService without any delegate, as a client on the new pin without the table
    const views = readViews(stub, ['verticalBooking'] as never) as unknown as Record<string, Record<string, (...a: unknown[]) => unknown>>;
    expect(() => views.verticalBooking).not.toThrow(); // construction (boot) succeeds
    expect(() => views.verticalBooking.findMany({})).toThrow(); // the call refuses: nothing is read, nothing is returned
    expect(views.verticalBooking).not.toHaveProperty('create'); // read ops only, no write op is ever exposed
  });
});
