/**
 * D-72 — central versioned support root-cause taxonomy + deterministic recurrence policy.
 * Valid taxonomy code accepted; unknown / empty refused; only PRODUCT_DEFECT causes defect-linkable;
 * recurrence threshold/window pure rules.
 */
import { describe, expect, it } from '@jest/globals';
import { SUPPORT_QUEUES } from '../enterprise-ops/support-ops';
import {
  SUPPORT_RECURRENCE_POLICY,
  SUPPORT_RECURRENCE_THRESHOLD,
  SUPPORT_RECURRENCE_WINDOW_DAYS,
  SUPPORT_ROOT_CAUSE_CATEGORIES,
  SUPPORT_ROOT_CAUSE_TAXONOMY,
  SUPPORT_ROOT_CAUSE_TAXONOMY_VERSION,
  SUPPORT_ROOT_CAUSES,
  assessSupportRecurrence,
  isDefectLinkableSupportRootCause,
  normalizeSupportRootCauseInput,
  supportRecurrenceWindowStart,
  supportRootCauseByCode,
  validateSupportRootCauseCode,
} from './support-root-cause';

const NOW = '2026-12-19T12:00:00.000Z';

describe('D-72 central support root-cause taxonomy', () => {
  it('is one versioned taxonomy: unique canonical codes, valid categories, non-empty labels, queues mapped to OPS-06', () => {
    expect(SUPPORT_ROOT_CAUSE_TAXONOMY_VERSION).toBe('2026-12-19.v1');
    expect(SUPPORT_ROOT_CAUSE_TAXONOMY.version).toBe(SUPPORT_ROOT_CAUSE_TAXONOMY_VERSION);
    expect(SUPPORT_ROOT_CAUSE_TAXONOMY.causes).toBe(SUPPORT_ROOT_CAUSES);
    expect(SUPPORT_ROOT_CAUSE_TAXONOMY.categories).toBe(SUPPORT_ROOT_CAUSE_CATEGORIES);
    expect(SUPPORT_ROOT_CAUSE_TAXONOMY.recurrence).toEqual({ threshold: SUPPORT_RECURRENCE_THRESHOLD, windowDays: SUPPORT_RECURRENCE_WINDOW_DAYS });
    expect(SUPPORT_ROOT_CAUSE_TAXONOMY.recurrence).toEqual(SUPPORT_RECURRENCE_POLICY);

    const codes = SUPPORT_ROOT_CAUSES.map((c) => c.code);
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes.length).toBeGreaterThanOrEqual(10);
    for (const cause of SUPPORT_ROOT_CAUSES) {
      expect(cause.code).toMatch(/^[A-Z][A-Z0-9_]*$/);
      expect(SUPPORT_ROOT_CAUSE_CATEGORIES).toContain(cause.category);
      expect(cause.label.trim().length).toBeGreaterThan(5);
      expect(cause.queues.length).toBeGreaterThan(0);
      for (const q of cause.queues) expect(SUPPORT_QUEUES).toContain(q as (typeof SUPPORT_QUEUES)[number]);
    }
    // Every documented category has at least one code, and the existing OPS-06 queues are all covered by the mapping.
    for (const category of SUPPORT_ROOT_CAUSE_CATEGORIES) {
      expect(SUPPORT_ROOT_CAUSES.some((c) => c.category === category)).toBe(true);
    }
    for (const queue of SUPPORT_QUEUES) {
      expect(SUPPORT_ROOT_CAUSES.some((c) => c.queues.includes(queue))).toBe(true);
    }
  });

  it('accepts a valid taxonomy code (trimmed, case-insensitive) and returns its category + version', () => {
    const r = validateSupportRootCauseCode('DEFECT_BOOKING_FLOW');
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error('expected valid');
    expect(r.code).toBe('DEFECT_BOOKING_FLOW');
    expect(r.cause.code).toBe('DEFECT_BOOKING_FLOW');
    expect(r.cause.category).toBe('PRODUCT_DEFECT');
    expect(r.taxonomyVersion).toBe(SUPPORT_ROOT_CAUSE_TAXONOMY_VERSION);

    const loose = validateSupportRootCauseCode('  data_mismatch  ');
    expect(loose.ok).toBe(true);
    if (!loose.ok) throw new Error('expected valid');
    expect(loose.code).toBe('DATA_MISMATCH');
    expect(loose.cause.category).toBe('DATA_QUALITY');

    expect(normalizeSupportRootCauseInput(' defect_interface ')).toBe('DEFECT_INTERFACE');
    expect(supportRootCauseByCode('defect_interface')?.category).toBe('PRODUCT_DEFECT');
    expect(supportRootCauseByCode('NOT_A_CODE')).toBeNull();
    expect(supportRootCauseByCode(null)).toBeNull();
  });

  it('refuses an unknown taxonomy code and empty / non-string input (fail closed)', () => {
    const unknown = validateSupportRootCauseCode('BUG_SOMETHING_ELSE');
    expect(unknown).toEqual({ ok: false, reason: 'UNKNOWN', input: 'BUG_SOMETHING_ELSE' });
    expect(validateSupportRootCauseCode('PRODUCT_DEFECT')).toMatchObject({ ok: false, reason: 'UNKNOWN' });
    expect(validateSupportRootCauseCode('defect_booking_flow ')).toMatchObject({ ok: true });
    expect(validateSupportRootCauseCode(' defect_booking_flow_extra ')).toMatchObject({ ok: false, reason: 'UNKNOWN' });

    for (const empty of ['', '   ', null, undefined, 42, {}, []]) {
      expect(validateSupportRootCauseCode(empty)).toEqual({ ok: false, reason: 'MISSING', input: null });
    }
    // An unknown code never resolves to a default / OTHER fallback.
    expect(validateSupportRootCauseCode('OTHER')).toMatchObject({ ok: false, reason: 'UNKNOWN' });
    expect(validateSupportRootCauseCode('UNKNOWN')).toMatchObject({ ok: false, reason: 'UNKNOWN' });
  });

  it('marks ONLY PRODUCT_DEFECT-category causes as defect-linkable', () => {
    const defects = SUPPORT_ROOT_CAUSES.filter((c) => isDefectLinkableSupportRootCause(c));
    expect(defects.length).toBeGreaterThan(0);
    expect(defects.every((c) => c.category === 'PRODUCT_DEFECT')).toBe(true);
    expect(defects.map((c) => c.code)).toContain('DEFECT_BOOKING_FLOW');
    for (const cause of SUPPORT_ROOT_CAUSES) {
      expect(isDefectLinkableSupportRootCause(cause)).toBe(cause.category === 'PRODUCT_DEFECT');
    }
    const nonDefect = SUPPORT_ROOT_CAUSES.find((c) => c.category !== 'PRODUCT_DEFECT');
    expect(nonDefect).toBeDefined();
    expect(isDefectLinkableSupportRootCause(nonDefect)).toBe(false);
    expect(isDefectLinkableSupportRootCause('PRODUCT_DEFECT')).toBe(true);
    expect(isDefectLinkableSupportRootCause('DATA_QUALITY')).toBe(false);
    expect(isDefectLinkableSupportRootCause(null)).toBe(false);
    expect(isDefectLinkableSupportRootCause(undefined)).toBe(false);
  });
});

