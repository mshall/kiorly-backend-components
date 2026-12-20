import { describe, expect, it } from '@jest/globals';
import { subscriptionStatusOf } from './control-center-provider-360';
import {
  inspectBillingSnapshotCompleteness,
  validateBillingSnapshot,
  withClientFreshness,
} from './partner-read-contracts';

const row = (over: Record<string, unknown> = {}) => ({
  schema: 'kiorly.billing-subscription-projection.v1',
  canonicalOrgId: 'org_a',
  subscriptionId: 'sub_1',
  subscriptionStatus: 'ACTIVE',
  product: 'Kiorly Clinic',
  vertical: 'CLINIC',
  country: 'EG',
  currency: 'EGP',
  planVersion: 'PRO:v1',
  contractualTerms: 'PRO/MONTHLY',
  contractedRecurringMinor: 10000,
  billingInterval: 'MONTHLY',
  effectiveAt: null,
  trialEndsAt: null,
  renewalAt: '2027-01-01T00:00:00.000Z',
  discounts: null,
  addOns: null,
  invoiceRefs: null,
  cancelExpandContract: null,
  revenueKind: 'contracted_authoritative',
  authority: 'authoritative',
  sourceFreshness: 'request_time',
  reasonCode: null,
  limitation: 'test',
  asOf: '2026-12-14T00:00:00.000Z',
  ...over,
});

/** Current Clinic / Dental envelopes: asOf + rows + never-fabricate guard. No completeness flags. */
const clinicEnvelope = (rows: unknown[] = [], over: Record<string, unknown> = {}) => ({
  schema: 'kiorly.clinic-billing-read-snapshot.v1',
  asOf: '2026-12-14T00:00:00.000Z',
  market: 'EG',
  subscriptions: rows,
  guards: { neverFabricateZeroForUnavailable: true },
  ...over,
});

