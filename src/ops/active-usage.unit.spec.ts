/**
 * D-65 — canonical versioned active-usage definition: six verticals, completion events,
 * 7/30/90-day windows, exclusion predicates, deterministic evaluation and portfolio snapshot.
 */
import { describe, expect, it } from '@jest/globals';
import {
  ACTIVE_USAGE_CANCELLED_STATUSES,
  ACTIVE_USAGE_DEFINITION_VERSION,
  ACTIVE_USAGE_DEFINITIONS,
  ACTIVE_USAGE_EXCLUSION_REASONS,
  ACTIVE_USAGE_VERTICALS,
  ACTIVE_USAGE_WINDOW_DAYS,
  AUTHENTICATION_EVENT_TYPES,
  activeUsageCompletionEventFor,
  activeUsageDefinitionFor,
  activeUsageExclusionOf,
  activeUsageRuleText,
  activeUsageWindowBounds,
  buildActiveUsageSnapshot,
  emptyActiveUsageExclusionCounts,
  evaluateActiveUsage,
  evaluateCompletionAggregate,
  isActiveUsageWindowDays,
  isSyntheticUsageOrg,
  normalizeActiveUsageVertical,
  type ActiveUsageOrgInput,
  type ActiveUsageRecord,
  type ActiveUsageVertical,
} from './active-usage';
import { STANDALONE_WORKFLOW_KINDS } from './partner-read-contracts';

const NOW = new Date('2026-12-19T12:00:00.000Z');
const DAY = 86_400_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();

/** Canonical event + completion status per vertical, per the D-65 wording. */
const CANONICAL: Array<{ vertical: ActiveUsageVertical; event: string; status: string; unit: string }> = [
  { vertical: 'CLINIC', event: 'CLINICAL_ENCOUNTER_COMPLETED', status: 'COMPLETED', unit: 'completed clinical encounter' },
  { vertical: 'DENTAL', event: 'DENTAL_TREATMENT_OR_PROCEDURE_COMPLETED', status: 'COMPLETED', unit: 'completed treatment or procedure' },
  { vertical: 'PHARMACY', event: 'PHARMACY_SALE_COMPLETED', status: 'DISPENSED', unit: 'completed sale' },
  { vertical: 'LAB', event: 'LAB_SERVICE_COMPLETED', status: 'RESULT_RELEASED', unit: 'completed laboratory service' },
  { vertical: 'RADIOLOGY', event: 'RADIOLOGY_EXAMINATION_COMPLETED', status: 'REPORT_RELEASED', unit: 'completed examination' },
  { vertical: 'NURSE', event: 'NURSING_CARE_VISIT_COMPLETED', status: 'COMPLETED', unit: 'completed care visit' },
];

const rec = (o: Partial<ActiveUsageRecord> = {}): ActiveUsageRecord => ({
  id: 'evt-1',
  orgRef: 'org-1',
  vertical: 'CLINIC',
  eventType: 'CLINICAL_ENCOUNTER_COMPLETED',
  status: 'COMPLETED',
  occurredAt: ago(DAY),
  ...o,
});

const evaluate = (events: ActiveUsageRecord[], o: Partial<Parameters<typeof evaluateActiveUsage>[0]> = {}) =>
  evaluateActiveUsage({ orgRef: 'org-1', vertical: 'CLINIC', windowDays: 30, now: NOW, events, ...o });

