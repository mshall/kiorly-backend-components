/**
 * D-73 — deterministic support workload / reopen-rate / resolution-quality / customer-satisfaction
 * measurement, with explicit evidence-required flags for staffing capacity, seasonality and deflection.
 * Pure unit tests: no database, no clock reads (the clock is passed in).
 */
import { describe, expect, it } from '@jest/globals';
import {
  SUPPORT_DEFLECTION_REQUIRED_EVIDENCE,
  SUPPORT_SEASONALITY_REQUIRED_EVIDENCE,
  SUPPORT_STAFFING_CAPACITY_REQUIRED_EVIDENCE,
  SUPPORT_WORKLOAD_DEFINITION_VERSION,
  SUPPORT_WORKLOAD_MIN_RESOLVED_SAMPLE,
  SUPPORT_WORKLOAD_POLICY,
  isSupportTicketActiveStatus,
  isSupportTicketReopen,
  isSupportTicketResolvedStatus,
  measureSupportWorkload,
  supportCapacityEvidenceBlocks,
  type SupportWorkloadTicket,
} from './support-workload';

const NOW = new Date('2026-12-19T12:00:00.000Z');
const ticket = (over: Partial<SupportWorkloadTicket> = {}): SupportWorkloadTicket => ({
  id: over.id ?? 't',
  status: 'OPEN',
  priority: 'NORMAL',
  queue: 'GENERAL',
  assigneeSub: null,
  reopenCount: 0,
  ...over,
});

/** Build N ever-resolved tickets: `clean` resolved without reopen, the rest reopened the given counts. */
function resolvedFixture(clean: number, reopenedCounts: number[]): SupportWorkloadTicket[] {
  const rows: SupportWorkloadTicket[] = [];
  for (let i = 0; i < clean; i += 1) rows.push(ticket({ id: `clean_${i}`, status: i % 2 === 0 ? 'RESOLVED' : 'CLOSED', reopenCount: 0 }));
  reopenedCounts.forEach((n, i) => rows.push(ticket({ id: `reopened_${i}`, status: 'OPEN', reopenCount: n })));
  return rows;
}

describe('D-73 definition + reopen detection', () => {
  it('pins the version and policy constants', () => {
    expect(SUPPORT_WORKLOAD_DEFINITION_VERSION).toBe('2026-12-19.v1');
    expect(SUPPORT_WORKLOAD_POLICY).toMatchObject({
      version: '2026-12-19.v1',
      activeStatuses: ['OPEN', 'IN_PROGRESS'],
      resolvedStatuses: ['RESOLVED', 'CLOSED'],
      minResolvedSample: 10,
      minSatisfactionResponses: 10,
      rateDecimals: 4,
      satisfactionDecimals: 2,
    });
    expect(SUPPORT_WORKLOAD_MIN_RESOLVED_SAMPLE).toBe(10);
  });

  it('recognises active and resolved statuses case-insensitively and refuses anything else', () => {
    expect(isSupportTicketActiveStatus(' open ')).toBe(true);
    expect(isSupportTicketActiveStatus('in_progress')).toBe(true);
    expect(isSupportTicketActiveStatus('RESOLVED')).toBe(false);
    expect(isSupportTicketResolvedStatus('Closed')).toBe(true);
    expect(isSupportTicketResolvedStatus('resolved')).toBe(true);
    expect(isSupportTicketResolvedStatus('OPEN')).toBe(false);
    expect(isSupportTicketActiveStatus('PENDING')).toBe(false);
    expect(isSupportTicketResolvedStatus(undefined)).toBe(false);
  });

  it('counts a reopen only for RESOLVED/CLOSED → OPEN/IN_PROGRESS', () => {
    expect(isSupportTicketReopen('RESOLVED', 'OPEN')).toBe(true);
    expect(isSupportTicketReopen('RESOLVED', 'IN_PROGRESS')).toBe(true);
    expect(isSupportTicketReopen('CLOSED', 'OPEN')).toBe(true);
    expect(isSupportTicketReopen('closed', ' in_progress ')).toBe(true);
    expect(isSupportTicketReopen('OPEN', 'IN_PROGRESS')).toBe(false);
    expect(isSupportTicketReopen('IN_PROGRESS', 'RESOLVED')).toBe(false);
    expect(isSupportTicketReopen('RESOLVED', 'CLOSED')).toBe(false);
    expect(isSupportTicketReopen('RESOLVED', 'RESOLVED')).toBe(false);
    expect(isSupportTicketReopen('CLOSED', 'CLOSED')).toBe(false);
    expect(isSupportTicketReopen('PENDING', 'OPEN')).toBe(false);
    expect(isSupportTicketReopen('RESOLVED', 'PENDING')).toBe(false);
  });
});