describe('R11-06 billing snapshot completeness', () => {
  it('current Clinic envelope has no completeness/pagination/history flags → unproven', () => {
    const snap = validateBillingSnapshot(clinicEnvelope([row()]), 'clinic');
    expect(snap).not.toBeNull();
    expect(snap!.completeness?.proven).toBe(false);
    expect(snap!.completeness?.reasonCode).toBe('COMPLETENESS_FIELDS_ABSENT');
    expect(snap!.completeness?.sourceComplete).toBeNull();
    expect(snap!.completeness?.paginationComplete).toBeNull();
    expect(snap!.completeness?.historyCoverage).toBeNull();
  });

  it('successful empty Clinic snapshot is incomplete evidence of NEVER_SUBSCRIBED', () => {
    const snap = validateBillingSnapshot(clinicEnvelope([]), 'clinic')!;
    expect(snap.rows).toEqual([]);
    expect(snap.completeness?.proven).toBe(false);
    expect(subscriptionStatusOf({
      available: true,
      projection: null,
      orgAbsentFromSnapshot: true,
      snapshotCompletenessProven: snap.completeness?.proven === true,
    })).toBe('UNKNOWN');
  });

  it('a clean current snapshot without history coverage cannot prove NEVER_SUBSCRIBED', () => {
    const snap = validateBillingSnapshot(
      clinicEnvelope([], { sourceComplete: true, paginationComplete: true, sourceFreshness: 'request_time' }),
      'clinic',
    )!;
    expect(snap.droppedRows).toBe(0);
    expect(snap.asOf).toBe('2026-12-14T00:00:00.000Z');
    expect(snap.completeness?.historyCoverage).toBeNull();
    expect(snap.completeness?.proven).toBe(false);
    expect(subscriptionStatusOf({
      available: true,
      projection: null,
      orgAbsentFromSnapshot: true,
      snapshotCompletenessProven: snap.completeness?.proven === true,
    })).toBe('UNKNOWN');
  });

  it('history rows prove PREVIOUSLY_SUBSCRIBED without inventing timestamps', () => {
    const snap = validateBillingSnapshot(
      clinicEnvelope([], { history: [row({ subscriptionStatus: 'CANCELLED', canonicalOrgId: 'org_gone' })] }),
      'clinic',
    )!;
    expect(snap.history).toHaveLength(1);
    expect(snap.history[0]?.canonicalOrgId).toBe('org_gone');
    expect(subscriptionStatusOf({
      available: true,
      projection: null,
      orgAbsentFromSnapshot: true,
      previouslySubscribed: true,
    })).toBe('PREVIOUSLY_SUBSCRIBED');
  });

  it('additive complete+pagination+history flags prove NEVER_SUBSCRIBED only with request_time freshness', () => {
    const snap = validateBillingSnapshot(
      clinicEnvelope([], {
        sourceComplete: true,
        paginationComplete: true,
        historyIncluded: true,
        sourceFreshness: 'request_time',
        snapshotVersion: 'clinic-billing-read-snapshot.v1',
      }),
      'clinic',
    )!;
    expect(snap.completeness?.proven).toBe(true);
    expect(snap.completeness?.snapshotVersion).toBe('clinic-billing-read-snapshot.v1');
    expect(subscriptionStatusOf({
      available: true,
      projection: null,
      orgAbsentFromSnapshot: true,
      snapshotCompletenessProven: snap.completeness?.proven === true,
    })).toBe('NEVER_SUBSCRIBED');
  });

  it('old producers that omit flags stay fail-closed even after a later producer adds them', () => {
    const oldProducer = validateBillingSnapshot(clinicEnvelope([]), 'clinic')!;
    const newProducer = validateBillingSnapshot(
      clinicEnvelope([], { complete: true, paginationComplete: true, historyComplete: true }),
      'clinic',
    )!;
    expect(oldProducer.completeness?.proven).toBe(false);
    expect(newProducer.completeness?.proven).toBe(true);
  });

  it('pagination cursor / hasMore / dropped rows / stale freshness cannot prove completeness', () => {
    const paged = validateBillingSnapshot(
      clinicEnvelope([], {
        sourceComplete: true,
        paginationComplete: true,
        historyIncluded: true,
        nextCursor: 'page-2',
      }),
      'clinic',
    )!;
    expect(paged.completeness?.proven).toBe(false);
    expect(paged.completeness?.paginationComplete).toBe(false);

    const dropped = validateBillingSnapshot(
      clinicEnvelope([row({ vertical: 'PHARMACY' })], {
        sourceComplete: true,
        paginationComplete: true,
        historyIncluded: true,
      }),
      'clinic',
    )!;
    expect(dropped.droppedRows).toBe(1);
    expect(dropped.completeness?.proven).toBe(false);
    expect(dropped.completeness?.reasonCode).toBe('SNAPSHOT_ROWS_DROPPED');

    const eventual = validateBillingSnapshot(
      clinicEnvelope([row({ sourceFreshness: 'eventual' })], {
        sourceComplete: true,
        paginationComplete: true,
        historyIncluded: true,
      }),
      'clinic',
    )!;
    expect(eventual.completeness?.proven).toBe(false);
    expect(eventual.completeness?.reasonCode).toBe('FRESHNESS_UNPROVEN');
  });

  it('cached_stale_ok client freshness unproves an otherwise complete snapshot', () => {
    const snap = validateBillingSnapshot(
      clinicEnvelope([], { sourceComplete: true, paginationComplete: true, historyIncluded: true }),
      'clinic',
    )!;
    expect(snap.completeness?.proven).toBe(true);
    const stale = withClientFreshness(snap, 'cached_stale_ok');
    expect(stale.completeness?.proven).toBe(false);
    expect(stale.completeness?.reasonCode).toBe('FRESHNESS_UNPROVEN');
    const live = withClientFreshness(snap, 'request_time');
    expect(live.completeness?.proven).toBe(true);
  });

  it('noBillingSor cannot prove NEVER_SUBSCRIBED', () => {
    const snap = validateBillingSnapshot(
      clinicEnvelope([], {
        guards: { neverFabricateZeroForUnavailable: true, noSaasBillingSor: true },
        sourceComplete: true,
        paginationComplete: true,
        historyIncluded: true,
      }),
      'clinic',
    )!;
    expect(snap.noBillingSor).toBe(true);
    expect(snap.completeness?.proven).toBe(false);
    expect(snap.completeness?.reasonCode).toBe('NO_BILLING_SOR');
  });

  it('hitting MAX_ROWS is incomplete even when completeness flags are set', () => {
    const c = inspectBillingSnapshotCompleteness(
      {
        sourceComplete: true,
        paginationComplete: true,
        historyIncluded: true,
        sourceFreshness: 'request_time',
      },
      {
        asOf: '2026-12-14T00:00:00.000Z',
        droppedRows: 0,
        noBillingSor: false,
        rows: [],
        inboundRowCount: 20_000,
      },
    );
    expect(c.hitMaxRows).toBe(true);
    expect(c.proven).toBe(false);
    expect(c.reasonCode).toBe('SNAPSHOT_HIT_MAX_ROWS');
  });

  it('inspectBillingSnapshotCompleteness does not invent flags from a validated snapshot object', () => {
    const c = inspectBillingSnapshotCompleteness(
      { asOf: '2026-12-14T00:00:00.000Z' },
      { asOf: '2026-12-14T00:00:00.000Z', droppedRows: 0, noBillingSor: false, rows: [] },
    );
    expect(c.proven).toBe(false);
    expect(c.reasonCode).toBe('COMPLETENESS_FIELDS_ABSENT');
  });
});