describe('D-65 canonical active usage definition', () => {
  it('is one versioned definition: six verticals, one distinct completion event per vertical, 7/30/90 windows', () => {
    expect(ACTIVE_USAGE_DEFINITION_VERSION).toBe('2026-12-19.v1');
    expect(ACTIVE_USAGE_VERTICALS).toEqual(['CLINIC', 'DENTAL', 'PHARMACY', 'LAB', 'RADIOLOGY', 'NURSE']);
    expect(ACTIVE_USAGE_WINDOW_DAYS).toEqual([7, 30, 90]);
    expect(ACTIVE_USAGE_DEFINITIONS.map((d) => d.vertical)).toEqual([...ACTIVE_USAGE_VERTICALS]);
    expect(ACTIVE_USAGE_DEFINITIONS).toHaveLength(6);

    for (const want of CANONICAL) {
      const d = activeUsageDefinitionFor(want.vertical)!;
      expect(d).not.toBeNull();
      expect(d.unit).toBe(want.unit);
      expect(d.completionEvent).toBe(want.event);
      expect(d.completionStatuses).toEqual([want.status]);
      expect(d.source.length).toBeGreaterThan(10);
      expect(d.rule.length).toBeGreaterThan(10);
      expect(activeUsageCompletionEventFor(want.vertical)).toBe(want.event);
      expect(CANONICAL).toEqual(expect.arrayContaining([{ ...want }]));
    }
    // No generic single definition: every vertical's completion event is its own.
    expect(new Set(ACTIVE_USAGE_DEFINITIONS.map((d) => d.completionEvent)).size).toBe(6);
    // Source aliases are exactly the existing signed partner adoption workflow kinds.
    const aliases = ACTIVE_USAGE_DEFINITIONS.flatMap((d) => d.completionEventAliases);
    expect([...aliases].sort()).toEqual([...STANDALONE_WORKFLOW_KINDS].sort());
    for (const d of ACTIVE_USAGE_DEFINITIONS) expect(STANDALONE_WORKFLOW_KINDS).toContain(d.completionEventAliases[0]!);
    const rule = activeUsageRuleText();
    expect(rule).toContain(ACTIVE_USAGE_DEFINITION_VERSION);
    for (const v of ACTIVE_USAGE_VERTICALS) expect(rule).toContain(v);
  });

  it('normalises vertical aliases without inventing unknown verticals', () => {
    expect(normalizeActiveUsageVertical('nursing')).toBe('NURSE');
    expect(normalizeActiveUsageVertical('HOME_NURSING')).toBe('NURSE');
    expect(normalizeActiveUsageVertical('HOME-NURSING')).toBe('NURSE');
    expect(normalizeActiveUsageVertical('LAB_NURSE')).toBe('NURSE');
    expect(normalizeActiveUsageVertical('clinic')).toBe('CLINIC');
    expect(normalizeActiveUsageVertical('dental')).toBe('DENTAL');
    expect(normalizeActiveUsageVertical('casino')).toBeNull();
    expect(normalizeActiveUsageVertical(null)).toBeNull();
    expect(activeUsageDefinitionFor('physio')).toBeNull();
    expect(activeUsageCompletionEventFor('unknown')).toBeNull();
  });

  it('each vertical counts only its own completion event and completion status (no booking/hold/paid proxy)', () => {
    for (const c of CANONICAL) {
      const ok = evaluate([rec({ vertical: c.vertical, eventType: c.event, status: c.status })], {
        vertical: c.vertical,
        windowDays: 30,
      });
      expect(ok.active).toBe(true);
      expect(ok.count).toBe(1);
      expect(ok.completionEvent).toBe(c.event);
      expect(ok.excluded).toEqual(emptyActiveUsageExclusionCounts());
      expect(ok.version).toBe(ACTIVE_USAGE_DEFINITION_VERSION);

      // The same row under a different vertical is never this vertical's active usage.
      for (const other of ACTIVE_USAGE_VERTICALS.filter((v) => v !== c.vertical)) {
        const wrong = evaluate([rec({ vertical: c.vertical, eventType: c.event, status: c.status })], {
          vertical: other,
          windowDays: 30,
        });
        expect(wrong.active).toBe(false);
        expect(wrong.excluded.WRONG_VERTICAL).toBe(1);
      }

      // The documented partner-contract alias means exactly the same completion.
      const aliasEvent = activeUsageDefinitionFor(c.vertical)!.completionEventAliases[0];
      const alias = evaluate([rec({ vertical: c.vertical, eventType: aliasEvent, status: c.status })], {
        vertical: c.vertical,
        windowDays: 30,
      });
      expect(alias.active).toBe(true);
      expect(alias.count).toBe(1);
    }
  });

  it('rejects mere bookings, holds, paid-but-not-completed and processed-message proxies', () => {
    const proxies: Array<[ActiveUsageVertical, string, string]> = [
      ['CLINIC', 'CLINICAL_ENCOUNTER_COMPLETED', 'CONFIRMED'],
      ['CLINIC', 'CLINICAL_ENCOUNTER_COMPLETED', 'CHECKED_IN'],
      ['DENTAL', 'DENTAL_TREATMENT_OR_PROCEDURE_COMPLETED', 'CONFIRMED'],
      ['DENTAL', 'DENTAL_TREATMENT_OR_PROCEDURE_COMPLETED', 'HELD'],
      ['PHARMACY', 'PHARMACY_SALE_COMPLETED', 'PAID'],
      ['PHARMACY', 'PHARMACY_SALE_COMPLETED', 'OUT_FOR_DELIVERY'],
      ['PHARMACY', 'PHARMACY_SALE_COMPLETED', 'PARTIALLY_FULFILLED'],
      ['LAB', 'LAB_SERVICE_COMPLETED', 'SUBMITTED'],
      ['LAB', 'LAB_SERVICE_COMPLETED', 'COLLECTED'],
      ['RADIOLOGY', 'RADIOLOGY_EXAMINATION_COMPLETED', 'CONFIRMED'],
      ['NURSE', 'NURSING_CARE_VISIT_COMPLETED', 'CONFIRMED'],
      // An inbound message / generic event with a completion-ish status is still not the completion event.
      ['PHARMACY', 'ORDER_PROCESSED', 'DISPENSED'],
    ];
    for (const [vertical, eventType, status] of proxies) {
      const r = evaluate([rec({ vertical, eventType, status })], { vertical, windowDays: 30 });
      expect(r.active).toBe(false);
      expect(r.count).toBe(0);
      expect(r.excluded.NOT_COMPLETED).toBe(1);
    }
  });

  it('windows are [now - days, now]: both ends inclusive, future excluded, 7/30/90 boundaries exact', () => {
    for (const d of ACTIVE_USAGE_WINDOW_DAYS) expect(isActiveUsageWindowDays(d)).toBe(true);
    expect(isActiveUsageWindowDays(14)).toBe(false);
    expect(activeUsageWindowBounds(NOW, 14)).toBeNull();
    const b7 = activeUsageWindowBounds(NOW, 7)!;
    expect(b7.start).toBe('2026-12-12T12:00:00.000Z');
    expect(b7.end).toBe(NOW.toISOString());

    const at = (iso: string) => rec({ occurredAt: iso });
    // exact start of the 7-day window counts
    expect(evaluate([at(ago(7 * DAY))], { windowDays: 7 }).count).toBe(1);
    // 1 ms before the window start does not
    const before7 = evaluate([at(ago(7 * DAY + 1))], { windowDays: 7 });
    expect(before7.active).toBe(false);
    expect(before7.excluded.OUT_OF_WINDOW).toBe(1);
    // exact `now` counts; 1 ms after `now` (future) is excluded
    expect(evaluate([at(NOW.toISOString())], { windowDays: 7 }).count).toBe(1);
    const future = evaluate([at(new Date(NOW.getTime() + 1).toISOString())], { windowDays: 7 });
    expect(future.active).toBe(false);
    expect(future.excluded.OUT_OF_WINDOW).toBe(1);

    // The same completion falls in and out of the three trailing windows as expected.
    const tenDaysAgo = [at(ago(10 * DAY))];
    expect(evaluate(tenDaysAgo, { windowDays: 7 }).active).toBe(false);
    expect(evaluate(tenDaysAgo, { windowDays: 30 }).active).toBe(true);
    expect(evaluate(tenDaysAgo, { windowDays: 90 }).active).toBe(true);
    const fortyDaysAgo = [at(ago(40 * DAY))];
    expect(evaluate(fortyDaysAgo, { windowDays: 30 }).active).toBe(false);
    expect(evaluate(fortyDaysAgo, { windowDays: 90 }).active).toBe(true);
    const ninetyOneDaysAgo = [at(ago(91 * DAY))];
    expect(evaluate(ninetyOneDaysAgo, { windowDays: 90 }).active).toBe(false);
    // boundary of 30 and 90
    expect(evaluate([at(ago(30 * DAY))], { windowDays: 30 }).count).toBe(1);
    expect(evaluate([at(ago(30 * DAY + 1))], { windowDays: 30 }).count).toBe(0);
    expect(evaluate([at(ago(90 * DAY))], { windowDays: 90 }).count).toBe(1);
    expect(evaluate([at(ago(90 * DAY + 1))], { windowDays: 90 }).count).toBe(0);
    // unsupported window argument is a caller bug, not silent mis-counting
    expect(() => evaluate([], { windowDays: 14 as never })).toThrow(RangeError);
  });

  it('excludes synthetic data: organisation flag, per-row flag and unparseable rows', () => {
    const orgSynth = evaluate([rec()], { orgSynthetic: true });
    expect(orgSynth.active).toBe(false);
    expect(orgSynth.excluded.SYNTHETIC_ORG).toBe(1);
    // Synthetic organisation wins even over otherwise-invalid rows.
    expect(evaluate([rec({ occurredAt: 'not-a-date' })], { orgSynthetic: true }).excluded.SYNTHETIC_ORG).toBe(1);

    const rowSynth = evaluate([rec({ isSynthetic: true })]);
    expect(rowSynth.active).toBe(false);
    expect(rowSynth.excluded.SYNTHETIC_EVENT).toBe(1);

    const bad = evaluate([rec({ occurredAt: 'not-a-date' })]);
    expect(bad.active).toBe(false);
    expect(bad.excluded.INVALID).toBe(1);

    // The seeded fixture is recognised by its legal name (passed by the service), not by the orgRef alone.
    expect(isSyntheticUsageOrg({ orgRef: 'ORG-SYN-001' })).toBe(false);
    expect(isSyntheticUsageOrg({ orgRef: 'synth-org-a' })).toBe(true);
    expect(isSyntheticUsageOrg({ orgRef: 'synthetic:1' })).toBe(true);
    expect(isSyntheticUsageOrg({ orgRef: 'fixture-2' })).toBe(true);
    expect(isSyntheticUsageOrg({ orgRef: 'org-1', createdBy: 'synthetic-seed' })).toBe(true);
    expect(isSyntheticUsageOrg({ orgRef: 'org-1', legalName: 'Test Clinic', registrationAuthority: 'CR' })).toBe(true);
    expect(isSyntheticUsageOrg({ orgRef: 'org-1', legalName: 'Synthetic Clinic One', registrationAuthority: 'CR' })).toBe(true);
    expect(isSyntheticUsageOrg({ orgRef: 'org-1', legalName: 'Demo Dental', registrationAuthority: 'CR' })).toBe(true);
    expect(isSyntheticUsageOrg({ orgRef: 'org-1', legalName: 'Nile Clinic', registrationAuthority: 'TEST-1' })).toBe(true);
    expect(isSyntheticUsageOrg({ orgRef: 'org-1', createdBy: 'u1', legalName: 'Nile Clinic', registrationAuthority: 'CR' })).toBe(false);
    // A synthetic organisation is never counted in the snapshot.
    const snap = buildActiveUsageSnapshot(
      [{ orgRef: 'synth-org-a', vertical: 'CLINIC', syntheticOrg: true, events: [rec({ orgRef: 'synth-org-a' })] }],
      NOW,
    );
    expect(snap.excludedOrgs.synthetic).toBe(1);
    expect(snap.windows.every((w) => w.activeOrgs === 0)).toBe(true);
  });

  it('excludes cancelled transactions: flag and cancelled/voided/reversed/refunded statuses', () => {
    for (const status of ACTIVE_USAGE_CANCELLED_STATUSES) {
      const r = evaluate([rec({ status })]);
      expect(r.active).toBe(false);
      expect(r.excluded.CANCELLED).toBe(1);
    }
    const flagged = evaluate([rec({ isCancelled: true })]);
    expect(flagged.active).toBe(false);
    expect(flagged.excluded.CANCELLED).toBe(1);
    // A cancelled flag beats an otherwise-complete status.
    const both = evaluate([rec({ isCancelled: true, status: 'COMPLETED' })]);
    expect(both.excluded.CANCELLED).toBe(1);
    expect(both.count).toBe(0);
  });

  it('excludes automated/system events and mere authentication/session events', () => {
    expect(evaluate([rec({ isAutomated: true })]).excluded.AUTOMATED).toBe(1);
    for (const kind of ['HEALTH', 'HEALTH_CHECK', 'POLL', 'HEARTBEAT', 'M2M', 'CLIENT_CREDENTIALS', 'PROBE', 'READINESS']) {
      const r = evaluate([rec({ eventType: kind })]);
      expect(r.active).toBe(false);
      expect(r.excluded.AUTOMATED).toBe(1);
    }
    expect(evaluate([rec({ isAuthenticationOnly: true })]).excluded.AUTH_ONLY).toBe(1);
    for (const kind of AUTHENTICATION_EVENT_TYPES) {
      const r = evaluate([rec({ eventType: kind })]);
      expect(r.active).toBe(false);
      expect(r.excluded.AUTH_ONLY).toBe(1);
    }
    // Auth vocabulary is excluded regardless of status/flag claims.
    const loginWithCompleteStatus = evaluate([rec({ eventType: 'LOGIN', status: 'COMPLETED' })]);
    expect(loginWithCompleteStatus.excluded.AUTH_ONLY).toBe(1);
    expect(loginWithCompleteStatus.count).toBe(0);
    // Every exclusion reason key is always present.
    for (const reason of ACTIVE_USAGE_EXCLUSION_REASONS) expect(evaluate([rec()]).excluded).toHaveProperty(reason);
  });

  it('deduplicates by source id, ignores other organisations, and is deterministic/order-independent', () => {
    const dup = evaluate([rec({ id: 'e1' }), rec({ id: 'e1' })]);
    expect(dup.count).toBe(1);
    expect(dup.excluded.DUPLICATE).toBe(1);
    expect(dup.active).toBe(true);
    expect(evaluate([rec({ id: 'e1' }), rec({ id: 'e2' })]).count).toBe(2);
    // Rows without an id are separate completions (never collapsed by timestamp).
    expect(evaluate([rec({ id: null }), rec({ id: null })]).count).toBe(2);
    // Another organisation's rows are never counted or reported against this organisation.
    const foreign = evaluate([rec({ orgRef: 'org-2' })]);
    expect(foreign.count).toBe(0);
    expect(foreign.examined).toBe(0);
    expect(foreign.active).toBe(false);

    const events = [
      rec({ id: 'a', occurredAt: ago(2 * DAY) }),
      rec({ id: 'b', occurredAt: ago(20 * DAY) }),
      rec({ id: 'c', isCancelled: true }),
      rec({ id: 'a', occurredAt: ago(2 * DAY) }),
    ];
    const forward = evaluate(events);
    const reversed = evaluate([...events].reverse());
    expect(reversed).toEqual(forward);
    expect(forward.count).toBe(2);
    expect(forward.excluded.CANCELLED).toBe(1);
    expect(forward.excluded.DUPLICATE).toBe(1);
    expect(forward.examined).toBe(4);
  });

  it('direct exclusion predicate is stable and usable by data-source adapters', () => {
    const def = activeUsageDefinitionFor('PHARMACY')!;
    const bounds = activeUsageWindowBounds(NOW, 30)!;
    const base = rec({ vertical: 'PHARMACY', eventType: 'PHARMACY_SALE_COMPLETED', status: 'DISPENSED' });
    expect(activeUsageExclusionOf(base, def, bounds)).toBeNull();
    expect(activeUsageExclusionOf({ ...base, isCancelled: true }, def, bounds)).toBe('CANCELLED');
    expect(activeUsageExclusionOf({ ...base, eventType: 'ORDER_PAID' }, def, bounds)).toBe('NOT_COMPLETED');
    expect(activeUsageExclusionOf(base, def, bounds, true)).toBe('SYNTHETIC_ORG');
  });
});