describe('D-73 actual workload', () => {
  it('counts the tickets that are actually open, by queue, priority and assignee — never resolved or unknown rows', () => {
    const rows: SupportWorkloadTicket[] = [
      ticket({ id: 'a', status: 'OPEN', priority: 'HIGH', queue: 'BOOKING', assigneeSub: 'agent_a' }),
      ticket({ id: 'b', status: 'OPEN', priority: 'NORMAL', queue: 'BOOKING', assigneeSub: null }),
      ticket({ id: 'c', status: 'OPEN', priority: 'NORMAL', queue: 'PAYMENT', assigneeSub: 'agent_b' }),
      ticket({ id: 'd', status: 'IN_PROGRESS', priority: 'NORMAL', queue: 'PAYMENT', assigneeSub: 'agent_a' }),
      ticket({ id: 'e', status: 'IN_PROGRESS', priority: 'HIGH', queue: 'TECHNICAL', assigneeSub: null }),
      ticket({ id: 'f', status: 'RESOLVED', priority: 'NORMAL', queue: 'GENERAL', assigneeSub: 'agent_a' }),
      ticket({ id: 'g', status: 'CLOSED', priority: 'LOW', queue: 'GENERAL', assigneeSub: 'agent_b' }),
      ticket({ id: 'h', status: 'PENDING', priority: 'HIGH', queue: 'GENERAL', assigneeSub: 'agent_a' }),
    ];
    const report = measureSupportWorkload(rows, { now: NOW });
    expect(report.actualWorkload).toMatchObject({
      status: 'MEASURED',
      basis: 'TICKETS_CURRENTLY_OPEN_OR_IN_PROGRESS',
      total: 5,
      open: 3,
      inProgress: 2,
      assigned: 3,
      unassigned: 2,
      highPriority: 2,
    });
    expect(report.actualWorkload.byQueue).toEqual({
      BOOKING: { total: 2, open: 2, inProgress: 0, unassigned: 1, highPriority: 1 },
      PAYMENT: { total: 2, open: 1, inProgress: 1, unassigned: 0, highPriority: 0 },
      TECHNICAL: { total: 1, open: 0, inProgress: 1, unassigned: 1, highPriority: 1 },
    });
    expect(report.actualWorkload.byAssignee).toEqual({
      agent_a: { total: 2, highPriority: 1 },
      agent_b: { total: 1, highPriority: 0 },
    });
    expect(report.sample).toEqual({ ticketsRead: 8, truncated: false, complete: true, otherStatusTickets: 1 });
  });

  it('returns zeroed workload (not a fabricated estimate) for an empty sample', () => {
    const report = measureSupportWorkload([], { now: NOW });
    expect(report.actualWorkload).toMatchObject({ status: 'MEASURED', total: 0, open: 0, inProgress: 0, assigned: 0, unassigned: 0, highPriority: 0 });
    expect(report.actualWorkload.byQueue).toEqual({});
    expect(report.actualWorkload.byAssignee).toEqual({});
    expect(report.reopen).toMatchObject({ status: 'INSUFFICIENT_SAMPLE', reopenRate: null, reopenedTickets: 0, reopenEvents: 0, everResolvedTickets: 0 });
  });
});

