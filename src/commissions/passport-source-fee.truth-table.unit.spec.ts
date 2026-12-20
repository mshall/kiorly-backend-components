/**
 * PASSPORT_SCALE_01 (ps-08): truth table "source of booking vs fee", enumerated exhaustively against the REAL calculator.
 * The oracle below is written independently from the implementation (rules from the Part A delivery block and the commission policy):
 *   - a direct Kiorly booking never accrues a commission, whether or not the patient is known to the facility;
 *   - a marketplace booking accrues only on COMPLETED_PAID, only for a patient not yet known to the facility;
 *   - cancellation and no-show never accrue; a full refund reverses exactly what was accrued; nothing else changes the fee.
 * Synthetic amounts only.
 */
import {
  EG_MARKETPLACE_DRAFTS,
  EGP,
  calculateMarketplaceCommission,
  type MxBookingSource,
  type MxEvent,
  type MxRuleRow,
  type MxService,
} from './marketplace-commission';

const at = new Date('2026-12-17T12:00:00.000Z');
const MARKETPLACE: MxBookingSource = 'KIORLY_MARKETPLACE';
const DIRECT: MxBookingSource = 'KIORLY_DIRECT';

const rows: MxRuleRow[] = EG_MARKETPLACE_DRAFTS.map((d, i) => ({
  id: `mcr_${i}`, version: 1, status: 'ACTIVE', scope: 'MARKET', scopeRef: null, ruleKey: d.ruleKey, market: d.market, service: d.service,
  bookingSource: d.bookingSource, visitKind: d.visitKind, percentBps: d.percentBps, capMinor: d.capMinor, requiresPackageCap: d.requiresPackageCap,
  eligibilityNote: d.eligibilityNote, effectiveFrom: new Date('2026-01-01T00:00:00.000Z'), effectiveTo: null,
}));

type Klass = 'ZERO' | 'COMMISSION' | 'REVERSE_PRIOR';
function oracle(source: MxBookingSource, known: boolean, event: MxEvent): Klass {
  if (event === 'CANCELLED' || event === 'NO_SHOW') return 'ZERO';
  if (event === 'REFUND_FULL' || event === 'REFUND_PARTIAL') return 'REVERSE_PRIOR';
  if (source === DIRECT) return 'ZERO';
  return known ? 'ZERO' : 'COMMISSION';
}

const SERVICES: MxService[] = ['CLINIC_IN_PERSON', 'DENTAL_IN_PERSON'];
const SOURCES = [DIRECT, MARKETPLACE];
const EVENTS: MxEvent[] = ['COMPLETED_PAID', 'CANCELLED', 'NO_SHOW', 'REFUND_FULL'];

describe('passport truth table: booking source vs fee (real calculator)', () => {
  const table: Array<{ service: MxService; source: MxBookingSource; known: boolean; event: MxEvent }> = [];
  for (const service of SERVICES) for (const source of SOURCES) for (const known of [false, true]) for (const event of EVENTS) table.push({ service, source, known, event });

  it('enumerates the full table (2 services x 2 sources x 2 visit kinds x 4 events = 32 rows)', () => {
    expect(table).toHaveLength(32);
  });

  it.each(table)('$service $source known=$known $event', ({ service, source, known, event }) => {
    // The accrual a refund would reverse: what the same booking accrued when completed and paid.
    const accrued = calculateMarketplaceCommission(rows, { market: 'EG', service, bookingSource: source, patientKnownToFacility: known, collectedServiceMinor: EGP(600), event: 'COMPLETED_PAID', at });
    const r = calculateMarketplaceCommission(rows, {
      market: 'EG', service, bookingSource: source, patientKnownToFacility: known, collectedServiceMinor: EGP(600), event, at,
      priorAccruedMinor: accrued.commissionMinor, priorBasisMinor: EGP(600), refundServiceMinor: EGP(600),
    });
    const want = oracle(source, known, event);
    if (want === 'ZERO') expect(r.commissionMinor).toBe(0);
    else if (want === 'COMMISSION') expect(r.commissionMinor).toBeGreaterThan(0);
    else expect(r.commissionMinor + 0).toBe(-accrued.commissionMinor + 0); // +0 normalises -0
  });

  it('a direct booking is zero even when the facility is also a marketplace customer (no fee leakage across channels)', () => {
    for (const known of [false, true]) {
      const r = calculateMarketplaceCommission(rows, { market: 'EG', service: 'CLINIC_IN_PERSON', bookingSource: DIRECT, patientKnownToFacility: known, collectedServiceMinor: EGP(1000), event: 'COMPLETED_PAID', at });
      expect(r.commissionMinor).toBe(0);
      expect(r.reason).toBe('KIORLY_DIRECT');
    }
  });

  it('a partial refund reverses proportionally and never more than was accrued (hand calculated: accrued 90, refund 300 of 600 -> -45)', () => {
    const r = calculateMarketplaceCommission(rows, { market: 'EG', service: 'CLINIC_IN_PERSON', bookingSource: MARKETPLACE, patientKnownToFacility: false, collectedServiceMinor: EGP(600), event: 'REFUND_PARTIAL', refundServiceMinor: EGP(300), priorAccruedMinor: EGP(90), priorBasisMinor: EGP(600), at });
    expect(r.commissionMinor).toBe(-EGP(45));
    const over = calculateMarketplaceCommission(rows, { market: 'EG', service: 'CLINIC_IN_PERSON', bookingSource: MARKETPLACE, patientKnownToFacility: false, collectedServiceMinor: EGP(600), event: 'REFUND_PARTIAL', refundServiceMinor: EGP(900), priorAccruedMinor: EGP(90), priorBasisMinor: EGP(600), at });
    expect(over.commissionMinor).toBe(-EGP(90));
  });

  it('no active rule and a draft rule never accrue (launch state of the commission policy)', () => {
    expect(calculateMarketplaceCommission([], { market: 'EG', service: 'CLINIC_IN_PERSON', bookingSource: MARKETPLACE, patientKnownToFacility: false, collectedServiceMinor: EGP(600), event: 'COMPLETED_PAID', at }).commissionMinor).toBe(0);
    const drafts = rows.map((x) => ({ ...x, status: 'DRAFT' as const }));
    expect(calculateMarketplaceCommission(drafts, { market: 'EG', service: 'CLINIC_IN_PERSON', bookingSource: MARKETPLACE, patientKnownToFacility: false, collectedServiceMinor: EGP(600), event: 'COMPLETED_PAID', at }).commissionMinor).toBe(0);
  });
});
