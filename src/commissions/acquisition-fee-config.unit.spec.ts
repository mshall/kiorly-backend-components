import { readFileSync } from 'node:fs';
import { MX_BOOKING_SOURCES } from './marketplace-commission';
import { join } from 'node:path';
import {
  ACQUISITION_FEE_CONFIG_VERSION,
  ACQUISITION_FEE_MODE,
  AcquisitionFeeError,
  COMMERCIAL_NOT_APPROVED,
  NO_PROCESSING_FEE,
  REAL_MONEY_ACTIVATIONS,
  acquisitionFeeConfigProblems,
  assessRealMoneyActivation,
  commercialApprovalValid,
  emptyAcquisitionFeeConfig,
  feeTaxQuote,
  parseAcquisitionFeeConfig,
  processingFeeQuote,
  professionalApprovalValid,
  resolveAcquisitionFeeQuote,
  type AcquisitionFeeConfig,
  type CommercialApproval,
  type RealMoneyActivation,
} from './acquisition-fee-config';
import type { CounselSignoff } from './commission-policy';
import { EG_MARKETPLACE_DRAFTS, mxRuleProblems, type MxCalcInput, type MxRuleRow } from './marketplace-commission';

const EGP = (pounds: number) => pounds * 100;
const AT = new Date('2026-12-19T12:00:00.000Z');

const rule = (over: Partial<MxRuleRow> = {}): MxRuleRow => ({
  id: 'r-clinic-first', version: 1, status: 'ACTIVE', scope: 'MARKET', scopeRef: null,
  ruleKey: `EG:CLINIC_IN_PERSON:${MX_BOOKING_SOURCES[0]}:FIRST_AT_FACILITY`, market: 'EG', service: 'CLINIC_IN_PERSON',
  bookingSource: MX_BOOKING_SOURCES[0], visitKind: 'FIRST_AT_FACILITY', percentBps: 1500, capMinor: EGP(150),
  requiresPackageCap: false, eligibilityNote: 'first completed paid marketplace visit',
  effectiveFrom: new Date('2026-01-01T00:00:00.000Z'), effectiveTo: null, ...over,
});

/** A misconfigured ACTIVE rule that would charge a direct booking if the source short-circuit ever regressed. */
const anySourceRule = rule({ id: 'r-any', ruleKey: 'EG:CLINIC_IN_PERSON:ANY:ANY', bookingSource: 'ANY', visitKind: 'ANY', percentBps: 1500, capMinor: null });

const configured = (): AcquisitionFeeConfig => parseAcquisitionFeeConfig({
  market: 'EG', currency: 'EGP',
  processingFee: { percentBps: 250, fixedMinor: 300, vatBps: 1400 },
  feeTax: { rateBps: 1400, labelEn: 'VAT', labelAr: 'ضريبة القيمة المضافة' },
});

const calc = (over: Partial<MxCalcInput> = {}): MxCalcInput => ({
  market: 'EG', service: 'CLINIC_IN_PERSON', bookingSource: 'KIORLY_DIRECT',
  patientKnownToFacility: false, collectedServiceMinor: EGP(600), event: 'COMPLETED_PAID', at: AT, ...over,
});

const counsel = (over: Partial<CounselSignoff> = {}): CounselSignoff => ({
  status: 'APPROVED', reviewerName: 'Counsel Fixture', documentId: 'memo-fixture-1', reviewedOn: '2026-12-19', conditions: '',
  collectionModes: ['NET_FROM_PAYOUT'], payoutRoutes: [], ...over,
});
const commercial = (over: Partial<CommercialApproval> = {}): CommercialApproval => ({
  status: 'APPROVED', reference: 'commercial-approval-fixture-1', approvedOn: '2026-12-19', ...over,
});

