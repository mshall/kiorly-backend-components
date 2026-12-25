import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { PatientAddress } from '@kiorly/prisma-client';
import { cfg } from '../common/config';
import { decryptField, encryptField } from '../common/crypto';
import { addressForLog, normalizeDistrict } from '../common/district';
import { badRequest, conflict, notFound } from '../common/errors';
import { newId } from '../common/ids';
import { AuthUser } from '../common/auth';
import { PatientService } from '../patient/patient-public';
import { PrismaService } from '../prisma/prisma.service';
import { mapsAdapter } from './maps.adapter';
import { ProvidersService } from '../providers/providers-public';
import { PROVIDER_OWNED_ACCESS, type ProviderOwnedAccess } from '../common/ports/owner-reads.port';
import { OWNER_ACCESS_FLOW, runOwnerAccessTx, type OwnerAccessFlow } from '../service-ports/service-ports-public';

/** R4 (DeepSeek): the maskExpired sweep writes the PROVIDER-owned BookingVisitAddress; it runs only in the provider role (or the monolith 'all'), not in a separated marketplace deployment. */
export const addressMaskSweepEnabled = (role: string | undefined = process.env.KIORLY_SERVICE_ROLE): boolean => {
  const r = (role ?? 'all').trim().toLowerCase();
  return r === 'provider' || r === 'all' || r === '';
};


/** The part of the provider-adapter maps port this module uses (structural; the adapter layer owns the real type). */
interface GeocodePort { geocode(i: { governorate: string; district: string; street?: string }): Promise<{ value: { found: boolean; lat?: number; lng?: number } }> }
/** Wiring flag, default OFF: KX_WIRE_MAPS=true sends geocoding through the provider-adapter layer (and its own PROVIDERS_MAPS_ENABLED flag). */
export const mapsWired = (env: Record<string, string | undefined> = process.env) => env.KX_WIRE_MAPS === 'true';

export interface AddressInput {
  label: string; governorate: string; district: string; street: string;
  building?: string; floor?: string; flat?: string; landmark?: string; lat?: number; lng?: number; makeDefault?: boolean;
}
/** The encrypted part (KXMHV01): everything that identifies a doorstep. */
export interface AddressLines { street: string; building?: string; floor?: string; flat?: string; landmark?: string; lat?: number; lng?: number; pinSource?: 'USER' | 'GEOCODED' }
/** Shape sent to Kiorly on the hold (KX-09 §03 visitAddress). Built at call time, never stored or logged in this form. */
export interface VisitAddress { district: string; line1: string; building?: string; floor?: string; flat?: string; landmark?: string; lat?: number; lng?: number }

export const MAX_ADDRESSES = 10;

/**
 * Patient address book (KXMHV01) and the per-booking address snapshot (KXMHV03/10).
 * - Doorstep fields are AES-256-GCM encrypted at rest (FIELD_ENCRYPTION_KEY); governorate + district stay plain (district-level only everywhere else).
 * - NOTHING here is ever logged with an address: log lines/audit rows use addressForLog() (district only).
 * - Addresses live under the patient and on the booking snapshot, NEVER on the provider projection.
 */
