import { Inject, Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { dependantsLive, guardianDependantIds, guardianFacts, guardianSummary } from './guardian-read-ops';
import { dependantAuthority as dependantAuthorityOp, dependantBookingIdentity as dependantBookingIdentityOp, dependantLabels as dependantLabelsOp } from './dependant-authority-ops';
import { dependantAddLedgerKey, ledgerDependantId, prepareDependantPatch, prepareNewDependant, validateAddDependantInput, validateRemoveDependantInput, validateUpdateDependantInput, type AddDependantAnswer, type RemoveDependantAnswer, type UpdateDependantAnswer } from './dependant-write-ops';
import { contactChannelState, profileFacts, resolveSubByAccountId, scanProfiles, surgicalIntakeMissing } from './profile-read-ops';
import { createIdentityPhoneOwnerOps, type ConfirmAddressPhoneAnswer, type DisplayNameProjectionAnswer, type IdentityPhoneOwnerOpsOptions, type ResolveSubByPhoneAnswer } from './identity-phone-owner-ops';
import { noShowLedgerKey, profileCommandAnswer, validateEnsureProfileInput, validateIncrementNoShowInput, validatePerformDeletionInput, validateUpdateProfileInput, type ProfileCommandAnswer, type ProfileSeed } from './profile-write-ops';
import { validateRevokeCareFamilyGrantInput, validateUpdateCareFamilyGrantScopesInput, type RevokeCareFamilyGrantAnswer, type UpdateCareFamilyGrantScopesAnswer } from './care-grant-write-ops';
import { PatientProfile } from '@kiorly/prisma-client';
import { blindIndex, decryptField, encryptField } from '../common/crypto';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { AuthUser } from '../common/auth';
import { AuthSessionService } from '../auth/auth-public';
import { MarketService } from '../market/market-public';
import { OutboxService } from '../outbox/outbox-public';
import { GROWTH_FACTS, type GrowthFactsPort } from '../common/ports/growth.port';
import { growthKey, subRefOf } from '../common/privacy-hash';
import { deliverOwnerDsarExport, readClosedFields, type DataRequestRowLike, type OwnerDsarDeps } from './owner-privacy-ops';
import { birthDate, personName } from '../common/person-fields';
import { PrismaService } from '../prisma/prisma.service';
import { ProvidersService } from '../providers/providers-public';
import { ALL_CONSENT_PURPOSES, ConsentService, CORE_CONSENT_PURPOSES, type SetConsentOpts } from './consent/consent.service';
import { CONSENT_ERROR_CODES, ConsentPortError, createConsentReadPort, parseEffectiveConsentAnswer, type ConsentReadInput, type EffectiveConsentAnswer } from './consent/consent-port';
import { createConsentTriStateReadPort, parseConsentTriStateAnswer, type ConsentTriStateAnswer } from './consent/consent-tristate';
import { CONSENT_CHANGES_DEFAULT_LIMIT, createConsentChangeFeedReadPort, parseConsentChangesAnswer, parseConsentChangesInput, type ConsentChangesAnswer } from './consent/consent-change-feed';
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
    // AH-C2 P12-12d: the legacy preparation (birthDate, personName, expiresAt = dob + 18 years, under-18 rule) is shared with
    // the owner command `addDependant` (dependant-write-ops.ts); the legacy method keeps its row answer for current callers.
    return this.prisma.dependant.create({ data: { guardianSub: u.sub, ...prepareNewDependant(i, new Date()) } });
  }
  async listDependants(sub: string) {
    const rows = await this.prisma.dependant.findMany({ where: { guardianSub: sub, deletedAt: null }, orderBy: { createdAt: 'asc' } });
    return rows.map((d) => ({ ...d, guardianAccessExpired: !!d.expiresAt && d.expiresAt <= new Date() }));
  }
  async updateDependant(sub: string, id: string, i: { nameEn?: string; nameAr?: string; gender?: string; relationship?: string }) {
    // AH-C2 P12-12d: the legacy normalisation is shared with the owner command `updateDependant` (dependant-write-ops.ts).
    const data = prepareDependantPatch(i);
    const r = await this.prisma.dependant.updateMany({ where: { id, guardianSub: sub, deletedAt: null }, data });
    if (!r.count) throw notFound('DEPENDANT_NOT_FOUND', 'Dependant not found');
    return this.prisma.dependant.findUnique({ where: { id } });
  }
  async removeDependant(sub: string, id: string) {
    const r = await this.prisma.dependant.updateMany({ where: { id, guardianSub: sub, deletedAt: null }, data: { deletedAt: new Date() } });
    if (!r.count) throw notFound('DEPENDANT_NOT_FOUND', 'Dependant not found');
    return { ok: true };
  }

  /**
   * AH-C2 P12-12d `patient-identity.addDependant` owner command (DW1). Closed input
   * `{ sub, callId, principal?, dependant: { nameEn, nameAr?, dateOfBirth, gender?, relationship, evidence? } }`; the answer is
   * the narrow non-identifying acknowledgement `{ added, dependantId }` only - never the dependant row.
   *
   * Legacy order kept: ensure-first (the profile may be created and PatientRegistered fired once by the creator), then every
   * legacy rule (birthDate -> INVALID_DOB, personName -> PERSON_NAME_INVALID, expiresAt = dob + 18 years, under-18 -> DEPENDANT_ADULT).
   * Durable idempotency beyond the 24 h transport cache: the caller's `callId` of ONE logical add is remembered in `KvState`
   * (`patient-identity:dependant-add:` + [sub, callId], value `{ dependantId, at }` only) in the SAME owner transaction as the
   * `Dependant` create. A replay with a new transport key answers `{ added: false, dependantId }` and creates nothing; a concurrent
   * duplicate (P2002 on the ledger key) rolls its transaction (including its create) back, re-reads the committed ledger row and
   * replays. Transport key recipe: `dependant-add:<sub>:<callId>`.
   */
  async addDependantCommand(input: unknown): Promise<AddDependantAnswer> {
    const { sub, callId, principal, dependant } = validateAddDependantInput(input);
    await this.ensureProfileWithOutcome({ sub, ...(principal ?? {}) });
    const now = new Date();
    const prepared = prepareNewDependant(dependant, now);
    const key = dependantAddLedgerKey(sub, callId);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const existing = await tx.kvState.findUnique({ where: { key } });
        if (existing) {
          const dependantId = ledgerDependantId(existing);
          if (!dependantId) throw conflict('DEPENDANT_ADD_KEY_REUSED', 'callId ledger row for this subject is unreadable');
          return { added: false, dependantId };
        }
        // The ledger row is written after the create but inside the SAME transaction: a concurrent duplicate blocks on the unique
        // `KvState.key`, then rolls back as a whole (its Dependant insert included) and replays the committed ledger row below.
        const created = await tx.dependant.create({ data: { guardianSub: sub, ...prepared } });
        await tx.kvState.create({ data: { key, value: { dependantId: created.id, at: now.toISOString() } } });
        return { added: true, dependantId: created.id };
      });
    } catch (e) {
      // only a concurrent P2002 on the ledger key takes this branch; the loser's Dependant insert rolled back with its transaction
      if ((e as { code?: unknown })?.code === 'P2002') {
        const ledger = await this.prisma.kvState.findUnique({ where: { key } });
        const dependantId = ledgerDependantId(ledger);
        if (dependantId) return { added: false, dependantId };
      }
      throw e;
    }
  }

  /**
   * AH-C2 P12-12d `patient-identity.updateDependant` owner command (DW2). Closed input `{ sub, dependantId, patch: { nameEn?, nameAr?, gender?, relationship? } }`;
   * the answer is `{ updated: true, dependantId }` only (no row read back). Same legacy rules and normalisation as `updateDependant`
   * (prepareDependantPatch: personName on a present nameEn and on a truthy nameAr; gender/nameAr null clear their nullable column;
   * relationship is written as sent). Scoped to `{ id: dependantId, guardianSub: sub, deletedAt: null }`: a missing id, another
   * guardian's row or a soft-deleted row is the legacy 404 DEPENDANT_NOT_FOUND and nothing is written. Naturally idempotent: the
   * patch is an absolute assignment, so a retry with a new transport key leaves the same row values. Transport key recipe:
   * `dependant-update:<sub>:<dependantId>:<callId>`.
   */
  async updateDependantCommand(input: unknown): Promise<UpdateDependantAnswer> {
    const { sub, dependantId, patch } = validateUpdateDependantInput(input);
    const data = prepareDependantPatch(patch);
    const r = await this.prisma.dependant.updateMany({ where: { id: dependantId, guardianSub: sub, deletedAt: null }, data });
    if (!r.count) throw notFound('DEPENDANT_NOT_FOUND', 'Dependant not found');
    return { updated: true, dependantId };
  }

  /**
   * AH-C2 P12-12d `patient-identity.removeDependant` owner command (DW3). Closed input `{ sub, dependantId }`; the answer is
   * `{ removed, dependantId }` only. Plain legacy soft delete of the guardian-owned live row (`deletedAt = now`, never the DW4
   * anonymisation: names stay until W4 runs, which anonymises every dependant of the subject regardless of this flag).
   * Durable idempotency on the row state: a repeat for the same guardian (new transport key, after the TTL) matches no live row,
   * reads only `{ guardianSub, deletedAt }` and answers `{ removed: false, dependantId }` without rewriting `deletedAt`; an unknown
   * id or another guardian's row (live or already deleted) is the legacy 404 DEPENDANT_NOT_FOUND. Transport key recipe:
   * `dependant-remove:<sub>:<dependantId>:<callId>`.
   */
  async removeDependantCommand(input: unknown): Promise<RemoveDependantAnswer> {
    const { sub, dependantId } = validateRemoveDependantInput(input);
    const r = await this.prisma.dependant.updateMany({ where: { id: dependantId, guardianSub: sub, deletedAt: null }, data: { deletedAt: new Date() } });
    if (r.count) return { removed: true, dependantId };
    const row = await this.prisma.dependant.findUnique({ where: { id: dependantId }, select: { guardianSub: true, deletedAt: true } });
    if (row && row.guardianSub === sub && row.deletedAt) return { removed: false, dependantId };
    throw notFound('DEPENDANT_NOT_FOUND', 'Dependant not found');
  }

  /**
   * Q-308 (C10 S3a) `patient-identity.updateCareFamilyGrantScopes` owner command. Closed input `{ sub, grantId, scopes }`; answer
   * `{ updated: true, grantId, scopes }` (scopes only, never owner/member/status fields). Legacy `setScopes` scope rule: only the grant
   * owner (`ownerSub`) may narrow/widen while status is PENDING or ACTIVE and `revokedAt` is null; anything else is 404 GRANT_NOT_FOUND
   * and writes nothing. Naturally idempotent on absolute scope assignment (a retry with a new transport key writes the same scopes).
   * Transport key recipe: `care-grant-scopes:<sub>:<grantId>:<callId>`. Audit rows stay with the caller's local RecordAccessEvent (MARKETPLACE).
   */
  async updateCareFamilyGrantScopesCommand(input: unknown): Promise<UpdateCareFamilyGrantScopesAnswer> {
    const { sub, grantId, scopes } = validateUpdateCareFamilyGrantScopesInput(input);
    const r = await this.prisma.careFamilyGrant.updateMany({ where: { id: grantId, ownerSub: sub, status: { in: ['PENDING', 'ACTIVE'] }, revokedAt: null }, data: { scopes } });
    if (!r.count) throw notFound('GRANT_NOT_FOUND', 'Unknown grant');
    return { updated: true, grantId, scopes };
  }

  /**
   * Q-308 (C10 S3a) `patient-identity.revokeCareFamilyGrant` owner command. Closed input `{ sub, grantId }` (`sub` is owner or member,
   * matching legacy `revokeDelegation` permission); answer `{ revoked, grantId }`. Updates only a PENDING or ACTIVE row to REVOKED with
   * `revokedAt`; on a repeat by the same owner/member after the row is already REVOKED answers `{ revoked: false, grantId }` without
   * rewriting `revokedAt` (durable-state idempotency like `removeDependantCommand`). Unknown id or a caller who is neither owner nor member
   * is 404 GRANT_NOT_FOUND. Transport key recipe: `care-grant-revoke:<sub>:<grantId>:<callId>`.
   */
  async revokeCareFamilyGrantCommand(input: unknown): Promise<RevokeCareFamilyGrantAnswer> {
    const { sub, grantId } = validateRevokeCareFamilyGrantInput(input);
    const r = await this.prisma.careFamilyGrant.updateMany({ where: { id: grantId, OR: [{ ownerSub: sub }, { memberSub: sub }], status: { in: ['PENDING', 'ACTIVE'] } }, data: { status: 'REVOKED', revokedAt: new Date() } });
    if (r.count) return { revoked: true, grantId };
    const row = await this.prisma.careFamilyGrant.findUnique({ where: { id: grantId }, select: { ownerSub: true, memberSub: true, status: true } });
    if (row && (row.ownerSub === sub || row.memberSub === sub) && row.status === 'REVOKED') return { revoked: false, grantId };
    throw notFound('GRANT_NOT_FOUND', 'Unknown grant');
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

  // Q-717 owner phone and display-name ops (pure rules in identity-phone-owner-ops.ts; non-disclosing answers, non-mutating reads only).
  private identityPhoneOpsBundle?: ReturnType<typeof createIdentityPhoneOwnerOps>;
  private identityPhoneOpsOpts?: IdentityPhoneOwnerOpsOptions;
  private phoneOwnerOps() {
    if (!this.identityPhoneOpsBundle) this.identityPhoneOpsBundle = createIdentityPhoneOwnerOps({ patientProfile: this.prisma.patientProfile as never }, this.identityPhoneOpsOpts);
    return this.identityPhoneOpsBundle;
  }
  /** Optional additive hook injection (distributed `RateLimiter` such as PgRateLimiter, audit sink, test clock). Constructor is unchanged. Default is per-instance in-memory fixed-window limiter + no-op audit. */
  configureIdentityPhoneOps(opts: IdentityPhoneOwnerOpsOptions): void { this.identityPhoneOpsOpts = opts; this.identityPhoneOpsBundle = undefined; }
  displayNameProjection(input: unknown, caller?: string): Promise<DisplayNameProjectionAnswer> { return this.phoneOwnerOps().displayNameProjection(input, caller); }
  resolveSubByPhone(input: unknown, caller?: string): Promise<ResolveSubByPhoneAnswer> { return this.phoneOwnerOps().resolveSubByPhone(input, caller); }
  confirmAddressPhone(input: unknown, caller?: string): Promise<ConfirmAddressPhoneAnswer> { return this.phoneOwnerOps().confirmAddressPhone(input, caller); }
  // AH-C2 P12-12a (W981): narrow guardian read ops G1 to G4 of the patient-identity port (rule in guardian-read-ops.ts; owner clock; booleans, counts and opaque ids only).
  guardianFacts(input: { sub?: unknown; dependantId?: unknown } | undefined) { return guardianFacts(this.prisma.dependant as never, input, new Date()); }
  guardianSummary(input: { sub?: unknown; since?: unknown } | undefined) { return guardianSummary(this.prisma.dependant as never, input); }
  dependantsLive(input: { ids?: unknown } | undefined) { return dependantsLive(this.prisma.dependant as never, input, new Date()); }
  guardianDependantIds(input: { sub?: unknown } | undefined) { return guardianDependantIds(this.prisma.dependant as never, input, new Date()); }
  // Q-718 (AH-C2 P12-12 F1/F5/F6/F7 dependant-side slice): owner-side dependant authority engine, authorised minor-name presentation and the minimum booking identity. Pure rules in dependant-authority-ops.ts; owner clock; no raw DOB-derived date, dateOfBirth or evidence crosses.
  dependantAuthority(input: unknown) { return dependantAuthorityOp(this.prisma.dependant as never, input, new Date()); }
  dependantLabels(input: unknown) { return dependantLabelsOp(this.prisma.dependant as never, input, new Date()); }
  dependantBookingIdentity(input: unknown) { return dependantBookingIdentityOp(this.prisma.dependant as never, input, new Date()); }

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

  /**
   * Q-314 (C10 S3b) `patient-identity.effectiveConsent` owner read. Closed input `{ sub, purpose }` (unknown keys, invalid shape or
   * throwing getters/proxies refuse 400 `CONSENT_INPUT_INVALID` before any read). Uses shared `createConsentReadPort` (`createdAt desc, id desc`
   * order, identical to `hasConsent`) over a narrow Prisma select of ONLY `{ id, createdAt, granted, version }` — never ipHash, evidence, source
   * or channel. Unknown subject (no PatientProfile) returns `known: false, granted: false` without reading rows (orphan rows never grant).
   * Answer is validated and narrowed to exactly `{ known, granted, version, asOf }`; source errors become fixed-code `SOURCE_UNAVAILABLE`
   * (never the underlying cause, row or subject value).
   */
  async effectiveConsentRead(input: unknown): Promise<EffectiveConsentAnswer> {
    const bad = () => new ConsentPortError(CONSENT_ERROR_CODES.INPUT_INVALID);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw bad();
    const o = input as Record<string, unknown>;
    let keys: string[]; let sub: unknown; let purpose: unknown;
    try { keys = Object.keys(o); sub = o.sub; purpose = o.purpose; } catch { throw bad(); }
    if (keys.length !== 2 || !keys.includes('sub') || !keys.includes('purpose')) throw bad();
    const port = createConsentReadPort({
      subjectExists: async (s) => (await this.prisma.patientProfile.findUnique({ where: { sub: s }, select: { sub: true } })) !== null,
      listRows: (s, p) => this.prisma.consentRecord.findMany({ where: { sub: s, purpose: p }, select: { id: true, createdAt: true, granted: true, version: true } }),
    });
    return parseEffectiveConsentAnswer(await port.effectiveConsent({ sub, purpose } as ConsentReadInput));
  }

  /**
   * Q-693 `patient-identity.consentState` owner read (`0.100.0` adds `withdrawnAt` for IR option 1 cutoff parity). Same closed `{ sub, purpose }` input rule, narrow `select`
   * (already includes `createdAt`) and error mapping family as `effectiveConsentRead` (unchanged, still checks `PatientProfile`), but `consentState` NEVER reads `PatientProfile`
   * and calls `ConsentRecord.findMany` once: zero rows -> `NO_ROW` (`version: null`, `withdrawnAt: null`); latest `(createdAt desc, id desc)` row decides `GRANTED` (`withdrawnAt: null`,
   * no cutoff) or `NO_GRANT` (`version: row.version ?? null`, `withdrawnAt: row.createdAt` ISO — the withdrawal row `createdAt` cutoff, consumer drops only `occurredAt <= withdrawnAt`
   * and keeps later touches, NEVER `asOf` read clock). Failures/invalid input never return `NO_ROW` or a cutoff.
   */
  async consentStateRead(input: unknown): Promise<ConsentTriStateAnswer> {
    const bad = () => new ConsentPortError(CONSENT_ERROR_CODES.INPUT_INVALID);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw bad();
    const o = input as Record<string, unknown>;
    let keys: string[]; let sub: unknown; let purpose: unknown;
    try { keys = Object.keys(o); sub = o.sub; purpose = o.purpose; } catch { throw bad(); }
    if (keys.length !== 2 || !keys.includes('sub') || !keys.includes('purpose')) throw bad();
    const port = createConsentTriStateReadPort({
      listRows: (s, p) => this.prisma.consentRecord.findMany({ where: { sub: s, purpose: p }, select: { id: true, createdAt: true, granted: true, version: true } }),
    });
    return parseConsentTriStateAnswer(await port.consentState({ sub, purpose } as ConsentReadInput));
  }

  /**
   * Q-706 `patient-identity.consentChanges` owner change-feed read. Closed input `{ cursor?, limit? }` (unknown keys, invalid
   * shape/cursor/limit refuse 400 `CONSENT_INPUT_INVALID` before any read). Bounded page: ONE `ConsentRecord.findMany` reads at most
   * `limit + 1` rows ordered by `(createdAt asc, id asc)`, strictly after the cursor (`createdAt > c OR (createdAt = c AND id > c.id)`),
   * narrow select of ONLY `{ id, sub, purpose, granted, version, createdAt }` — never ipHash, evidence, source, channel or subRef.
   * No unbounded cross-subject scan: limit <= 200, default 100 (`take` 101..201). Answer is validated/narrowed by
   * `parseConsentChangesAnswer`; source failures become fixed-code `SOURCE_UNAVAILABLE`, malformed/out-of-order rows `ROW_MALFORMED`.
   * This read does NOT enable the automation `CONSENT_CHANGED` trigger (it stays paused).
   */
  async consentChangesRead(input: unknown): Promise<ConsentChangesAnswer> {
    let parsed: ReturnType<typeof parseConsentChangesInput>;
    try { parsed = parseConsentChangesInput(input); } catch { throw new ConsentPortError(CONSENT_ERROR_CODES.INPUT_INVALID); }
    const port = createConsentChangeFeedReadPort({
      listChanges: ({ after, limit }) => this.prisma.consentRecord.findMany({
        where: after ? { OR: [{ createdAt: { gt: after.createdAt } }, { createdAt: after.createdAt, id: { gt: after.id } }] } : undefined,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: limit + 1,
        select: { id: true, sub: true, purpose: true, granted: true, version: true, createdAt: true },
      }),
    });
    return parseConsentChangesAnswer(await port.consentChanges({
      cursor: parsed.cursor ? { createdAt: parsed.cursor.createdAt.toISOString(), id: parsed.cursor.id } : null,
      limit: parsed.limit ?? CONSENT_CHANGES_DEFAULT_LIMIT,
    }));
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

  /** Q-749 owner-internal authorised rights-workflow delivery binding: verifies current caller session + ticket on owner via `deliverOwnerDsarExport`.
   * Never exposed on any cross-service port op (no PORT_DEFS entry, full export never crosses a port); `legalCompletenessStatus` stays PENDING_PROFESSIONAL_VALIDATION. */
  async deliverOwnerDsarExportForSession(sub: string, sessionSid: string | undefined, input: unknown, nowMs: number = Date.now()): Promise<Record<string, unknown>> {
    const refuse = async (resId?: string): Promise<never> => {
      try {
        await this.ownerDsarStoreDeps().audit({ actorSub: typeof sub === 'string' && sub ? sub : 'unknown', action: 'dsar.export_delivery_refused', code: 'DSAR_DELIVERY_REFUSED', ...(resId ? { resourceId: resId } : {}) });
      } catch { /* refusal audit best-effort: refusal is still thrown */ }
      throw forbidden('DSAR_DELIVERY_REFUSED', 'Export delivery is refused');
    };
    if (typeof sub !== 'string' || !sub.trim() || typeof sessionSid !== 'string' || !sessionSid.trim()) return refuse();
    const f = readClosedFields(input, ['requestId', 'deliveryRef']);
    if (!f || typeof f.requestId !== 'string' || typeof f.deliveryRef !== 'string') return refuse();
    return deliverOwnerDsarExport(this.ownerDsarStoreDeps(), { sub, sessionSid, requestId: f.requestId, deliveryRef: f.deliveryRef }, { nowMs, ticketKey: growthKey('dsar-delivery') });
  }

  private ownerDsarStoreDeps(): OwnerDsarDeps {
    const p = this.prisma;
    return {
      findSession: (sid) => p.authSession.findUnique({ where: { sid }, select: { sub: true, revokedAt: true } }),
      upsertExport: async ({ id, sub, result, now }) => {
        const row = await p.dataRequest.upsert({
          where: { id }, update: {},
          create: { id, sub, kind: 'EXPORT', status: 'COMPLETED', result: result as never, requestedAt: now, completedAt: now },
        });
        return { id: row.id, requestedAt: row.requestedAt, result: row.result };
      },
      findExport: async (id) => (await p.dataRequest.findUnique({
        where: { id }, select: { id: true, sub: true, kind: true, status: true, result: true, requestedAt: true, completedAt: true },
      })) as unknown as DataRequestRowLike | null,
      audit: async (ev) => {
        await p.auditLog.create({ data: { actor: ev.actorSub, action: ev.action, resource: 'DataRequest', resourceId: ev.resourceId ?? null, metadata: { code: ev.code } } });
      },
      buildExport: (sub) => this.buildExport(sub),
    };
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
