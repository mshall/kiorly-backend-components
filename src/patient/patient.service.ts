import { Inject, Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { dependantsLive, guardianDependantIds, guardianFacts, guardianSummary } from './guardian-read-ops';
import { contactChannelState, profileFacts, resolveSubByAccountId, scanProfiles, surgicalIntakeMissing } from './profile-read-ops';
import { noShowLedgerKey, profileCommandAnswer, validateEnsureProfileInput, validateIncrementNoShowInput, validatePerformDeletionInput, validateUpdateProfileInput, type ProfileCommandAnswer, type ProfileSeed } from './profile-write-ops';
import { PatientProfile } from '@kiorly/prisma-client';
import { blindIndex, decryptField, encryptField } from '../common/crypto';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { AuthUser } from '../common/auth';
import { AuthSessionService } from '../auth/auth-public';
import { MarketService } from '../market/market-public';
import { OutboxService } from '../outbox/outbox-public';
import { GROWTH_FACTS, type GrowthFactsPort } from '../common/ports/growth.port';
import { subRefOf } from '../common/privacy-hash';
import { birthDate, personName } from '../common/person-fields';
import { PrismaService } from '../prisma/prisma.service';
import { ProvidersService } from '../providers/providers-public';
import { ALL_CONSENT_PURPOSES, ConsentService, CORE_CONSENT_PURPOSES, type SetConsentOpts } from './consent/consent.service';
import { coerceLocale, invalidLocaleParams, isApiLocale } from '../common/locales';
import { PROVIDER_OWNED_ACCESS, type ProviderOwnedAccess } from '../common/ports/owner-reads.port';
import { SVC, type PatientDataHandle } from '../common/ports/service-handles';
import { isPortRemote } from '../common/ports/port-config';

/** The Rev 2.2 consent centre list (unchanged shape). The growth purposes (ANALYTICS_MEASUREMENT, MARKETING_*) live in the preference centre and are also accepted by setConsent. */
export const CONSENT_PURPOSES = CORE_CONSENT_PURPOSES;
export type ConsentPurpose = (typeof CONSENT_PURPOSES)[number] | (typeof ALL_CONSENT_PURPOSES)[number];
/** NEEDS_HUMAN: consent copy/versions are legal wording; version is a placeholder until counsel signs off. */
export const CONSENT_VERSION = 'TODO_NEEDS_HUMAN_v0';

type Contributor = (sub: string) => Promise<unknown>;

export interface ProfileInput {
  nameEn?: string; nameAr?: string; dateOfBirth?: string; gender?: string; nationalId?: string | null; preferredLocale?: string; email?: string; phone?: string; market?: string;
}

const AGE_OF_MAJORITY = 18;

@Injectable()
export class PatientService implements OnModuleInit {
  private exporters = new Map<string, Contributor>();
  private anonymizers = new Map<string, Contributor>();
  constructor(private readonly prisma: PrismaService, @Inject(PROVIDER_OWNED_ACCESS) private readonly providerAccess: ProviderOwnedAccess, private readonly sessions: AuthSessionService, private readonly outbox: OutboxService, private readonly markets: MarketService, private readonly consentSvc: ConsentService, @Optional() @Inject(GROWTH_FACTS) private readonly growthFacts?: GrowthFactsPort, @Optional() @Inject(ProvidersService) private readonly providers?: ProvidersService, @Optional() @Inject(SVC.patientData) private readonly providerData?: PatientDataHandle) {}

  /** True when the provider's data lives in another service: the provider's contribution is then fetched over the signed port, never run in process. */
  private providerDataRemote(): boolean { return !!this.providerData && isPortRemote('service-handle-provider'); }

  /** What this process's registered exporters hold (also what the provider serves to the marketplace over the handle). */
  async exportContributions(sub: string): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const [name, fn] of this.exporters) out[name] = await fn(sub);
    return out;
  }

  /** Runs this process's registered anonymisers (also what the provider runs for the marketplace over the handle). Every anonymiser is idempotent. */
  async anonymizeContributions(sub: string): Promise<void> {
    for (const fn of this.anonymizers.values()) await fn(sub);
  }

  /**
   * E10: ADVISORY national-ID check through the provider-adapter layer (flag KX_WIRE_NID, default OFF, plus the family's PROVIDERS_IDENTITY_NID_ENABLED). The profile is saved either way;
   * the outcome is recorded as an audit row (a code, never the number) for a person to follow up. A failing or unavailable provider never blocks registration.
   */
  private async adviseNid(sub: string, nid: string, nameAr?: string | null, dob?: Date | null) {
    if (process.env.KX_WIRE_NID !== 'true' || !this.providers) return;
    let result = 'UNAVAILABLE', provenance = 'NONE';
    try {
      const port = await this.providers.port<never>('identity_nid', { tenantId: 'platform', actor: sub }) as unknown as { verifyNid(x: { idempotencyKey: string; nationalId: string; fullNameAr?: string; dateOfBirth?: string }): Promise<{ provenance: string; value: { result: string } }> };
      const r = await port.verifyNid({ idempotencyKey: `nid-${blindIndex(nid)}`, nationalId: nid, fullNameAr: nameAr ?? undefined, dateOfBirth: dob?.toISOString().slice(0, 10) });
      result = r.value.result; provenance = r.provenance;
    } catch (e) { result = (e as { code?: string })?.code === 'DUPLICATE_REQUEST' ? 'ALREADY_CHECKED' : 'UNAVAILABLE'; }
    await this.prisma.auditLog.create({ data: { actor: sub, action: 'patient.nid_check', resource: 'PatientProfile', resourceId: 'self', metadata: { result, provenance, advisory: true } } }).catch(() => undefined);
  }

  onModuleInit() {
    this.outbox.register('subject.deleted', async (e) => {
      await this.performDeletion(e.payload.sub, { viaIdp: true });
    });
  }

  /** Other modules contribute to export/deletion (AC-06) without this module importing them. */
  registerExport(name: string, fn: Contributor) { this.exporters.set(name, fn); }
  registerAnonymizer(name: string, fn: Contributor) { this.anonymizers.set(name, fn); }

  // ── profile (KXM-AC-02) ──
  async ensureProfile(u: AuthUser): Promise<PatientProfile> {
    return (await this.ensureProfileWithOutcome(u)).profile;
  }

  /**
   * AH-C2 P12-11d: the ONE create-or-get implementation shared by the legacy in-process `ensureProfile` and the owner command
   * `patient-identity.ensureProfile` (W1). `created` is true only for the call that inserted the row: the growth fact fires only there,
   * once per person; the P2002 race loser returns the row the winner created and does not fire it.
   */
  private async ensureProfileWithOutcome(u: ProfileSeed): Promise<{ profile: PatientProfile; created: boolean }> {
    const existing = await this.prisma.patientProfile.findUnique({ where: { sub: u.sub } });
    if (existing) return { profile: existing, created: false };
    let created: PatientProfile;
    try {
      created = await this.prisma.patientProfile.create({ data: { sub: u.sub, phone: u.phone, nameEn: u.name, preferredLocale: coerceLocale(u.locale, 'ar') } });
    } catch (e) {
      // two first requests of one account at once: the other one made the profile, use it (was a 500)
      const other = (e as { code?: string }).code === 'P2002' ? await this.prisma.patientProfile.findUnique({ where: { sub: u.sub } }) : null;
      if (other) return { profile: other, created: false };
      throw e;
    }
    // GRW-P1-J: PatientRegistered, once per person (keyed reference as the natural key, never the sub), best effort
    await this.growthFacts?.recordFact({ name: 'PatientRegistered', naturalKey: subRefOf(u.sub), props: {} }).catch(() => undefined);
    return { profile: created, created: true };
  }

  /**
   * AH-C2 P12-11d W1 `patient-identity.ensureProfile` owner command. Closed input `{ sub, phone?, name?, locale? }`; the answer is the
   * narrow non-identifying projection only (`created`, `sub`, `live`, `profileComplete`, `market?`, `preferredLocale?`) - never the row.
   * Idempotent by the unique `sub` and the P2002 race branch; the transport key `profile-ensure:<sub>:<callId>` replays the stored answer.
   */
  async ensureProfileCommand(input: unknown): Promise<{ created: boolean } & ProfileCommandAnswer> {
    const seed = validateEnsureProfileInput(input);
    const { profile, created } = await this.ensureProfileWithOutcome(seed);
    return { created, ...profileCommandAnswer(profile as unknown as { sub?: unknown; market?: unknown; preferredLocale?: unknown; phone?: unknown; nameEn?: unknown; deletedAt?: unknown }) };
  }

  present(p: PatientProfile) {
    const nid = p.nationalIdEnc ? decryptField(p.nationalIdEnc) : null;
    return {
      id: p.id, sub: p.sub, phone: p.phone, email: p.email, nameEn: p.nameEn, nameAr: p.nameAr, dateOfBirth: p.dateOfBirth, gender: p.gender,
      hasNationalId: !!nid, nationalIdLast4: nid ? nid.slice(-4) : null, preferredLocale: p.preferredLocale, market: p.market, noShowCount: p.noShowCount, createdAt: p.createdAt,
    };
  }

  async getProfile(u: AuthUser) {
    return this.present(await this.ensureProfile(u));
  }

  async updateProfile(u: AuthUser, i: ProfileInput) {
    return this.present(await this.updateProfileRow(u, i));
  }

  /**
   * AH-C2 P12-11d: the legacy validation, normalisation, ensure-first, update and advisory national-ID check in one owner method shared
   * by the legacy in-process `updateProfile` (which maps the row to `present()`) and the W2 command (which maps only the narrow projection).
   */
  private async updateProfileRow(u: ProfileSeed, i: ProfileInput): Promise<PatientProfile> {
    await this.ensureProfileWithOutcome(u);
    if (i.nationalId && !/^\d{14}$/.test(i.nationalId.trim())) throw badRequest('INVALID_NATIONAL_ID', 'National ID must be 14 digits');
    if (i.preferredLocale && !isApiLocale(i.preferredLocale)) throw badRequest('INVALID_LOCALE', 'locale must be one of ar, en, fr, es', { params: invalidLocaleParams() });
    if (i.market !== undefined) { await this.markets.assertLive(i.market.toUpperCase()); } // sign-up country must be a LIVE market
    const data: Record<string, unknown> = {};
    if (i.market) data.market = i.market.toUpperCase();
    for (const k of ['nameEn', 'nameAr', 'gender', 'preferredLocale', 'email', 'phone'] as const) if (i[k] !== undefined) data[k] = i[k];
    // Empty clears an optional script of the name; anything entered must be a real name.
    for (const k of ['nameEn', 'nameAr'] as const) if (i[k]) data[k] = personName(i[k]);
    if (i.dateOfBirth !== undefined) data.dateOfBirth = i.dateOfBirth ? birthDate(i.dateOfBirth) : null;
    if (i.nationalId !== undefined) {
      const v = i.nationalId?.trim();
      data.nationalIdEnc = v ? encryptField(v) : null; // encrypted at rest
      data.nationalIdHash = v ? blindIndex(v) : null;
    }
    const updated = await this.prisma.patientProfile.update({ where: { sub: u.sub }, data });
    if (i.nationalId?.trim()) await this.adviseNid(u.sub, i.nationalId.trim(), updated.nameAr, updated.dateOfBirth);
    return updated;
  }

  /**
   * AH-C2 P12-11d W2 `patient-identity.updateProfile` owner command. Closed input `{ sub, principal?, patch }`; the owner re-runs every
   * legacy rule (14-digit national ID, locale, live market, real name, real birth date, encryption + blind index at rest, the advisory
   * national-ID check after the update). The answer is the narrow non-identifying projection only - NOT `present(updated)`.
   * Idempotent for the row (absolute assignments); the transport key `profile-update:<sub>:<callId>` replays the stored answer and
   * skips the whole handler (update, advisory call, audit row) on a retry.
   */
  async updateProfileCommand(input: unknown): Promise<{ updated: true } & ProfileCommandAnswer> {
    const { sub, principal, patch } = validateUpdateProfileInput(input);
    const updated = await this.updateProfileRow({ sub, ...(principal ?? {}) }, patch as unknown as ProfileInput);
    return { updated: true, ...profileCommandAnswer(updated as unknown as { sub?: unknown; market?: unknown; preferredLocale?: unknown; phone?: unknown; nameEn?: unknown; deletedAt?: unknown }) };
  }

  /** Identity payload for Kiorly booking; dependants book under the guardian's phone with their own name. */
  async bookingIdentity(sub: string, dependantId?: string) {
    const p = await this.prisma.patientProfile.findUnique({ where: { sub } });
    if (!p || p.deletedAt) throw notFound('PROFILE_NOT_FOUND', 'Complete your profile first');
    if (dependantId) {
      const d = await this.prisma.dependant.findFirst({ where: { id: dependantId, guardianSub: sub, deletedAt: null } });
      if (!d) throw forbidden('NOT_GUARDIAN', 'Not a guardian of this dependant');
      return { phone: p.phone ?? '', firstNameEn: d.nameEn.split(' ')[0], lastNameEn: d.nameEn.split(' ').slice(1).join(' ') || d.nameEn, gender: d.gender ?? undefined, nationalId: undefined, email: p.email ?? undefined, forDependant: true, locale: p.preferredLocale };
    }
    const parts = (p.nameEn ?? '').trim().split(/\s+/);
    if (!p.phone || !parts[0]) throw badRequest('PROFILE_INCOMPLETE', 'Name and phone are required to book');
    return { phone: p.phone, firstNameEn: parts[0], lastNameEn: parts.slice(1).join(' ') || parts[0], gender: p.gender ?? undefined, nationalId: p.nationalIdEnc ? decryptField(p.nationalIdEnc) : undefined, email: p.email ?? undefined, forDependant: false, locale: p.preferredLocale };
  }

  async profileBySub(sub: string) {
    return this.prisma.patientProfile.findUnique({ where: { sub } });
  }
  async incrementNoShow(sub: string) {
    await this.prisma.patientProfile.updateMany({ where: { sub }, data: { noShowCount: { increment: 1 } } });
  }

  /**
   * AH-C2 P12-11d W3 `patient-identity.incrementNoShow` owner command. Closed input `{ sub, noShowId }`; `noShowId` is the caller's
   * stable business id of ONE no-show occurrence (booking/appointment id). Durable idempotency: the ledger row in `KvState`
   * (`patient-identity:no-show:<noShowId>`) and the atomic increment run in ONE owner transaction, so a retry after the transport TTL
   * (or with another transport key) still increments at most once. Unknown subject -> typed 404 and the ledger row rolls back.
   * The answer is `{ applied }` only (the counter value is not returned: P12-10 lists counters as needing their own class F decision).
   */
  async incrementNoShowCommand(input: unknown): Promise<{ applied: boolean }> {
    const { sub, noShowId } = validateIncrementNoShowInput(input);
    const key = noShowLedgerKey(noShowId);
    const ledgerSubject = (row: { value?: unknown } | null): unknown => (row?.value as { sub?: unknown } | undefined)?.sub;
    try {
      return await this.prisma.$transaction(async (tx) => {
        const existing = await tx.kvState.findUnique({ where: { key } });
        if (existing) {
          if (ledgerSubject(existing) === sub) return { applied: false };
          throw conflict('NO_SHOW_KEY_REUSED', 'noShowId is already recorded for another subject');
        }
        await tx.kvState.create({ data: { key, value: { sub, at: new Date().toISOString() } } });
        const r = await tx.patientProfile.updateMany({ where: { sub }, data: { noShowCount: { increment: 1 } } });
        if (!r.count) throw notFound('PROFILE_NOT_FOUND', 'Profile not found'); // rolls the ledger row back: a typo cannot burn an event id
        return { applied: true };
      });
    } catch (e) {
      // only a concurrent P2002 on the ledger key takes this branch; the loser's increment rolled back with its transaction
      if ((e as { code?: unknown })?.code === 'P2002') {
        const ledger = await this.prisma.kvState.findUnique({ where: { key } });
        if (ledger && ledgerSubject(ledger) === sub) return { applied: false };
        if (ledger) throw conflict('NO_SHOW_KEY_REUSED', 'noShowId is already recorded for another subject');
      }
      throw e;
    }
  }

  // ── dependants (KXM-AC-03) ──
  async addDependant(u: AuthUser, i: { nameEn: string; nameAr?: string; dateOfBirth: string; gender?: string; relationship: string; evidence?: string }) {
    await this.ensureProfile(u);
    const dob = birthDate(i.dateOfBirth);
    const nameEn = personName(i.nameEn);
    const nameAr = i.nameAr ? personName(i.nameAr) : i.nameAr;
    const expiresAt = new Date(dob);
    expiresAt.setUTCFullYear(expiresAt.getUTCFullYear() + AGE_OF_MAJORITY);
    if (expiresAt <= new Date()) throw badRequest('DEPENDANT_ADULT', 'Dependants must be under 18; adults create their own account (KA06)');
    return this.prisma.dependant.create({ data: { guardianSub: u.sub, nameEn, nameAr, dateOfBirth: dob, gender: i.gender, relationship: i.relationship, evidence: i.evidence, expiresAt } });
  }
  async listDependants(sub: string) {
    const rows = await this.prisma.dependant.findMany({ where: { guardianSub: sub, deletedAt: null }, orderBy: { createdAt: 'asc' } });
    return rows.map((d) => ({ ...d, guardianAccessExpired: !!d.expiresAt && d.expiresAt <= new Date() }));
  }
  async updateDependant(sub: string, id: string, i: { nameEn?: string; nameAr?: string; gender?: string; relationship?: string }) {
    const data = { ...i };
    if (data.nameEn !== undefined) data.nameEn = personName(data.nameEn);
    if (data.nameAr) data.nameAr = personName(data.nameAr);
    const r = await this.prisma.dependant.updateMany({ where: { id, guardianSub: sub, deletedAt: null }, data });
    if (!r.count) throw notFound('DEPENDANT_NOT_FOUND', 'Dependant not found');
    return this.prisma.dependant.findUnique({ where: { id } });
  }
  async removeDependant(sub: string, id: string) {
    const r = await this.prisma.dependant.updateMany({ where: { id, guardianSub: sub, deletedAt: null }, data: { deletedAt: new Date() } });
    if (!r.count) throw notFound('DEPENDANT_NOT_FOUND', 'Dependant not found');
    return { ok: true };
  }
  /** Guardian access ends at age of majority. */
  async assertGuardian(sub: string, dependantId: string) {
    const d = await this.prisma.dependant.findFirst({ where: { id: dependantId, guardianSub: sub, deletedAt: null } });
    if (!d) throw forbidden('NOT_GUARDIAN', 'Not a guardian of this dependant');
    if (d.expiresAt && d.expiresAt <= new Date()) throw forbidden('GUARDIAN_ACCESS_EXPIRED', 'Dependant reached age of majority');
    return d;
  }

  // AH-C2 P12-11b-bc: narrow PatientProfile read ops of the patient-identity port (rule in profile-read-ops.ts; booleans, market, locale, opaque ids and counts only; never a name, phone, email, birth date or timestamp).
  profileFacts(input: { sub?: unknown } | undefined) { return profileFacts(this.prisma.patientProfile as never, input); }
  surgicalIntakeMissing(input: { sub?: unknown; required?: unknown } | undefined): Promise<{ missing: string[] }> { return surgicalIntakeMissing(this.prisma.patientProfile as never, input); }
  resolveSubByAccountId(input: { accountId?: unknown } | undefined) { return resolveSubByAccountId(this.prisma.patientProfile as never, input); }
  scanProfiles(input: Parameters<typeof scanProfiles>[1]) { return scanProfiles(this.prisma.patientProfile as never, input); }
  /** The narrow row N5 needs (the shared masks run in service-ports/patient-account-card-op.ts). */
  profileCardRow(a: { where: { sub: string }; select: Record<string, boolean> }) { return this.prisma.patientProfile.findUnique(a as never) as never; }
  contactChannelState(input: Parameters<typeof contactChannelState>[1]) { return contactChannelState(this.prisma as never, input); }
  // AH-C2 P12-12a (W981): narrow guardian read ops G1 to G4 of the patient-identity port (rule in guardian-read-ops.ts; owner clock; booleans, counts and opaque ids only).
  guardianFacts(input: { sub?: unknown; dependantId?: unknown } | undefined) { return guardianFacts(this.prisma.dependant as never, input, new Date()); }
  guardianSummary(input: { sub?: unknown; since?: unknown } | undefined) { return guardianSummary(this.prisma.dependant as never, input); }
  dependantsLive(input: { ids?: unknown } | undefined) { return dependantsLive(this.prisma.dependant as never, input, new Date()); }
  guardianDependantIds(input: { sub?: unknown } | undefined) { return guardianDependantIds(this.prisma.dependant as never, input, new Date()); }

  // ── consent centre (KXM-AC-04) ──
  async consents(sub: string) {
    const rows = await this.prisma.consentRecord.findMany({ where: { sub }, orderBy: { createdAt: 'desc' } });
    return CONSENT_PURPOSES.map((purpose) => {
      const last = rows.find((r) => r.purpose === purpose);
      return { purpose, granted: last?.granted ?? false, version: last?.version ?? null, updatedAt: last?.createdAt ?? null };
    });
  }
  async consentHistory(sub: string) {
    return this.prisma.consentRecord.findMany({ where: { sub }, orderBy: { createdAt: 'desc' }, take: 200 });
  }
  /** Append-only audit row + PatientConsentUpdated event, same transaction (ConsentService). `source` stays accepted as a plain string for older callers. */
  async setConsent(sub: string, purpose: string, granted: boolean, source: string | SetConsentOpts = 'app') {
    return this.consentSvc.setConsent(sub, purpose, granted, typeof source === 'string' ? { source } : source);
  }
  async hasConsent(sub: string, purpose: ConsentPurpose): Promise<boolean> {
    return this.consentSvc.hasConsent(sub, purpose);
  }

  // ── Kiorly record link rule (KXM-AC-07) ──
  async linkKiorlyPatient(i: { sub: string; dependantId?: string; clinicId: string; kiorlyPatientId: string; evidence: 'PHONE' | 'NATIONAL_ID' | 'PHONE_AND_NATIONAL_ID' }) {
    const existing = await this.providerAccess.kiorlyPatientLink().findMany({ where: { sub: i.sub, clinicId: i.clinicId, dependantId: i.dependantId ?? null } });
    if (existing.some((l) => l.kiorlyPatientId === i.kiorlyPatientId)) return existing.find((l) => l.kiorlyPatientId === i.kiorlyPatientId)!;
    // Never auto-merge: a different Kiorly patient for the same Kiorly subject+clinic is parked for human review.
    const status = existing.length ? 'CONFLICT_REVIEW' : 'LINKED';
    return this.providerAccess.kiorlyPatientLink().create({ data: { sub: i.sub, dependantId: i.dependantId, clinicId: i.clinicId, kiorlyPatientId: i.kiorlyPatientId, evidence: i.evidence, status } });
  }
  async recordIdentityConflict(sub: string, clinicId: string, detail: string) {
    return this.providerAccess.kiorlyPatientLink().create({ data: { sub, clinicId, kiorlyPatientId: `conflict:${Date.now()}`, evidence: detail.slice(0, 40), status: 'CONFLICT_REVIEW' } });
  }
  links(sub: string) {
    return this.providerAccess.kiorlyPatientLink().findMany({ where: { sub }, orderBy: { createdAt: 'desc' } });
  }

  // ── export & deletion (KXM-AC-06) ──
  async buildExport(sub: string) {
    const p = await this.prisma.patientProfile.findUnique({ where: { sub } });
    const out: Record<string, unknown> = {
      generatedAt: new Date().toISOString(),
      profile: p ? { ...this.present(p), nationalId: p.nationalIdEnc ? decryptField(p.nationalIdEnc) : null } : null,
      dependants: await this.prisma.dependant.findMany({ where: { guardianSub: sub } }),
      consents: await this.consentHistory(sub),
      kiorlyLinks: await this.links(sub),
    };
    for (const [name, fn] of this.exporters) out[name] = await fn(sub);
    if (this.providerDataRemote()) { const theirs = await this.providerData!.exportFor(sub); for (const [k, v] of Object.entries(theirs)) if (!(k in out)) out[k] = v; } // bookings and the other provider-held data
    return out;
  }

  async requestExport(sub: string) {
    const result = await this.buildExport(sub);
    const r = await this.prisma.dataRequest.create({ data: { sub, kind: 'EXPORT', status: 'COMPLETED', result: result as any, completedAt: new Date() } });
    return { id: r.id, ...result };
  }

  async requestDeletion(sub: string, opts: { includeExport?: boolean }) {
    const exportData = opts.includeExport ? await this.buildExport(sub) : undefined;
    await this.performDeletion(sub, { viaIdp: false });
    return { ok: true, deleted: true, ...(exportData ? { export: exportData } : {}), note: 'Legally required booking/payment records are retained without personal identifiers' };
  }

  private async performDeletion(sub: string, _o: { viaIdp: boolean }) {
    const req = await this.prisma.dataRequest.create({ data: { sub, kind: 'DELETION' } });
    await this.anonymizeContributions(sub);
    // Provider-owned work runs OUTSIDE the batch below (a batch $transaction takes only this database's PrismaPromises; an owner-port call is a plain Promise and cannot join it).
    // Each step is idempotent and keyed (the data request id), so a failed request is retried by the caller and replays what already ran.
    if (this.providerDataRemote()) await this.providerData!.anonymizeFor(sub, req.id);
    await this.providerAccess.kiorlyPatientLink().deleteMany({ where: { sub } });
    await this.prisma.$transaction([
      this.prisma.patientProfile.updateMany({ where: { sub }, data: { phone: null, email: null, nameEn: null, nameAr: null, dateOfBirth: null, gender: null, nationalIdEnc: null, nationalIdHash: null, deletedAt: new Date() } }),
      this.prisma.dependant.updateMany({ where: { guardianSub: sub }, data: { nameEn: 'deleted', nameAr: null, deletedAt: new Date() } }),
      this.prisma.dashboardLayout.deleteMany({ where: { sub } }),
      this.prisma.dataRequest.update({ where: { id: req.id }, data: { status: 'COMPLETED', completedAt: new Date() } }),
    ]);
    await this.sessions.revokeAllForSub(sub);
  }

  /**
   * AH-C2 P12-11d W4 `patient-identity.performDeletion` owner command: the owner-side deletion unit. Closed input
   * `{ sub, dataRequestId }` (the orchestrator generates one opaque id per logical deletion and reuses it on every retry, as the provider
   * business key `dsar-anon:<dataRequestId>` and as the transport key `profile-deletion:<dataRequestId>`).
   *
   * Order (the legacy order of `performDeletion`, with the request id supplied by the caller so the provider work can be keyed first):
   *   1. replay check on the DataRequest row (COMPLETED for the same sub/DELETION -> answer with ZERO side effects; another sub/kind -> 409);
   *   2. owner-process registered contributors (`anonymizeContributions`, each idempotent);
   *   3. provider `anonymizeFor(sub, dataRequestId)` OUTSIDE the platform transaction, only when the provider handle is remote/bound;
   *   4. provider-owned `kiorlyPatientLink.deleteMany({ where: { sub } })`, outside;
   *   5. ONE owner interactive transaction holding ALL platform writes: DataRequest create (same id) if absent, PatientProfile
   *      anonymisation (the eight columns + deletedAt), Dependant anonymisation (DW4: nameEn 'deleted', nameAr null, deletedAt),
   *      DashboardLayout deletion, AuthSession revocation, DataRequest COMPLETED. All-or-nothing; no provider call inside it.
   * A retry that finds the row COMPLETED replays without writes; a concurrent duplicate (P2002 on the id) re-reads and replays or conflicts.
   */
  async performDeletionCommand(input: unknown): Promise<{ dataRequestId: string; completed: true }> {
    const { sub, dataRequestId } = validatePerformDeletionInput(input);
    const conflictRow = (row: { sub?: unknown; kind?: unknown } | null): boolean => !!row && (row.sub !== sub || row.kind !== 'DELETION');
    const existing = await this.prisma.dataRequest.findUnique({ where: { id: dataRequestId } });
    if (existing) {
      if (conflictRow(existing)) throw conflict('DELETION_REQUEST_CONFLICT', 'dataRequestId belongs to another subject or another request kind');
      if (existing.status === 'COMPLETED') return { dataRequestId, completed: true };
    }
    // Owner-side pre-steps stay OUTSIDE the platform transaction (legacy order: contributors, provider, provider-owned link delete).
    await this.anonymizeContributions(sub);
    const providerData = this.providerData;
    if (providerData && this.providerDataRemote()) await providerData.anonymizeFor(sub, dataRequestId);
    await this.providerAccess.kiorlyPatientLink().deleteMany({ where: { sub } });
    const now = new Date();
    try {
      return await this.prisma.$transaction(async (tx) => {
        const row = await tx.dataRequest.findUnique({ where: { id: dataRequestId } });
        if (row) {
          if (conflictRow(row)) throw conflict('DELETION_REQUEST_CONFLICT', 'dataRequestId belongs to another subject or another request kind');
          if (row.status === 'COMPLETED') return { dataRequestId, completed: true as const }; // a concurrent call finished it: no write
        } else {
          await tx.dataRequest.create({ data: { id: dataRequestId, sub, kind: 'DELETION' } });
        }
        // the legacy batch, now atomic with the request row in ONE owner transaction
        await tx.patientProfile.updateMany({ where: { sub }, data: { phone: null, email: null, nameEn: null, nameAr: null, dateOfBirth: null, gender: null, nationalIdEnc: null, nationalIdHash: null, deletedAt: now } });
        await tx.dependant.updateMany({ where: { guardianSub: sub }, data: { nameEn: 'deleted', nameAr: null, deletedAt: now } }); // DW4 (P12-12d ships here)
        await tx.dashboardLayout.deleteMany({ where: { sub } });
        await tx.authSession.updateMany({ where: { sub, revokedAt: null }, data: { revokedAt: now } });
        await tx.dataRequest.update({ where: { id: dataRequestId }, data: { status: 'COMPLETED', completedAt: now } });
        return { dataRequestId, completed: true as const };
      }, { timeout: 15000, maxWait: 5000 });
    } catch (e) {
      if ((e as { code?: unknown })?.code === 'P2002') {
        const row = await this.prisma.dataRequest.findUnique({ where: { id: dataRequestId } });
        if (row && !conflictRow(row) && row.status === 'COMPLETED') return { dataRequestId, completed: true };
        if (row && conflictRow(row)) throw conflict('DELETION_REQUEST_CONFLICT', 'dataRequestId belongs to another subject or another request kind');
      }
      throw e;
    }
  }
}