describe('D-73 reopen rate and resolution quality', () => {
  it('counts reopened tickets and reopen events inside the ever-resolved denominator', () => {
    const rows: SupportWorkloadTicket[] = [
      ...resolvedFixture(8, [1, 2]),
      ticket({ id: 'plain_open', status: 'OPEN', reopenCount: 0 }),
      ticket({ id: 'plain_progress', status: 'IN_PROGRESS', reopenCount: 0 }),
    ];
    const report = measureSupportWorkload(rows, { now: NOW });
    expect(report.reopen).toMatchObject({
      status: 'MEASURED',
      reopenedTickets: 2,
      reopenEvents: 3,
      everResolvedTickets: 10,
      reopenRate: 0.2,
      sample: 10,
      minSample: 10,
      evidence: 'STORED_REOPEN_COUNT_FORWARD_ONLY',
    });
    // 8 clean resolutions (7 RESOLVED + 1 CLOSED) out of 10 ever resolved; reopened rows are never "clean".
    expect(report.resolutionQuality).toMatchObject({
      status: 'MEASURED',
      cleanResolvedTickets: 8,
      everResolvedTickets: 10,
      firstPassResolutionRate: 0.8,
      sample: 10,
      minSample: 10,
      verifiedByCustomer: false,
      basis: 'TICKET_STATUS_AND_REOPEN_HISTORY',
    });
    // Both reopened tickets are currently OPEN: real current workload too.
    expect(report.actualWorkload.total).toBe(4);
  });

  it('treats a ticket that was reopened and resolved again as reopened, not clean', () => {
    const rows: SupportWorkloadTicket[] = [
      ...resolvedFixture(9, [1]),
      ticket({ id: 're_resolved', status: 'RESOLVED', reopenCount: 2 }),
      ticket({ id: 'closed_clean', status: 'CLOSED', reopenCount: 0 }),
    ];
    const report = measureSupportWorkload(rows, { now: NOW });
    expect(report.reopen.reopenedTickets).toBe(2);
    expect(report.reopen.reopenEvents).toBe(3);
    expect(report.reopen.everResolvedTickets).toBe(12);
    expect(report.reopen.reopenRate).toBe(0.1667);
    expect(report.resolutionQuality.cleanResolvedTickets).toBe(10);
    expect(report.resolutionQuality.firstPassResolutionRate).toBe(0.8333);
  });

  it('withholds both rates below the minimum resolved sample (never a misleading rate)', () => {
    const report = measureSupportWorkload(resolvedFixture(8, [1]), { now: NOW });
    expect(report.reopen).toMatchObject({ status: 'INSUFFICIENT_SAMPLE', reopenedTickets: 1, reopenEvents: 1, everResolvedTickets: 9, reopenRate: null });
    expect(report.resolutionQuality).toMatchObject({ status: 'INSUFFICIENT_SAMPLE', cleanResolvedTickets: 8, firstPassResolutionRate: null });
    // Counts are still reported; only the rate is withheld.
    expect(report.resolutionQuality.everResolvedTickets).toBe(9);
  });

  it('honours an explicit minimum sample and refuses invalid thresholds', () => {
    const rows = resolvedFixture(1, [1]);
    const report = measureSupportWorkload(rows, { now: NOW, minResolvedSample: 2 });
    expect(report.reopen).toMatchObject({ status: 'MEASURED', sample: 2, minSample: 2, reopenRate: 0.5 });
    expect(report.resolutionQuality).toMatchObject({ status: 'MEASURED', firstPassResolutionRate: 0.5 });
    expect(() => measureSupportWorkload(rows, { now: NOW, minResolvedSample: 0 })).toThrow(RangeError);
    expect(() => measureSupportWorkload(rows, { now: NOW, minResolvedSample: 1.5 })).toThrow(RangeError);
  });

  it('sanitises corrupt reopen counters (negative, fractional, NaN, missing) instead of inflating a rate', () => {
    const rows: SupportWorkloadTicket[] = [
      ...resolvedFixture(9, []),
      ticket({ id: 'neg', status: 'RESOLVED', reopenCount: -3 }),
      ticket({ id: 'frac', status: 'OPEN', reopenCount: 1.9 }),
      ticket({ id: 'nan', status: 'RESOLVED', reopenCount: Number.NaN }),
      ticket({ id: 'missing', status: 'RESOLVED', reopenCount: undefined }),
    ];
    const report = measureSupportWorkload(rows, { now: NOW });
    expect(report.reopen.reopenedTickets).toBe(1);
    expect(report.reopen.reopenEvents).toBe(1);
    expect(report.reopen.everResolvedTickets).toBe(13);
    expect(report.resolutionQuality.cleanResolvedTickets).toBe(12);
  });

  it('keeps counts for a status outside the known set when its reopen counter proves an earlier resolution', () => {
    const rows = [...resolvedFixture(10, []), ticket({ id: 'strange', status: 'PENDING', reopenCount: 1 })];
    const report = measureSupportWorkload(rows, { now: NOW });
    expect(report.reopen.reopenedTickets).toBe(1);
    expect(report.reopen.everResolvedTickets).toBe(11);
    expect(report.actualWorkload.total).toBe(0);
    expect(report.sample.otherStatusTickets).toBe(0);
  });
});