describe('D-62 acquisition fee configuration', () => {
  describe('configuration (nothing shipped, nothing invented)', () => {
    it('an empty market configuration is valid and every fee/tax value stays null', () => {
      const cfg = emptyAcquisitionFeeConfig('EG', 'EGP');
      expect(acquisitionFeeConfigProblems(cfg)).toEqual([]);
      expect(cfg).toEqual({ market: 'EG', currency: 'EGP', processingFee: { percentBps: null, fixedMinor: null, vatBps: null }, feeTax: null });
      expect(NO_PROCESSING_FEE).toEqual({ percentBps: null, fixedMinor: null, vatBps: null });
    });

    it('accepts a fully configured market and round-trips it without changing values', () => {
      const raw = { market: 'EG', currency: 'EGP', processingFee: { percentBps: 250, fixedMinor: 300, vatBps: 1400 }, feeTax: { rateBps: 1400, labelEn: 'VAT', labelAr: 'ضريبة القيمة المضافة' } };
      expect(acquisitionFeeConfigProblems(raw)).toEqual([]);
      expect(parseAcquisitionFeeConfig(raw)).toEqual(raw);
      expect(parseAcquisitionFeeConfig(raw).processingFee.vatBps).toBe(1400);
    });

    it.each([
      ['not an object', null, 'config must be an object'],
      ['unknown top-level field', { ...emptyAcquisitionFeeConfig('EG', 'EGP'), hiddenRate: 1500 }, 'unknown field hiddenRate'],
      ['lower-case market', { ...emptyAcquisitionFeeConfig('EG', 'EGP'), market: 'eg' }, 'market must be a 2-letter uppercase code'],
      ['bad currency', { ...emptyAcquisitionFeeConfig('EG', 'EGP'), currency: 'POUNDS' }, 'currency must be a 3-letter uppercase code'],
      ['missing processingFee', { market: 'EG', currency: 'EGP', feeTax: null }, 'processingFee must be an object'],
      ['unknown processing-fee field', { ...emptyAcquisitionFeeConfig('EG', 'EGP'), processingFee: { ...NO_PROCESSING_FEE, mdrBps: 100 } }, 'unknown field processingFee.mdrBps'],
      ['percent above 100%', { ...emptyAcquisitionFeeConfig('EG', 'EGP'), processingFee: { percentBps: 10_001, fixedMinor: null, vatBps: null } }, 'processingFee.percentBps must be an integer 0..10000 or null'],
      ['negative fixed fee', { ...emptyAcquisitionFeeConfig('EG', 'EGP'), processingFee: { percentBps: null, fixedMinor: -1, vatBps: null } }, 'processingFee.fixedMinor must be an integer 0..1000000 or null'],
      ['fractional VAT', { ...emptyAcquisitionFeeConfig('EG', 'EGP'), processingFee: { percentBps: null, fixedMinor: null, vatBps: 14.5 } }, 'processingFee.vatBps must be an integer 0..10000 or null'],
      ['missing null field', { ...emptyAcquisitionFeeConfig('EG', 'EGP'), processingFee: { percentBps: 250, fixedMinor: null } }, 'processingFee.percentBps, fixedMinor and vatBps must be present (use null for not configured)'],
      ['feeTax string', { ...emptyAcquisitionFeeConfig('EG', 'EGP'), feeTax: 'VAT 14%' }, 'feeTax must be an object or null'],
      ['feeTax unknown field', { ...emptyAcquisitionFeeConfig('EG', 'EGP'), feeTax: { rateBps: 1400, labelEn: 'VAT', labelAr: 'ض', reportedTo: 'authority' } }, 'unknown field feeTax.reportedTo'],
      ['feeTax rate above 100%', { ...emptyAcquisitionFeeConfig('EG', 'EGP'), feeTax: { rateBps: 10_001, labelEn: 'VAT', labelAr: 'ض' } }, 'feeTax.rateBps must be an integer 0..10000'],
      ['feeTax empty label', { ...emptyAcquisitionFeeConfig('EG', 'EGP'), feeTax: { rateBps: 1400, labelEn: '', labelAr: 'ض' } }, 'feeTax.labelEn must be plain text of 1..80 characters'],
      ['feeTax markup label', { ...emptyAcquisitionFeeConfig('EG', 'EGP'), feeTax: { rateBps: 1400, labelEn: 'VAT', labelAr: '<b>ض</b>' } }, 'feeTax.labelAr must be plain text of 1..80 characters'],
    ])('refuses %s', (_name, raw, message) => {
      expect(acquisitionFeeConfigProblems(raw)).toContain(message);
      expect(() => parseAcquisitionFeeConfig(raw)).toThrow(AcquisitionFeeError);
      try { parseAcquisitionFeeConfig(raw); } catch (e) { expect((e as AcquisitionFeeError).code).toBe('INVALID_CONFIG'); expect((e as AcquisitionFeeError).problems).toContain(message); }
    });

    it('feeTax is required as a key: omitting it is not read as "no tax"', () => {
      expect(acquisitionFeeConfigProblems({ market: 'EG', currency: 'EGP', processingFee: { ...NO_PROCESSING_FEE } })).toContain('feeTax must be present (use null for not configured)');
    });
  });

  describe('payment-processing fee (CONFIG only)', () => {
    it('unconfigured fee resolves to NOT_CONFIGURED and 0 — no price is invented and no tax line exists', () => {
      expect(processingFeeQuote(NO_PROCESSING_FEE, EGP(600))).toEqual({
        status: 'NOT_CONFIGURED', basisMinor: EGP(600), percentBps: null, fixedMinor: null, feeMinor: 0, vatBps: null, vatMinor: null,
      });
    });

    it('a VAT rate without a base fee still books nothing (0 fee, 0 VAT line)', () => {
      const q = processingFeeQuote({ percentBps: null, fixedMinor: null, vatBps: 1400 }, EGP(600));
      expect(q).toMatchObject({ status: 'NOT_CONFIGURED', feeMinor: 0, vatBps: 1400, vatMinor: 0 });
    });

    it('configured percent + fixed applies intended: EGP 600 at 2.5% + EGP 3 = EGP 18; 14% VAT is a separate statement line', () => {
      const q = processingFeeQuote({ percentBps: 250, fixedMinor: 300, vatBps: 1400 }, EGP(600));
      expect(q.feeMinor).toBe(EGP(18));
      expect(q.vatMinor).toBe(EGP(2.52));
      // VAT is shown, never added to the booked processing fee.
      expect(q.feeMinor + (q.vatMinor ?? 0)).toBe(EGP(20.52));
    });

    it('rounds half up in integer minor units and caps the fee at the collected basis', () => {
      expect(processingFeeQuote({ percentBps: 250, fixedMinor: null, vatBps: null }, 101).feeMinor).toBe(3); // 2.525 -> 3
      expect(processingFeeQuote({ percentBps: null, fixedMinor: 1_000_000, vatBps: null }, 500).feeMinor).toBe(500);
      expect(processingFeeQuote({ percentBps: 0, fixedMinor: 0, vatBps: null }, EGP(600))).toMatchObject({ status: 'CONFIGURED', feeMinor: 0, vatMinor: null });
    });

    it('refuses invalid fee config and invalid amounts instead of defaulting them', () => {
      for (const bad of [{ percentBps: -1, fixedMinor: null, vatBps: null }, { percentBps: 10_001, fixedMinor: null, vatBps: null }, { percentBps: 100, fixedMinor: null, vatBps: 14.5 }, { percentBps: 100 }] as unknown[]) {
        expect(() => processingFeeQuote(bad as never, 100)).toThrow(AcquisitionFeeError);
      }
      for (const amount of [-1, 1.5, Number.NaN, 2_147_483_648]) expect(() => processingFeeQuote(NO_PROCESSING_FEE, amount)).toThrow(AcquisitionFeeError);
    });
  });

  describe('tax configuration on Kiorly fee documents', () => {
    it('no configured tax = NOT_CONFIGURED, 0 tax, no labels; no rate is assumed', () => {
      expect(feeTaxQuote(null, EGP(90))).toEqual({ status: 'NOT_CONFIGURED', rateBps: null, labelEn: null, labelAr: null, taxMinor: 0 });
    });

    it('configured rate applies half-up to the commission line and reverses symmetrically', () => {
      const tax = { rateBps: 1400, labelEn: 'VAT', labelAr: 'ضريبة القيمة المضافة' };
      expect(feeTaxQuote(tax, EGP(90))).toMatchObject({ status: 'CONFIGURED', rateBps: 1400, taxMinor: EGP(12.6) });
      expect(feeTaxQuote(tax, 0).taxMinor).toBe(0);
      expect(feeTaxQuote(tax, -EGP(90)).taxMinor).toBe(-EGP(12.6));
      const half = { rateBps: 1000, labelEn: 'Tax', labelAr: 'ض' };
      expect(feeTaxQuote(half, 15).taxMinor).toBe(2); // 1.5 half-up
      expect(feeTaxQuote(half, -15).taxMinor).toBe(-2); // symmetric reversal
    });

    it('refuses an invalid tax config or a non-integer / out-of-range commission', () => {
      for (const bad of [{ rateBps: 10_001, labelEn: 'VAT', labelAr: 'ض' }, { rateBps: -1, labelEn: 'VAT', labelAr: 'ض' }, { rateBps: 1400, labelEn: 'VAT', labelAr: 'ض', authority: 'x' }, { rateBps: 1400, labelEn: '', labelAr: 'ض' }] as unknown[]) {
        expect(() => feeTaxQuote(bad as never, 100)).toThrow(AcquisitionFeeError);
      }
      for (const amt of [1.5, Number.NaN, 2_147_483_648]) expect(() => feeTaxQuote(null, amt)).toThrow(AcquisitionFeeError);
    });
  });

  describe('quote resolver: direct default zero, configured rule where intended', () => {
    it('direct provider-generated booking defaults to zero acquisition commission — even with active marketplace rules and a hostile ANY rule', () => {
      const q = resolveAcquisitionFeeQuote({ config: configured(), rules: [rule(), anySourceRule], calc: calc({ bookingSource: 'KIORLY_DIRECT' }) });
      expect(q.commission).toMatchObject({ commissionMinor: 0, basisMinor: EGP(600), ruleId: null, ruleVersion: null, ruleKey: null, reason: 'KIORLY_DIRECT', source: 'KIORLY_DIRECT' });
      expect(q.feeTax).toMatchObject({ status: 'CONFIGURED', rateBps: 1400, taxMinor: 0 });
      // The provider's PSP still charges its configured processing fee on the patient payment of a direct booking.
      expect(q.processingFee).toMatchObject({ status: 'CONFIGURED', feeMinor: EGP(18), vatMinor: EGP(2.52) });
    });

    it('direct booking with nothing configured is all-zero, NOT_CONFIGURED and CONFIG_ONLY', () => {
      const q = resolveAcquisitionFeeQuote({ config: emptyAcquisitionFeeConfig('EG', 'EGP'), rules: [], calc: calc({ bookingSource: 'KIORLY_DIRECT' }) });
      expect(q).toMatchObject({ configVersion: ACQUISITION_FEE_CONFIG_VERSION, mode: ACQUISITION_FEE_MODE, movesFunds: false, market: 'EG', currency: 'EGP', basisMinor: EGP(600) });
      expect(q.commission.commissionMinor).toBe(0);
      expect(q.commission.reason).toBe('KIORLY_DIRECT');
      expect(q.processingFee).toMatchObject({ status: 'NOT_CONFIGURED', feeMinor: 0, vatBps: null, vatMinor: null });
      expect(q.feeTax).toEqual({ status: 'NOT_CONFIGURED', rateBps: null, labelEn: null, labelAr: null, taxMinor: 0 });
    });

    it('an explicit nonzero KIORLY_DIRECT rule still cannot charge a direct booking', () => {
      const directRule = rule({ id: 'r-direct-nonzero', ruleKey: 'EG:CLINIC_IN_PERSON:KIORLY_DIRECT:ANY', bookingSource: 'KIORLY_DIRECT', visitKind: 'ANY', percentBps: 1500, capMinor: null });
      const q = resolveAcquisitionFeeQuote({ config: configured(), rules: [directRule], calc: calc({ bookingSource: 'KIORLY_DIRECT' }) });
      expect(q.commission).toMatchObject({ commissionMinor: 0, ruleId: null, reason: 'KIORLY_DIRECT' });
      expect(q.feeTax.taxMinor).toBe(0);
    });

    it('configured marketplace rule applies where intended, with cap and configured fee/tax lines', () => {
      const q = resolveAcquisitionFeeQuote({ config: configured(), rules: [rule(), anySourceRule], calc: calc({ bookingSource: MX_BOOKING_SOURCES[0], collectedServiceMinor: EGP(600) }) });
      expect(q.commission).toMatchObject({ commissionMinor: EGP(90), basisMinor: EGP(600), ruleId: 'r-clinic-first', ruleVersion: 1, reason: 'MATCHED', source: MX_BOOKING_SOURCES[0] });
      expect(q.processingFee).toEqual({ status: 'CONFIGURED', basisMinor: EGP(600), percentBps: 250, fixedMinor: 300, feeMinor: EGP(18), vatBps: 1400, vatMinor: EGP(2.52) });
      expect(q.feeTax).toEqual({ status: 'CONFIGURED', rateBps: 1400, labelEn: 'VAT', labelAr: 'ضريبة القيمة المضافة', taxMinor: EGP(12.6) });

      // EGP 1,500: the more specific FIRST rule with the EGP 150 cap wins over the uncapped ANY rule.
      const capped = resolveAcquisitionFeeQuote({ config: configured(), rules: [anySourceRule, rule()], calc: calc({ bookingSource: MX_BOOKING_SOURCES[0], collectedServiceMinor: EGP(1500) }) });
      expect(capped.commission).toMatchObject({ commissionMinor: EGP(150), ruleId: 'r-clinic-first', reason: 'MATCHED' });
      expect(capped.feeTax.taxMinor).toBe(EGP(21));
    });

    it('marketplace booking with no ACTIVE rule (or only DRAFT rows) accrues 0 and no tax on the fee', () => {
      for (const rows of [[], [rule({ status: 'DRAFT' })], [rule({ status: 'PENDING' })], [rule({ status: 'SUPERSEDED' })]]) {
        const q = resolveAcquisitionFeeQuote({ config: configured(), rules: rows, calc: calc({ bookingSource: MX_BOOKING_SOURCES[0] }) });
        expect(q.commission).toMatchObject({ commissionMinor: 0, reason: 'NO_ACTIVE_RULE', ruleId: null });
        expect(q.feeTax.taxMinor).toBe(0);
      }
    });

    it('only a completed+paid event is priced here; cancellations/no-shows/refunds and bad inputs are refused', () => {
      for (const event of ['CANCELLED', 'NO_SHOW', 'REFUND_PARTIAL', 'REFUND_FULL'] as const) {
        expect(() => resolveAcquisitionFeeQuote({ config: configured(), rules: [rule()], calc: calc({ event }) })).toThrow(AcquisitionFeeError);
      }
      expect(() => resolveAcquisitionFeeQuote({ config: configured(), rules: [rule()], calc: calc({ market: 'SA' }) })).toThrow(AcquisitionFeeError);
      for (const collectedServiceMinor of [-1, 10.5, Number.NaN]) {
        expect(() => resolveAcquisitionFeeQuote({ config: configured(), rules: [rule()], calc: calc({ collectedServiceMinor }) })).toThrow(AcquisitionFeeError);
      }
      expect(() => resolveAcquisitionFeeQuote({ config: { ...configured(), processingFee: { percentBps: -1, fixedMinor: null, vatBps: null } }, rules: [], calc: calc() })).toThrow(AcquisitionFeeError);
      expect(() => resolveAcquisitionFeeQuote(null as never)).toThrow(AcquisitionFeeError);
    });

    it('is pure: it accepts deeply frozen inputs, reads no clock/env and mutates nothing', () => {
      const freeze = <T>(o: T): T => { if (o && typeof o === 'object') { Object.freeze(o); for (const v of Object.values(o as object)) freeze(v); } return o; };
      const config = freeze(configured());
      const rules = freeze([rule(), anySourceRule]);
      const input = freeze(calc({ bookingSource: MX_BOOKING_SOURCES[0] }));
      const before = JSON.stringify({ config, rules, input });
      const q = resolveAcquisitionFeeQuote({ config, rules, calc: input });
      expect(q.commission.commissionMinor).toBe(EGP(90));
      expect(JSON.stringify({ config, rules, input })).toBe(before);
      expect(q.mode).toBe('CONFIG_ONLY');
      expect(Object.isFrozen(q)).toBe(false);
    });
  });

  describe('activation gate: no real money without commercial AND professional approvals', () => {
    it.each(REAL_MONEY_ACTIVATIONS)('%s is blocked by default (no evidence)', (activation) => {
      expect(assessRealMoneyActivation(activation)).toEqual({ activation, mode: 'CONFIG_ONLY', realMoneyEnabled: false, approvalsComplete: false, missing: ['COMMERCIAL_APPROVAL', 'PROFESSIONAL_APPROVAL'] });
      expect(assessRealMoneyActivation(activation, null)).toMatchObject({ approvalsComplete: false, realMoneyEnabled: false });
      expect(assessRealMoneyActivation(activation, { commercial: null, professional: null })).toMatchObject({ approvalsComplete: false, realMoneyEnabled: false });
    });

    it('the default commercial record and an unreviewed counsel default never pass', () => {
      expect(commercialApprovalValid(COMMERCIAL_NOT_APPROVED)).toBe(false);
      expect(commercialApprovalValid({ status: 'REJECTED', reference: 'r', approvedOn: '2026-12-19' })).toBe(false);
      expect(commercialApprovalValid({ status: 'APPROVED', reference: '   ', approvedOn: '2026-12-19' })).toBe(false);
      expect(commercialApprovalValid({ status: 'APPROVED', reference: 'r', approvedOn: '19/12/2026' })).toBe(false);
      expect(commercialApprovalValid({ status: 'APPROVED', reference: 'r', approvedOn: '2026-12-19' })).toBe(true);
      expect(professionalApprovalValid(null)).toBe(false);
      expect(professionalApprovalValid(counsel({ status: 'NOT_REVIEWED' }))).toBe(false);
      expect(professionalApprovalValid(counsel({ status: 'REJECTED' }))).toBe(false);
      expect(professionalApprovalValid(counsel({ status: 'APPROVED_WITH_CONDITIONS', conditions: '' }))).toBe(false);
      expect(professionalApprovalValid(counsel({ status: 'APPROVED_WITH_CONDITIONS', conditions: 'invoice wording approved' }))).toBe(true);
      expect(professionalApprovalValid(counsel({ collectionModes: [], payoutRoutes: [] }))).toBe(false);
      expect(professionalApprovalValid(counsel({ documentId: '' }))).toBe(false);
    });

    it('either approval missing keeps every activation incomplete; both complete still leaves the kernel CONFIG_ONLY', () => {
      for (const activation of REAL_MONEY_ACTIVATIONS) {
        expect(assessRealMoneyActivation(activation, { commercial: commercial(), professional: null })).toMatchObject({ approvalsComplete: false, realMoneyEnabled: false, missing: ['PROFESSIONAL_APPROVAL'] });
        expect(assessRealMoneyActivation(activation, { commercial: null, professional: counsel() })).toMatchObject({ approvalsComplete: false, realMoneyEnabled: false, missing: ['COMMERCIAL_APPROVAL'] });
        expect(assessRealMoneyActivation(activation, { commercial: commercial({ status: 'REJECTED' }), professional: counsel() })).toMatchObject({ approvalsComplete: false, missing: ['COMMERCIAL_APPROVAL'] });
        const both = assessRealMoneyActivation(activation, { commercial: commercial(), professional: counsel() });
        expect(both).toEqual({ activation, mode: 'CONFIG_ONLY', realMoneyEnabled: false, approvalsComplete: true, missing: [] });
      }
    });

    it('refuses an unknown activation', () => {
      expect(() => assessRealMoneyActivation('CHARGE_PATIENT_CARD' as RealMoneyActivation)).toThrow(AcquisitionFeeError);
    });
  });

  describe('no real collection path (structural)', () => {
    const src = readFileSync(join(__dirname, 'acquisition-fee-config.ts'), 'utf8');
    it('imports only pure domain modules: no Nest, Prisma, ledger, HTTP client, fs, child_process or env', () => {
      const imports = [...src.matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)].map((m) => m[1]!);
      expect(imports.sort()).toEqual(['./commission-policy', './marketplace-commission']);
      expect(src).not.toMatch(/@nestjs|PrismaClient|prisma\.|postLedgerTx|reverseLedgerTx|axios|node:http|fetch\(|child_process|process\.env/);
    });
    it('declares no funds movement: CONFIG_ONLY and movesFunds:false are literals, activation never enables money', () => {
      expect(src).toContain("export const ACQUISITION_FEE_MODE = 'CONFIG_ONLY' as const;");
      expect(src).toContain('movesFunds: false,');
      expect(src).toContain('realMoneyEnabled: false,');
      expect(src).not.toMatch(/realMoneyEnabled:\s*true|movesFunds:\s*true|export (async )?function (collect|charge|settle|capture|payout)/);
    });
  });
});

describe('D-62: configuration layer refuses a nonzero direct-booking rule', () => {
  const rawDirect = { market: 'EG', service: 'CLINIC_IN_PERSON', bookingSource: 'KIORLY_DIRECT', visitKind: 'ANY', percentBps: 1500, capMinor: null, requiresPackageCap: false, eligibilityNote: 'not allowed' };
  it('the existing Egypt drafts (including the explicit 0% direct draft) still validate', () => {
    for (const d of EG_MARKETPLACE_DRAFTS) expect(mxRuleProblems(d)).toEqual([]);
    expect(mxRuleProblems({ ...rawDirect, percentBps: 0 })).toEqual([]);
  });
  it('a KIORLY_DIRECT rule with a nonzero percent is a validation problem, so upsertDraft refuses it', () => {
    expect(mxRuleProblems(rawDirect)).toEqual(['a KIORLY_DIRECT rule must have percentBps 0: direct provider-generated bookings carry no marketplace acquisition commission']);
    expect(mxRuleProblems({ ...rawDirect, bookingSource: 'ANY' })).toEqual([]);
    expect(mxRuleProblems({ ...rawDirect, bookingSource: MX_BOOKING_SOURCES[0] })).toEqual([]);
  });
});