describe('D-65 partner-reported completion aggregates (wiring guard)', () => {
  const agg = (o: Partial<Parameters<typeof evaluateCompletionAggregate>[0]> = {}) =>
    evaluateCompletionAggregate({
      vertical: 'CLINIC',
      completionKind: 'CLINIC_COMPLETED_VISIT',
      countInWindow: 4,
      reportedWindowDays: 30,
      windowDays: 30,
      ...o,
    });

  it('admits only the vertical completion kind for the requested 7/30/90-day window', () => {
    const ok = agg();
    expect(ok).toEqual({
      version: ACTIVE_USAGE_DEFINITION_VERSION,
      vertical: 'CLINIC',
      completionEvent: 'CLINICAL_ENCOUNTER_COMPLETED',
      completionKind: 'CLINIC_COMPLETED_VISIT',
      windowDays: 30,
      reportedWindowDays: 30,
      count: 4,
      active: true,
      exclusion: null,
    });
    expect(agg({ completionKind: 'CLINICAL_ENCOUNTER_COMPLETED' }).active).toBe(true);
    for (const d of ACTIVE_USAGE_WINDOW_DAYS) {
      expect(agg({ reportedWindowDays: d, windowDays: d }).active).toBe(true);
    }
    // zero completed workflows is valid data: not active, not excluded
    expect(agg({ countInWindow: 0 })).toEqual(expect.objectContaining({ count: 0, active: false, exclusion: null }));
  });

  it('never counts across windows, never invents a window, and rejects non-completion kinds', () => {
    expect(agg({ reportedWindowDays: 90, windowDays: 30 })).toEqual(expect.objectContaining({ count: 0, active: false, exclusion: 'WINDOW_MISMATCH' }));
    expect(agg({ reportedWindowDays: 14, windowDays: 14 })).toEqual(expect.objectContaining({ count: 0, exclusion: 'UNSUPPORTED_WINDOW' }));
    expect(agg({ reportedWindowDays: null })).toEqual(expect.objectContaining({ count: 0, exclusion: 'WINDOW_UNPROVEN' }));
    expect(agg({ reportedWindowDays: undefined })).toEqual(expect.objectContaining({ count: 0, exclusion: 'WINDOW_UNPROVEN' }));
    // another vertical's workflow kind (or a generic "booking" kind) is not this vertical's completion
    expect(agg({ completionKind: 'DENTAL_VISIT_COMPLETED' })).toEqual(expect.objectContaining({ count: 0, active: false, exclusion: 'NOT_COMPLETION_EVENT' }));
    expect(agg({ completionKind: 'CLINIC_BOOKING_CONFIRMED' })).toEqual(expect.objectContaining({ count: 0, exclusion: 'NOT_COMPLETION_EVENT' }));
    expect(agg({ completionKind: null })).toEqual(expect.objectContaining({ count: 0, exclusion: 'NOT_COMPLETION_EVENT' }));
    expect(agg({ vertical: 'casino' })).toEqual(expect.objectContaining({ count: 0, active: false, exclusion: 'UNKNOWN_VERTICAL' }));
    expect(agg({ syntheticOrg: true })).toEqual(expect.objectContaining({ count: 0, active: false, exclusion: 'SYNTHETIC_ORG' }));
    for (const bad of [-1, 1.5, Number.NaN, null, undefined]) {
      expect(agg({ countInWindow: bad as never })).toEqual(expect.objectContaining({ count: 0, active: false, exclusion: 'INVALID_COUNT' }));
    }
  });

  it('maps every vertical to exactly one signed partner workflow kind', () => {
    for (const d of ACTIVE_USAGE_DEFINITIONS) {
      const r = agg({
        vertical: d.vertical,
        completionKind: d.completionEventAliases[0],
      });
      expect(r.exclusion).toBeNull();
      expect(r.active).toBe(true);
      expect(r.vertical).toBe(d.vertical);
    }
  });
});