describe('D-73 partial samples are reported, never hidden', () => {
  it('marks workload and rates PARTIAL_SAMPLE when the caller hit its row cap', () => {
    const report = measureSupportWorkload(resolvedFixture(8, [1, 2]), { now: NOW, truncated: true });
    expect(report.sample).toMatchObject({ ticketsRead: 10, truncated: true, complete: false });
    expect(report.actualWorkload.status).toBe('PARTIAL_SAMPLE');
    expect(report.reopen).toMatchObject({ status: 'PARTIAL_SAMPLE', reopenRate: 0.2 });
    expect(report.resolutionQuality.status).toBe('PARTIAL_SAMPLE');
    expect(report.resolutionQuality.firstPassResolutionRate).toBe(0.8);
  });

  it('still withholds rates when a partial sample is also below the minimum', () => {
    const report = measureSupportWorkload(resolvedFixture(3, [1]), { now: NOW, truncated: true });
    expect(report.reopen).toMatchObject({ status: 'INSUFFICIENT_SAMPLE', reopenRate: null });
    expect(report.actualWorkload.status).toBe('PARTIAL_SAMPLE');
  });
});

describe('D-73 customer satisfaction', () => {
  it('is UNAVAILABLE (value null, never zero) when no satisfaction response exists', () => {
    const report = measureSupportWorkload(resolvedFixture(10, []), { now: NOW });
    expect(report.customerSatisfaction).toEqual({
      status: 'UNAVAILABLE',
      value: null,
      responses: 0,
      validResponses: 0,
      excludedInvalid: 0,
      minResponses: 10,
      scale: '1-5',
      reason: 'NO_SATISFACTION_RECORDED',
    });
  });

  it('withholds the mean below ten valid responses', () => {
    const report = measureSupportWorkload([], { now: NOW, satisfactionResponses: [5, 5, 4, 4, 3, 5, 4, 5, 3] });
    expect(report.customerSatisfaction).toMatchObject({
      status: 'INSUFFICIENT_SAMPLE',
      value: null,
      responses: 9,
      validResponses: 9,
      minResponses: 10,
      reason: 'BELOW_MIN_SAMPLE',
    });
  });

  it('publishes the mean on at least ten valid responses, excluding out-of-range and non-numeric input', () => {
    const valid = [5, 5, 5, 5, 5, 4, 4, 4, 4, 4]; // sum 45 → 4.5
    const report = measureSupportWorkload([], {
      now: NOW,
      satisfactionResponses: [...valid, 0, 6, -1, Number.NaN, 'n/a', null, undefined],
    });
    expect(report.customerSatisfaction).toMatchObject({
      status: 'MEASURED',
      value: 4.5,
      responses: 17,
      validResponses: 10,
      excludedInvalid: 7,
      reason: null,
    });
  });

  it('rounds the mean to two decimals and refuses invalid minimum samples', () => {
    const report = measureSupportWorkload([], {
      now: NOW,
      satisfactionResponses: [5, 5, 5, 5, 5, 5, 5, 5, 5, 4, 4], // 53 / 11 = 4.8181… → 4.82
    });
    expect(report.customerSatisfaction.value).toBe(4.82);
    expect(() => measureSupportWorkload([], { now: NOW, minSatisfactionResponses: 0 })).toThrow(RangeError);
  });
});

