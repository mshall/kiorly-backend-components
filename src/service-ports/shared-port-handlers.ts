import { Inject, Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { ApiError, badRequest } from '../common/errors';
import { FlagsService } from '../control-plane/control-plane-public';
import { EngagementService, TEMPLATES, type NotifyKind } from '../engagement/engagement-public';
import { ALL_CONSENT_PURPOSES, PatientService, identityDowngradedRead, type ConsentPurpose } from '../patient/patient-public';
import { PayService } from '../pay/pay-public';
import { PortRegistry } from './port-registry';
import { PortError, type PortCallContext } from './port-contract';
import { PATIENT_IDENTITY_MARKET_RESOLVER, defaultPatientIdentityMarket, type PatientIdentityMarketResolver } from './patient-identity-market';
import { isPortServed } from './port-config';
import { maskedAccountCard } from './patient-account-card-op';
import { PrismaService } from '../prisma/prisma.service';
import { validateOffboardingRevokeInput } from './offboarding-revoke-contract';
import { revokeOffboardingRelationships } from './offboarding-relationship-store';
import { assertProductKeyOwnerCall } from '../common/ports/product-key-owner-port';

const requiredString = (v: unknown, field: string): string => {
  if (typeof v !== 'string' || !v.trim()) throw badRequest('INVALID_INPUT', `${field} is required`);
  return v.trim();
};
/** Upper bound of one resolveSubjects call (the owner reads one row per subject; the caller chunks). */
export const RESOLVE_SUBJECTS_MAX = 50;
const optionalString = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/**
 * Handlers of the SHARED ports, wired to the existing services in process. Pay commands answer to the real PayService methods: createDeposit ->
 * createDepositIntent, capture -> captureOnConfirmation, release -> releaseForBooking, refund -> refund. The gates stay where they are: the
 * `kiorly.pay_deposits` flag before a deposit intent (the same gate BookingService.depositCheckout asserts), the PSP mode guard inside the Pay
 * adapters, KX_PAY_CAPTURE_ON_CONFIRM inside captureOnConfirmation, and the payment/review/dispute/release state checks inside the service.
 * notify.send uses the existing EngagementService.notify queue (the notification layer is still the only sender; consent, preferences, quiet
 * hours and dedupe are applied there). No handler calls a real PSP or messaging vendor in tests: the owning services keep their mock/sandbox
 * adapters and their real-mode approval guards.
 */
@Injectable()
export class SharedPortHandlers implements OnModuleInit {
  constructor(private readonly registry: PortRegistry, private readonly patients: PatientService, private readonly pay: PayService, private readonly flags: FlagsService, private readonly engagement: EngagementService, @Optional() @Inject(PATIENT_IDENTITY_MARKET_RESOLVER) private readonly marketOf?: PatientIdentityMarketResolver, @Optional() private readonly prisma?: PrismaService) {}
  /** The one rule of resolveSubject and resolveSubjects: only fields the port contract already names (exists, sub, locale, profileComplete, market). `locale` is the profile's `preferredLocale` (it read a column that does not exist before 0.47.0 and was always null). */
  private async resolveOne(raw: unknown): Promise<Record<string, unknown>> {
    // ONE input rule for resolveSubject and resolveSubjects (fail closed): only a non-blank string of at most 200 characters is looked up, EXACTLY as sent (no trim, no coercion); anything else is { exists: false } without a read.
    const sub = typeof raw === 'string' && raw.trim() && raw.length <= 200 ? raw : undefined;
    const p = sub ? await this.patients.profileBySub(sub) : null;
    if (!p) return { exists: false };
    const base = { exists: true, sub: p.sub, locale: (p as { preferredLocale?: string | null }).preferredLocale ?? null, profileComplete: !!(p.phone && p.nameEn) };
    // W577: additive `market` (the owner's profile market, see patient-identity-market.ts). A failing resolver never breaks the read: nothing is stated and the caller fails closed.
    let market: string | undefined;
    try { market = await (this.marketOf ?? defaultPatientIdentityMarket)({ sub: p.sub, market: (p as { market?: unknown }).market }); } catch { market = undefined; }
    return market ? { ...base, market } : base;
  }
  onModuleInit() {
    this.registry.register('patient-identity', 'resolveSubject', async (i: { sub?: unknown } = {}) => this.resolveOne(i?.sub));
    // AH-C2 P12-10 (additive): the same answer as resolveSubject for up to RESOLVE_SUBJECTS_MAX subjects in one call (the Marketplace's `where sub in [...]` reads). Same fields, one rule: an unknown subject
    // is { exists: false }, a blank or non-string entry is { exists: false } without a read, duplicates are answered once per position. A bad shape or too many subjects is a 400, never a partial answer.
    this.registry.register('patient-identity', 'resolveSubjects', async (i: { subs?: unknown } = {}) => {
      const subs = i?.subs;
      if (!Array.isArray(subs) || subs.length === 0 || subs.length > RESOLVE_SUBJECTS_MAX) throw badRequest('INVALID_INPUT', `subs must hold 1 to ${RESOLVE_SUBJECTS_MAX} subjects`);
      const items = [];
      for (const s of subs) items.push(await this.resolveOne(s));
      return { items };
    });
    // consentCheck: the existing PatientService.hasConsent (latest append-only ConsentRecord per purpose). Fail closed: a missing/blank subject, an unknown
    // purpose (not in ALL_CONSENT_PURPOSES) or no granted record all answer { allowed: false }; only a definite granted record answers { allowed: true }.
    this.registry.register('patient-identity', 'consentCheck', async (i: { sub?: unknown; purpose?: unknown } = {}) => {
      const sub = optionalString(i?.sub), purpose = optionalString(i?.purpose);
      if (!sub || !purpose || !(ALL_CONSENT_PURPOSES as readonly string[]).includes(purpose)) return { allowed: false };
      return { allowed: (await this.patients.hasConsent(sub, purpose as ConsentPurpose)) === true };
    });
    // Q-314 (C10 S3b): effectiveConsent owner read on patient-identity — delegates to PatientService.effectiveConsentRead (same
    // (createdAt, id) order helper family as hasConsent; narrow answer; fixed-code errors). Sibling read registration pattern.
    this.registry.register('patient-identity', 'effectiveConsent', async (i: unknown) => this.patients.effectiveConsentRead(i));
    // Q-693 (Option B): additive consentState tri-state read on patient-identity — delegates to PatientService.consentStateRead (sibling read pattern).
    this.registry.register('patient-identity', 'consentState', async (i: unknown) => this.patients.consentStateRead(i));
    // Q-706 (C10 follow-up, Q-693 CONSENT_CHANGED Option 1 condition (b)): additive bounded consent change-feed read on patient-identity — delegates to
    // PatientService.consentChangesRead (same read registration pattern; no trigger is enabled by this op).
    this.registry.register('patient-identity', 'consentChanges', async (i: unknown) => this.patients.consentChangesRead(i));
    // guardianCheck: the existing PatientService.assertGuardian (guardianSub match, soft-deleted excluded, age-of-majority expiry). Fail closed: anything
    // other than a live guardian relationship (including a missing/blank subject or dependantId) answers { allowed: false }; an unexpected failure propagates.
    this.registry.register('patient-identity', 'guardianCheck', async (i: { sub?: unknown; dependantId?: unknown } = {}) => {
      const sub = optionalString(i?.sub), dependantId = optionalString(i?.dependantId);
      if (!sub || !dependantId) return { allowed: false };
      try {
        await this.patients.assertGuardian(sub, dependantId);
        return { allowed: true };
      } catch (e) {
        if (e instanceof ApiError && (e.code === 'NOT_GUARDIAN' || e.code === 'GUARDIAN_ACCESS_EXPIRED')) return { allowed: false };
        throw e;
      }
    });
    // AH-C2 P12-12a (additive, read only): G1 to G4. Same owner rule as guardianCheck, one place (patient/guardian-read-ops.ts). Fail closed on missing input; an unexpected failure propagates.
    this.registry.register('patient-identity', 'guardianFacts', async (i: { sub?: unknown; dependantId?: unknown } = {}) => this.patients.guardianFacts(i));
    this.registry.register('patient-identity', 'guardianSummary', async (i: { sub?: unknown; since?: unknown } = {}) => this.patients.guardianSummary(i));
    this.registry.register('patient-identity', 'dependantsLive', async (i: { ids?: unknown } = {}) => this.patients.dependantsLive(i));
    this.registry.register('patient-identity', 'guardianDependantIds', async (i: { sub?: unknown } = {}) => this.patients.guardianDependantIds(i));
    // Q-718 (AH-C2 P12-12 F1/F5/F6/F7 dependant-side slice, additive read only): owner-side dependant authority engine, authorised minor-name presentation and minimum booking identity (rules in patient/dependant-authority-ops.ts; no raw DOB-derived date or evidence crosses).
    this.registry.register('patient-identity', 'dependantAuthority', async (i: unknown) => this.patients.dependantAuthority(i));
    this.registry.register('patient-identity', 'dependantLabels', async (i: unknown) => this.patients.dependantLabels(i));
    this.registry.register('patient-identity', 'dependantBookingIdentity', async (i: unknown) => this.patients.dependantBookingIdentity(i));
    // AH-C2 P12-11b-bc (additive, read only): N1, R28, N4, N5, N6, N7 (rules in patient/profile-read-ops.ts and service-ports/patient-account-card-op.ts; nothing identifying crosses).
    this.registry.register('patient-identity', 'profileFacts', async (i: { sub?: unknown } = {}) => this.patients.profileFacts(i));
    this.registry.register('patient-identity', 'surgicalIntakeMissing', async (i: { sub?: unknown; required?: unknown } = {}) => this.patients.surgicalIntakeMissing(i));
    this.registry.register('patient-identity', 'resolveSubByAccountId', async (i: { accountId?: unknown } = {}) => this.patients.resolveSubByAccountId(i));
    // Q-717: additive purpose-scoped display-name, phone-resolve and address-phone confirm reads (non-disclosing answers, owner rate limit/audit).
    this.registry.register('patient-identity', 'displayNameProjection', async (i: unknown, ctx) => this.patients.displayNameProjection(i, ctx?.caller));
    this.registry.register('patient-identity', 'resolveSubByPhone', async (i: unknown, ctx) => this.patients.resolveSubByPhone(i, ctx?.caller));
    this.registry.register('patient-identity', 'confirmAddressPhone', async (i: unknown, ctx) => this.patients.confirmAddressPhone(i, ctx?.caller));
    this.registry.register('patient-identity', 'maskedAccountCard', async (i: { sub?: unknown } = {}) => maskedAccountCard({ findUnique: async (a) => this.patients.profileCardRow(a) }, i));
    this.registry.register('patient-identity', 'scanProfiles', async (i: Record<string, unknown> = {}) => this.patients.scanProfiles(i));
    this.registry.register('patient-identity', 'contactChannelState', async (i: Record<string, unknown> = {}) => this.patients.contactChannelState(i));
    // AH-C2 P12-28-E W3 S1 (V22.5 CP-14): the derived-boolean surgical-care readiness read on the owner. Input only { sub }, answer only { downgraded }; no tx, no EMPI rows.
    // The owner opens its own read (this.prisma); a missing owner binding is a typed 503 OWNER_BINDING_UNAVAILABLE, never a silent false.
    this.registry.register('patient-identity', 'identityDowngraded', async (i: unknown) => {
      if (!this.prisma) throw new PortError(503, 'OWNER_BINDING_UNAVAILABLE');
      return identityDowngradedRead(this.prisma, i);
    });
    // AH-C2 V22.5 CP-16b (W768 residual): the control-plane owner's product-key HMAC secret lookup. A read only; registered like the other narrow SHARED reads and
    // reachable only when the owner serves the `product-key-owner` port (PortServerController answers 404 PORT_NOT_SERVED otherwise). The owner decides with its own
    // FlagsService (real ControlPlaneModule on an owner composition; on the interim single-image owner the same class the flags root proxies), and an unknown or
    // inactive key is null; malformed input is a typed 400 before any lookup. Never returned on the business composition unless the serve flag is explicitly on.
    this.registry.register('product-key-owner', 'productSecret', async (i: unknown) => {
      const { keyId } = assertProductKeyOwnerCall('productSecret', i);
      const r = await this.flags.productSecret(keyId);
      // Owner-side projection (review finding): only the two contract fields ever leave the owner, even if FlagsService.productSecret grows another field later.
      return r ? { product: r.product, secret: r.secret } : null;
    });
    if (isPortServed('patient-identity')) {
      // AH-C2 P12-13b (design section 4.4): a write command is registered ONLY on the serving owner. On Marketplace (SERVE false) PortRegistry never holds it.
      this.registry.register('patient-identity', 'offboardingRevokeRelationships', async (i: unknown) => {
        if (!isPortServed('patient-identity')) throw new PortError(404, 'PORT_NOT_SERVED', 'patient-identity is not served by this service');
        if (!this.prisma) throw new PortError(503, 'OWNER_BINDING_UNAVAILABLE');
        return revokeOffboardingRelationships(this.prisma, validateOffboardingRevokeInput(i));
      });
      // AH-C2 P12-11d: the four PatientProfile write commands (W1 ensureProfile, W2 updateProfile, W3 incrementNoShow, W4 performDeletion in ONE owner transaction).
      // Registered ONLY on the serving owner, like the command above; every op is mutating + non-durable (port-definitions), needs an idempotency key at the transport,
      // and answers a narrow non-identifying projection (rules in patient/profile-write-ops.ts and patient/patient.service.ts).
      const notServed = () => new PortError(404, 'PORT_NOT_SERVED', 'patient-identity is not served by this service');
      this.registry.register('patient-identity', 'ensureProfile', async (i: unknown) => { if (!isPortServed('patient-identity')) throw notServed(); return this.patients.ensureProfileCommand(i); });
      this.registry.register('patient-identity', 'updateProfile', async (i: unknown) => { if (!isPortServed('patient-identity')) throw notServed(); return this.patients.updateProfileCommand(i); });
      this.registry.register('patient-identity', 'incrementNoShow', async (i: unknown) => { if (!isPortServed('patient-identity')) throw notServed(); return this.patients.incrementNoShowCommand(i); });
      this.registry.register('patient-identity', 'performDeletion', async (i: unknown) => { if (!isPortServed('patient-identity')) throw notServed(); return this.patients.performDeletionCommand(i); });
      // AH-C2 P12-12d: the three Dependant write commands (DW1 addDependant, DW2 updateDependant, DW3 removeDependant). Same owner-only
      // registration and per-handler re-check; DW4 (dependant anonymisation) is NOT a separate command: it stays inside performDeletion's
      // W4 transaction above. Rules in patient/dependant-write-ops.ts and patient/patient.service.ts.
      this.registry.register('patient-identity', 'addDependant', async (i: unknown) => { if (!isPortServed('patient-identity')) throw notServed(); return this.patients.addDependantCommand(i); });
      this.registry.register('patient-identity', 'updateDependant', async (i: unknown) => { if (!isPortServed('patient-identity')) throw notServed(); return this.patients.updateDependantCommand(i); });
      this.registry.register('patient-identity', 'removeDependant', async (i: unknown) => { if (!isPortServed('patient-identity')) throw notServed(); return this.patients.removeDependantCommand(i); });
      // Q-308 (C10 S3a): the two CareFamilyGrant write commands. Same owner-only registration, per-handler re-check, mutating non-durable
      // idempotency-key transport semantics and narrow non-identifying answers (rules in patient/care-grant-write-ops.ts and patient.service.ts).
      this.registry.register('patient-identity', 'updateCareFamilyGrantScopes', async (i: unknown) => { if (!isPortServed('patient-identity')) throw notServed(); return this.patients.updateCareFamilyGrantScopesCommand(i); });
      this.registry.register('patient-identity', 'revokeCareFamilyGrant', async (i: unknown) => { if (!isPortServed('patient-identity')) throw notServed(); return this.patients.revokeCareFamilyGrantCommand(i); });
    }
    this.registry.register('pay', 'intentForBooking', async (i: { bookingId: string }) => {
      const p = i?.bookingId ? await this.pay.intentForBooking(String(i.bookingId)) : null;
      return p ? { paymentId: p.id, status: p.status, amountMinor: p.amountMinor, currency: p.currency } : null;
    });

    // createDeposit: the real PayService.createDepositIntent. The caller (booking) still owns the booking-side checks (deposit due, status);
    // the deposit flag is re-asserted here so a port caller cannot mint deposit intents while kiorly.pay_deposits is OFF.
    this.registry.register('pay', 'createDeposit', async (i: { bookingId?: string; sub?: string; clinicId?: string; amountMinor?: unknown; currency?: string; psp?: string; market?: string } = {}) => {
      const bookingId = requiredString(i?.bookingId, 'bookingId');
      const sub = requiredString(i?.sub, 'sub');
      const clinicId = requiredString(i?.clinicId, 'clinicId');
      if (typeof i?.amountMinor !== 'number' || !Number.isFinite(i.amountMinor)) throw badRequest('INVALID_INPUT', 'amountMinor is required');
      const currency = requiredString(i?.currency, 'currency');
      await this.flags.assertEnabled('kiorly.pay_deposits', { market: typeof i?.market === 'string' && i.market ? i.market : 'EG' });
      const p = await this.pay.createDepositIntent({ bookingId, sub, clinicId, amountMinor: i.amountMinor, currency, ...(typeof i?.psp === 'string' && i.psp ? { psp: i.psp } : {}) });
      return { paymentId: p.id, bookingId: p.bookingId, status: p.status, amountMinor: p.amountMinor, currency: p.currency, checkoutUrl: p.checkoutUrl };
    });

    // capture: the real PayService.captureOnConfirmation. It answers OFF while KX_PAY_CAPTURE_ON_CONFIRM is off (the default), NOTHING_TO_CAPTURE
    // without an AUTHORIZED payment, and otherwise queues one outbox capture per payment (the outbox calls captureAuthorized with the PSP guard).
    this.registry.register('pay', 'capture', async (i: { bookingId?: string } = {}) => {
      const bookingId = requiredString(i?.bookingId, 'bookingId');
      const outcome = await this.pay.captureOnConfirmation(bookingId);
      return { bookingId, outcome };
    });

    // release: the real PayService.releaseForBooking (COMPLETED | FORFEITED); review-held, released and uncaptured payments stay untouched.
    this.registry.register('pay', 'release', async (i: { bookingId?: string; kind?: unknown } = {}) => {
      const bookingId = requiredString(i?.bookingId, 'bookingId');
      if (i?.kind !== 'COMPLETED' && i?.kind !== 'FORFEITED') throw badRequest('INVALID_INPUT', 'kind must be COMPLETED or FORFEITED');
      const outcome = await this.pay.releaseForBooking(bookingId, i.kind);
      return { bookingId, kind: i.kind, outcome, released: outcome !== null };
    });

    // refund: the real PayService.refund; the port idempotency key is the Refund row's idempotency key (e.g. refund-order:<paymentId>:<reason>).
    this.registry.register('pay', 'refund', async (i: { paymentId?: string; reason?: string; amountMinor?: unknown; destination?: unknown; source?: unknown; reviewedBy?: string } = {}, ctx?: PortCallContext) => {
      const paymentId = requiredString(i?.paymentId, 'paymentId');
      const reason = requiredString(i?.reason, 'reason');
      const idempotencyKey = requiredString(ctx?.idempotencyKey, 'idempotencyKey');
      if (i?.amountMinor !== undefined && (typeof i.amountMinor !== 'number' || !Number.isFinite(i.amountMinor))) throw badRequest('INVALID_INPUT', 'amountMinor must be a number');
      if (i?.destination !== undefined && i.destination !== 'ORIGINAL' && i.destination !== 'CREDIT') throw badRequest('INVALID_INPUT', 'destination must be ORIGINAL or CREDIT');
      if (i?.source !== undefined && i.source !== 'PATIENT_CANCEL' && i.source !== 'PATIENT_REFUND_REQUEST') throw badRequest('INVALID_INPUT', 'source must be PATIENT_CANCEL or PATIENT_REFUND_REQUEST');
      const r = await this.pay.refund(paymentId, {
        reason, idempotencyKey,
        ...(i?.amountMinor !== undefined ? { amountMinor: i.amountMinor as number } : {}),
        ...(i?.destination !== undefined ? { destination: i.destination as 'ORIGINAL' | 'CREDIT' } : {}),
        ...(i?.source !== undefined ? { source: i.source as 'PATIENT_CANCEL' | 'PATIENT_REFUND_REQUEST' } : {}),
        ...(typeof i?.reviewedBy === 'string' && i.reviewedBy ? { reviewedBy: i.reviewedBy } : {}),
      });
      return { refundId: r.id, paymentId: r.paymentId, amountMinor: r.amountMinor, status: r.status, reason: r.reason };
    });

    // notify.send: the real EngagementService.notify queue over the platform notification layer (the only sender). dedupeKey defaults to the
    // port idempotency key so a durable retry with the same key never creates a second logical message; kind must be a known template.
    this.registry.register('notify', 'send', async (i: { sub?: string; kind?: string; bookingId?: string; params?: unknown; scheduledFor?: string; dedupeKey?: string; channels?: unknown; exact?: unknown } = {}, ctx?: PortCallContext) => {
      const sub = requiredString(i?.sub, 'sub');
      const kind = requiredString(i?.kind, 'kind');
      if (!(TEMPLATES as Record<string, unknown>)[kind]) throw badRequest('INVALID_INPUT', `unknown notification kind ${kind}`);
      if (i?.params !== undefined && (!i.params || typeof i.params !== 'object' || Array.isArray(i.params))) throw badRequest('INVALID_INPUT', 'params must be an object');
      if (i?.channels !== undefined && (!Array.isArray(i.channels) || i.channels.some((c) => typeof c !== 'string'))) throw badRequest('INVALID_INPUT', 'channels must be an array of strings');
      const dedupeKey = typeof i?.dedupeKey === 'string' && i.dedupeKey.trim() ? i.dedupeKey.trim() : ctx?.idempotencyKey;
      if (!dedupeKey) throw badRequest('INVALID_INPUT', 'dedupeKey is required');
      let scheduledFor: Date | undefined;
      if (i?.scheduledFor !== undefined) {
        if (typeof i.scheduledFor !== 'string' || Number.isNaN(Date.parse(i.scheduledFor))) throw badRequest('INVALID_INPUT', 'scheduledFor must be an ISO date-time');
        scheduledFor = new Date(i.scheduledFor);
      }
      const created = await this.engagement.notify(sub, {
        kind: kind as NotifyKind,
        ...(typeof i?.bookingId === 'string' && i.bookingId ? { bookingId: i.bookingId } : {}),
        ...(i?.params !== undefined ? { params: i.params as Record<string, unknown> } : {}),
        ...(scheduledFor ? { scheduledFor } : {}),
        dedupeKey,
        ...(i?.channels !== undefined ? { channels: i.channels as string[] } : {}),
        ...(i?.exact !== undefined ? { exact: i.exact === true } : {}),
      });
      return { messageIds: created };
    });
  }
}