@Injectable()
export class AddressService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('address');
  private timer?: NodeJS.Timeout;
  constructor(private readonly prisma: PrismaService, @Inject(PROVIDER_OWNED_ACCESS) private readonly providerAccess: ProviderOwnedAccess, private readonly patients: PatientService, @Optional() @Inject(ProvidersService) private readonly providers?: ProvidersService, @Optional() @Inject(OWNER_ACCESS_FLOW) private readonly ownerFlow?: OwnerAccessFlow) {}

  /** One geocode: the legacy adapter while the wiring flag is off (unchanged), the provider-adapter maps port when on. Never throws into the caller's flow. */
  private async pin(sub: string, q: { governorate: string; district: string; street?: string }): Promise<{ lat: number; lng: number } | null> {
    if (mapsWired() && this.providers) {
      const port = await this.providers.port<never>('maps', { tenantId: 'platform', actor: sub }) as unknown as GeocodePort;
      const r = (await port.geocode(q)).value;
      return r.found && r.lat !== undefined && r.lng !== undefined ? { lat: r.lat, lng: r.lng } : null;
    }
    const g = await mapsAdapter().geocode(q);
    return { lat: g.lat, lng: g.lng };
  }

  onModuleInit() {
    this.patients.registerExport('addresses', async (sub) =>
      // exports are persisted in DataRequest.result: only district-level data goes in (the street lines are encrypted at rest and not re-materialised there)
      (await this.providerAccess.patientAddress().findMany({ where: { sub, deletedAt: null } })).map((a) => ({ id: a.id, label: a.label, governorate: a.governorate, district: a.district, confirmed: !!a.confirmedAt, doorstepLines: 'encrypted: available in-app' })));
    this.patients.registerAnonymizer('addresses', async (sub) => {
      const wiped = encryptField('{}');
      await this.providerAccess.patientAddress().updateMany({ where: { sub }, data: { addressEnc: wiped, deletedAt: new Date(), label: 'deleted' } });
      await this.providerAccess.bookingVisitAddress().updateMany({ where: { sub }, data: { addressEnc: null, maskedAt: new Date() } });
    });
    if (cfg().jobsEnabled && addressMaskSweepEnabled()) {
      this.timer = setInterval(() => void this.maskExpired().catch((e) => this.log.warn(`address mask sweep failed: ${e.message}`)), 15 * 60_000);
      this.timer.unref();
    }
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  // ───────────── address book ─────────────

  private lines(a: PatientAddress): AddressLines { return JSON.parse(decryptField(a.addressEnc)) as AddressLines; }

  present(a: PatientAddress) {
    const l = this.lines(a);
    return {
      id: a.id, label: a.label, governorate: a.governorate, district: a.district,
      street: l.street ?? null, building: l.building ?? null, floor: l.floor ?? null, flat: l.flat ?? null, landmark: l.landmark ?? null,
      lat: l.lat ?? null, lng: l.lng ?? null, hasPin: l.lat !== undefined && l.lng !== undefined, pinSource: l.pinSource ?? null,
      confirmed: !!a.confirmedAt, confirmedAt: a.confirmedAt, isDefault: a.isDefault, createdAt: a.createdAt,
      summary: `${a.label} · ${a.district} · ${a.governorate}`, // masked summary (no doorstep lines): safe for lists shown to others
    };
  }

  async list(sub: string) {
    const rows = await this.providerAccess.patientAddress().findMany({ where: { sub, deletedAt: null }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'asc' }] });
    return rows.map((r) => this.present(r));
  }

  private async owned(sub: string, id: string): Promise<PatientAddress> {
    const a = await this.providerAccess.patientAddress().findFirst({ where: { id, sub, deletedAt: null } });
    if (!a) throw notFound('ADDRESS_NOT_FOUND', 'Address not found');
    return a;
  }

  private validate(i: Partial<AddressInput>, partial: boolean) {
    if (!partial || i.district !== undefined) {
      if (!normalizeDistrict(i.district)) throw badRequest('INVALID_DISTRICT', 'district must be a district code from GET /home/districts (e.g. nasr-city), not an address line');
    }
    if (!partial && !i.street?.trim()) throw badRequest('STREET_REQUIRED', 'street is required');
    if ((i.lat === undefined) !== (i.lng === undefined)) throw badRequest('INVALID_PIN', 'lat and lng must be given together');
  }

  async create(u: AuthUser, i: AddressInput) {
    await this.patients.ensureProfile(u);
    this.validate(i, false);
    const count = await this.providerAccess.patientAddress().count({ where: { sub: u.sub, deletedAt: null } });
    if (count >= MAX_ADDRESSES) throw conflict('ADDRESS_LIMIT', `At most ${MAX_ADDRESSES} saved addresses`);
    const district = normalizeDistrict(i.district)!;
    const lines: AddressLines = { street: i.street.trim(), building: i.building?.trim() || undefined, floor: i.floor?.trim() || undefined, flat: i.flat?.trim() || undefined, landmark: i.landmark?.trim() || undefined };
    if (i.lat !== undefined && i.lng !== undefined) { lines.lat = i.lat; lines.lng = i.lng; lines.pinSource = 'USER'; }
    else {
      try { const g = await this.pin(u.sub, { governorate: i.governorate, district, street: i.street }); if (g) { lines.lat = g.lat; lines.lng = g.lng; lines.pinSource = 'GEOCODED'; } } catch { /* maps are best-effort: an address without a pin is valid */ }
    }
    const makeDefault = i.makeDefault || count === 0;
    const row = await runOwnerAccessTx(this.ownerFlow, this.prisma, async (tx) => {
      if (makeDefault) await this.providerAccess.patientAddress(tx).updateMany({ where: { sub: u.sub, isDefault: true }, data: { isDefault: false } });
      return this.providerAccess.patientAddress(tx).create({ data: { id: newId('kx_ad'), sub: u.sub, label: i.label.trim(), governorate: i.governorate.trim(), district, addressEnc: encryptField(JSON.stringify(lines)), isDefault: makeDefault } });
    });
    await this.prisma.auditLog.create({ data: { actor: u.sub, action: 'address.created', resource: 'PatientAddress', resourceId: row.id, metadata: addressForLog(row) } });
    return this.present(row);
  }

  async update(u: AuthUser, id: string, i: Partial<AddressInput>) {
    const a = await this.owned(u.sub, id);
    this.validate(i, true);
    const cur = this.lines(a);
    const next: AddressLines = { ...cur };
    for (const k of ['street', 'building', 'floor', 'flat', 'landmark'] as const) if (i[k] !== undefined) (next as any)[k] = i[k]?.trim() || undefined;
    if (i.lat !== undefined && i.lng !== undefined) { next.lat = i.lat; next.lng = i.lng; next.pinSource = 'USER'; }
    const district = i.district !== undefined ? normalizeDistrict(i.district)! : a.district;
    const moved = district !== a.district || (i.street !== undefined && i.street.trim() !== cur.street);
    const row = await runOwnerAccessTx(this.ownerFlow, this.prisma, async (tx) => {
      if (i.makeDefault) await this.providerAccess.patientAddress(tx).updateMany({ where: { sub: u.sub, isDefault: true }, data: { isDefault: false } });
      return this.providerAccess.patientAddress(tx).update({ where: { id }, data: { ...(i.label !== undefined ? { label: i.label.trim() } : {}), ...(i.governorate !== undefined ? { governorate: i.governorate.trim() } : {}), district, addressEnc: encryptField(JSON.stringify(next)), ...(i.makeDefault ? { isDefault: true } : {}), ...(moved ? { confirmedAt: null, confirmedPhoneLast4: null } : {}) } });
    });
    return this.present(row);
  }

  async remove(sub: string, id: string) {
    const a = await this.owned(sub, id);
    await this.providerAccess.patientAddress().update({ where: { id: a.id }, data: { deletedAt: new Date(), addressEnc: encryptField('{}'), isDefault: false } });
    return { ok: true };
  }

  /** KXMHV01: confirm an address with the OTP-verified phone (the Passport access token's phone_number) before the first home booking. */
  async confirm(u: AuthUser, id: string) {
    const a = await this.owned(u.sub, id);
    const profile = await this.patients.profileBySub(u.sub);
    if (!u.phone) throw conflict('PHONE_NOT_VERIFIED', 'A phone verified with a one-time code is required to confirm an address');
    if (profile?.phone && profile.phone !== u.phone) throw conflict('PHONE_MISMATCH', 'The verified phone does not match your profile phone');
    const row = await this.providerAccess.patientAddress().update({ where: { id: a.id }, data: { confirmedAt: new Date(), confirmedPhoneLast4: u.phone.slice(-4) } });
    await this.prisma.auditLog.create({ data: { actor: u.sub, action: 'address.confirmed', resource: 'PatientAddress', resourceId: row.id, metadata: addressForLog(row) } });
    return this.present(row);
  }

  // ───────────── booking integration (KXMHV03/04) ─────────────

  /** Address picked for a home booking: owner check + the "one confirmed address before the first home booking" rule. */
  async resolveForBooking(sub: string, addressId: string) {
    const a = await this.owned(sub, addressId);
    if (!a.confirmedAt) {
      const anyConfirmed = await this.providerAccess.patientAddress().count({ where: { sub, deletedAt: null, confirmedAt: { not: null } } });
      if (!anyConfirmed) throw conflict('ADDRESS_NOT_CONFIRMED', 'Confirm an address with your verified phone before your first home booking', { addressId: a.id });
    }
    const l = this.lines(a);
    const visit: VisitAddress = { district: a.district, line1: l.street, building: l.building, floor: l.floor, flat: l.flat, landmark: l.landmark, lat: l.lat, lng: l.lng };
    return { row: a, visit };
  }

  /** Raw row for a snapshot (owner only; null if deleted). */
  async rowFor(sub: string, id: string) { return this.providerAccess.patientAddress().findFirst({ where: { id, sub, deletedAt: null } }); }

  /** Freeze the address a booking was made with (copy of the ciphertext). */
  async snapshot(bookingId: string, sub: string, a: PatientAddress) {
    await this.providerAccess.bookingVisitAddress().upsert({ where: { bookingId }, create: { bookingId, sub, governorate: a.governorate, district: a.district, addressEnc: a.addressEnc }, update: {} });
  }

  /** KXMHV10: the snapshot is hidden 24 h after the visit ended. Called when a home booking reaches a terminal state. */
  async scheduleMask(bookingId: string, endedAt = new Date()) {
    await this.providerAccess.bookingVisitAddress().updateMany({ where: { bookingId, maskAfter: null }, data: { maskAfter: new Date(endedAt.getTime() + cfg().addressMaskHours * 3600_000) } });
  }

  async maskExpired(now = new Date()): Promise<number> {
    const r = await this.providerAccess.bookingVisitAddress().updateMany({ where: { maskAfter: { lte: now }, maskedAt: null }, data: { addressEnc: null, maskedAt: now } });
    return r.count;
  }

  /** Booking view: the owner sees the full address until it is masked; after that, district only (also lazily, if the sweep has not run yet). */
  async forBooking(bookingId: string) {
    const v = await this.providerAccess.bookingVisitAddress().findUnique({ where: { bookingId } });
    if (!v) return null;
    const expired = !!v.maskAfter && v.maskAfter <= new Date();
    const masked = !!v.maskedAt || expired || !v.addressEnc;
    if (masked) return { district: v.district, governorate: v.governorate, masked: true, maskedAt: v.maskedAt ?? v.maskAfter ?? null, address: null };
    const l = JSON.parse(decryptField(v.addressEnc!)) as AddressLines;
    return { district: v.district, governorate: v.governorate, masked: false, maskedAt: null, address: { street: l.street, building: l.building ?? null, floor: l.floor ?? null, flat: l.flat ?? null, landmark: l.landmark ?? null } };
  }
}