describe('D-72 support recurrence policy', () => {
  it('uses a threshold of 3 tickets in a trailing inclusive 30-day window', () => {
    expect(SUPPORT_RECURRENCE_THRESHOLD).toBe(3);
    expect(SUPPORT_RECURRENCE_WINDOW_DAYS).toBe(30);
    expect(SUPPORT_RECURRENCE_POLICY).toEqual({ threshold: 3, windowDays: 30 });
    expect(supportRecurrenceWindowStart(NOW)).toEqual(new Date('2026-11-19T12:00:00.000Z'));
    expect(supportRecurrenceWindowStart(new Date(NOW), 7)).toEqual(new Date('2026-12-12T12:00:00.000Z'));
    expect(() => supportRecurrenceWindowStart('not-a-date')).toThrow(RangeError);
  });

  it('is recurring only at or above the threshold; counts below threshold never link', () => {
    const below = assessSupportRecurrence(2, NOW);
    expect(below).toEqual({
      count: 2,
      threshold: 3,
      windowDays: 30,
      recurring: false,
      windowStart: '2026-11-19T12:00:00.000Z',
    });
    const at = assessSupportRecurrence(3, NOW);
    expect(at.recurring).toBe(true);
    expect(at.count).toBe(3);
    expect(assessSupportRecurrence(9, NOW).recurring).toBe(true);
    // Defensive: negative / non-finite counts degrade to 0 and are never recurring.
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(assessSupportRecurrence(bad, NOW)).toMatchObject({ count: 0, recurring: false });
    }
    expect(assessSupportRecurrence(1.9, NOW)).toMatchObject({ count: 1, recurring: false });
  });

  it('respects an explicit policy override (threshold and window)', () => {
    const custom = { threshold: 5, windowDays: 14 };
    expect(assessSupportRecurrence(4, NOW, custom)).toEqual({
      count: 4,
      threshold: 5,
      windowDays: 14,
      recurring: false,
      windowStart: '2026-12-05T12:00:00.000Z',
    });
    expect(assessSupportRecurrence(5, NOW, custom).recurring).toBe(true);
  });
});