describe('D-73 staffing capacity, seasonality and deflection are NEVER claimed without evidence', () => {
  it('stays UNPROVEN with null claims even under a large, heavily reopened ticket history', () => {
    const rows: SupportWorkloadTicket[] = [];
    for (let i = 0; i < 300; i += 1) {
      rows.push(ticket({ id: `c${i}`, status: i % 3 === 0 ? 'CLOSED' : 'RESOLVED', reopenCount: i % 5 === 0 ? 2 : 0 }));
    }
    for (let i = 0; i < 100; i += 1) rows.push(ticket({ id: `o${i}`, status: 'OPEN', priority: 'HIGH', queue: 'BOOKING', assigneeSub: 'agent_a' }));
    const report = measureSupportWorkload(rows, { now: NOW });
    expect(report.staffingCapacity).toMatchObject({
      status: 'UNPROVEN',
      evidenceRequired: true,
      claim: null,
    });
    expect(report.staffingCapacity.reason).toContain('NO_STAFFING_CAPACITY_EVIDENCE');
    expect(report.staffingCapacity.requiredEvidence).toEqual([...SUPPORT_STAFFING_CAPACITY_REQUIRED_EVIDENCE]);
    expect(report.seasonality).toMatchObject({ status: 'UNPROVEN', evidenceRequired: true, signal: null });
    expect(report.seasonality.requiredEvidence).toEqual([...SUPPORT_SEASONALITY_REQUIRED_EVIDENCE]);
    expect(report.deflection).toMatchObject({ status: 'UNPROVEN', evidenceRequired: true, rate: null });
    expect(report.deflection.requiredEvidence).toEqual([...SUPPORT_DEFLECTION_REQUIRED_EVIDENCE]);
    // No hidden numeric capacity surface anywhere in the evidence blocks.
    expect(Object.keys(report.staffingCapacity)).not.toContain('capacityPerAgent');
    expect(report.staffingCapacity.claim).toBeNull();
    expect(report.seasonality.signal).toBeNull();
    expect(report.deflection.rate).toBeNull();
  });

  it('returns frozen evidence blocks that a caller cannot turn into a capacity claim', () => {
    const blocks = supportCapacityEvidenceBlocks();
    expect(Object.isFrozen(blocks.staffingCapacity)).toBe(true);
    expect(Object.isFrozen(blocks.staffingCapacity.requiredEvidence)).toBe(true);
    expect(Object.isFrozen(blocks.seasonality)).toBe(true);
    expect(Object.isFrozen(blocks.deflection)).toBe(true);
    const report = measureSupportWorkload([], { now: NOW });
    expect(report.staffingCapacity).toBe(blocks.staffingCapacity);
    expect(report.seasonality).toBe(blocks.seasonality);
    expect(report.deflection).toBe(blocks.deflection);
  });
});

describe('D-73 determinism and purity', () => {
  it('is deterministic for the same input and clock, and does not mutate its input', () => {
    const rows = [...resolvedFixture(8, [1, 2]), ticket({ id: 'open', status: 'OPEN', priority: 'HIGH', queue: 'BOOKING', assigneeSub: 'agent_a' })];
    const snapshot = JSON.stringify(rows);
    const a = measureSupportWorkload(rows, { now: NOW, satisfactionResponses: [5, 4, 5, 4, 5, 4, 5, 4, 5, 4] });
    const b = measureSupportWorkload(rows, { now: NOW, satisfactionResponses: [5, 4, 5, 4, 5, 4, 5, 4, 5, 4] });
    expect(a).toEqual(b);
    expect(JSON.stringify(rows)).toBe(snapshot);
    expect(a.definitionVersion).toBe(SUPPORT_WORKLOAD_DEFINITION_VERSION);
    expect(a.generatedAt).toBe('2026-12-19T12:00:00.000Z');
    expect(a.basis).toBe('MEASURED_TICKET_ROWS');
  });

  it('refuses an invalid clock instead of silently falling back', () => {
    expect(() => measureSupportWorkload([], { now: 'not-a-date' })).toThrow(RangeError);
    expect(() => measureSupportWorkload([], { now: new Date(Number.NaN) })).toThrow(RangeError);
  });
});