describe('D-65 portfolio active-usage snapshot (7/30/90)', () => {
  const clinic = (orgRef: string, id: string, at: string): ActiveUsageRecord => rec({ orgRef, id, occurredAt: at });
  const orgs: ActiveUsageOrgInput[] = [
    { orgRef: 'clinic-1', vertical: 'CLINIC', events: [clinic('clinic-1', 'c1', ago(3 * DAY))] },
    { orgRef: 'clinic-2', vertical: 'CLINIC', events: [clinic('clinic-2', 'c2', ago(20 * DAY))] },
    { orgRef: 'clinic-old', vertical: 'CLINIC', events: [clinic('clinic-old', 'c3', ago(60 * DAY))] },
    { orgRef: 'pharmacy-1', vertical: 'PHARMACY', events: [rec({ id: 'p1', orgRef: 'pharmacy-1', vertical: 'PHARMACY', eventType: 'PHARMACY_SALE_COMPLETED', status: 'DISPENSED', occurredAt: ago(2 * DAY) })] },
    { orgRef: 'pharmacy-paid-only', vertical: 'PHARMACY', events: [rec({ id: 'p2', orgRef: 'pharmacy-paid-only', vertical: 'PHARMACY', eventType: 'PHARMACY_SALE_COMPLETED', status: 'PAID', occurredAt: ago(2 * DAY) })] },
    { orgRef: 'lab-1', vertical: 'LAB', events: [rec({ id: 'l1', orgRef: 'lab-1', vertical: 'LAB', eventType: 'LAB_RESULT_RELEASED', status: 'RESULT_RELEASED', occurredAt: ago(10 * DAY) })] },
    { orgRef: 'dental-1', vertical: 'DENTAL', events: [rec({ id: 'd1', orgRef: 'dental-1', vertical: 'DENTAL', eventType: 'DENTAL_VISIT_COMPLETED', status: 'COMPLETED', occurredAt: ago(3 * DAY) })] },
    { orgRef: 'radiology-1', vertical: 'RADIOLOGY', events: [rec({ id: 'r1', orgRef: 'radiology-1', vertical: 'RADIOLOGY', eventType: 'RADIOLOGY_EXAMINATION_COMPLETED', status: 'REPORT_RELEASED', occurredAt: ago(3 * DAY) })] },
    { orgRef: 'nurse-1', vertical: 'HOME_NURSING', events: [rec({ id: 'n1', orgRef: 'nurse-1', vertical: 'NURSING', eventType: 'NURSING_CARE_VISIT_COMPLETED', status: 'COMPLETED', occurredAt: ago(3 * DAY) })] },
    { orgRef: 'synth-org-a', vertical: 'CLINIC', syntheticOrg: true, events: [clinic('synth-org-a', 's1', ago(1 * DAY))] },
    { orgRef: 'unknown-1', vertical: 'PHYSIO', events: [] },
  ];
  const snap = buildActiveUsageSnapshot(orgs, NOW);

  it('is versioned and reports each window with all six verticals', () => {
    expect(snap.version).toBe(ACTIVE_USAGE_DEFINITION_VERSION);
    expect(snap.generatedAt).toBe(NOW.toISOString());
    expect(snap.windows.map((w) => w.windowDays)).toEqual([7, 30, 90]);
    for (const w of snap.windows) expect(Object.keys(w.byVertical)).toEqual([...ACTIVE_USAGE_VERTICALS]);
    expect(snap.excludedOrgs).toEqual({ unknownVertical: 1, synthetic: 1 });
  });

  it('counts active organisations per vertical per window from completed transactions only', () => {
    const w7 = snap.windows.find((w) => w.windowDays === 7)!;
    const w30 = snap.windows.find((w) => w.windowDays === 30)!;
    const w90 = snap.windows.find((w) => w.windowDays === 90)!;

    // 7 days: clinic-1 only; pharmacy-paid-only is not completed; all four other verticals count their completion.
    expect(w7.byVertical.CLINIC).toEqual({ orgs: 3, activeOrgs: 1, qualifyingEvents: 1 });
    expect(w7.byVertical.PHARMACY).toEqual({ orgs: 2, activeOrgs: 1, qualifyingEvents: 1 });
    expect(w7.byVertical.DENTAL.activeOrgs).toBe(1);
    expect(w7.byVertical.RADIOLOGY.activeOrgs).toBe(1);
    expect(w7.byVertical.NURSE.activeOrgs).toBe(1);
    expect(w7.byVertical.LAB.activeOrgs).toBe(0);
    expect(w7.activeOrgs).toBe(5);

    // 30 days adds clinic-2 (20d) and lab-1 (10d).
    expect(w30.byVertical.CLINIC).toEqual({ orgs: 3, activeOrgs: 2, qualifyingEvents: 2 });
    expect(w30.byVertical.LAB).toEqual({ orgs: 1, activeOrgs: 1, qualifyingEvents: 1 });
    expect(w30.activeOrgs).toBe(7);
    expect(w30.byVertical.PHARMACY.activeOrgs).toBe(1);

    // 90 days adds clinic-old (60d).
    expect(w90.byVertical.CLINIC).toEqual({ orgs: 3, activeOrgs: 3, qualifyingEvents: 3 });
    expect(w90.activeOrgs).toBe(8);
    // the synthetic organisation and the unknown vertical never appear anywhere
    expect(w90.byVertical.CLINIC.orgs).toBe(3);
  });

  it('is deterministic and independent of input order', () => {
    expect(buildActiveUsageSnapshot([...orgs].reverse(), NOW)).toEqual(snap);
    expect(buildActiveUsageSnapshot(orgs, NOW)).toEqual(snap);
  });
});
