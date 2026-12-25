import { describe, expect, it } from '@jest/globals';
import { MARKETPLACE_OWNED_ACCESS_OPS, PROVIDER_OWNED_ACCESS_OPS, buildAccess } from './owner-reads.port';
import { SVC } from './service-handles';
import { addressMaskSweepEnabled } from '../../address/address.service';

/** R4: SHARED code changes zone-owned rows only through the typed per-table access ports. FIXTURE_TESTED (no database). */
const fakeDb = (names: string[], calls: unknown[][]) => Object.fromEntries(names.map((n) => [n, new Proxy({}, { get: (_t, op) => (...a: unknown[]) => { calls.push([n, String(op), ...a]); return Promise.resolve(null); } })]));

describe('owner access ports (R4 tables)', () => {
  it('provider access: only the listed operations exist per table, and they run on the root client or the caller transaction', async () => {
    const calls: unknown[][] = [];
    const root = fakeDb(['masterOrganization', 'registryBranch', 'identityRegistration', 'kiorlyPatientLink', 'reconciliationRun', 'patientAddress', 'partnerConnection', 'bookingVisitAddress'], calls);
    const tx = fakeDb(['masterOrganization'], []);
    const access = buildAccess(root as never, PROVIDER_OWNED_ACCESS_OPS) as Record<string, (db?: unknown) => Record<string, unknown>>;
    expect(Object.keys(access.masterOrganization!())).toEqual([...PROVIDER_OWNED_ACCESS_OPS.masterOrganization]);
    expect(access.masterOrganization!().delete).toBeUndefined();
    expect(access.partnerConnection!().update).toBeUndefined();
    expect(access.reconciliationRun!().deleteMany).toBeUndefined();
    expect(Object.keys(access.bookingVisitAddress!()).sort()).toEqual(['findUnique', 'updateMany', 'upsert']);
    expect(access.bookingVisitAddress!().delete).toBeUndefined();
    await (access.registryBranch!().findMany as (a: unknown) => Promise<unknown>)({ where: { id: 'b' } });
    expect(calls).toEqual([['registryBranch', 'findMany', { where: { id: 'b' } }]]);
    await (access.bookingVisitAddress!().updateMany as (a: unknown) => Promise<unknown>)({ where: { bookingId: 'b' }, data: {} });
    expect(calls).toContainEqual(['bookingVisitAddress', 'updateMany', { where: { bookingId: 'b' }, data: {} }]);
    const txCalls: unknown[][] = [];
    const tx2 = fakeDb(['kiorlyPatientLink'], txCalls);
    await (access.kiorlyPatientLink!(tx2).deleteMany as (a: unknown) => Promise<unknown>)({ where: { sub: 's' } });
    expect(txCalls).toEqual([['kiorlyPatientLink', 'deleteMany', { where: { sub: 's' } }]]);
    expect(tx).toBeTruthy();
  });

  it('marketplace access: config versions are append-and-read only; job runs and ops tasks keep the writes their callers need', () => {
    const access = buildAccess(fakeDb(['growthConfigVersion', 'growthJobRun', 'workflowOpsTask', 'recordAccessEvent', 'customerSuccessAccount', 'partnerRegistration'], []) as never, MARKETPLACE_OWNED_ACCESS_OPS) as Record<string, () => Record<string, unknown>>;
    expect(Object.keys(access.growthConfigVersion!()).sort()).toEqual(['create', 'findFirst']);
    expect(access.growthConfigVersion!().update).toBeUndefined();
    expect(Object.keys(access.recordAccessEvent!())).toEqual(['create']);
    expect(access.growthJobRun!().delete).toBeUndefined();
    expect(access.workflowOpsTask!().findMany).toBeUndefined();
    expect(access.partnerRegistration!().delete).toBeUndefined();
  });

  it('address mask sweep runs only in the provider role or the monolith', () => {
    expect(addressMaskSweepEnabled('provider')).toBe(true);
    expect(addressMaskSweepEnabled('all')).toBe(true);
    expect(addressMaskSweepEnabled(undefined)).toBe(true);
    expect(addressMaskSweepEnabled('marketplace')).toBe(false);
  });

  it('site-plans handles used by the Control Center commercial service are distinct tokens', () => {
    const tokens = [SVC.sitePlans, SVC.planPriceProposals, SVC.productPlans, SVC.offers, SVC.planInputs, SVC.commercial];
    expect(new Set(tokens).size).toBe(tokens.length);
  });
});
