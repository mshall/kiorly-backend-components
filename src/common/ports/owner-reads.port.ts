import type { PrismaService } from '../../prisma/prisma.service';
import type { Prisma } from '@kiorly/prisma-client';

/**
 * Read ports for tables another zone owns (boundary rule R2, Docs/SERVICE_SEPARATION_DESIGN.md). Marketplace code that needs a PROVIDER-owned row injects one of these tokens
 * instead of touching the Prisma delegate; the owning zone binds the token (booking module) to a read-only view. When the zones become separate services the binding is swapped for an
 * API client with the same method names. Type-only leaf: no runtime import of the generated client.
 */
export const READ_OPS = ['findMany', 'findFirst', 'findUnique', 'count', 'groupBy', 'aggregate'] as const;
export type ReadOp = (typeof READ_OPS)[number];
type Pk<D> = Pick<D, Extract<ReadOp, keyof D>>;

/** Builds a view that exposes only the read operations of a Prisma delegate (runtime-enforced: writes are not present on the object). */
export function readOnlyView<D extends object, O extends keyof D>(delegate: D, ops: readonly O[]): Pick<D, O> {
  const out: Partial<Record<O, unknown>> = {};
  // Late-bound: the delegate is resolved at call time, so a module graph built over a stub PrismaService (DI specs) still instantiates.
  for (const op of ops) out[op] = (...a: unknown[]) => (delegate[op] as unknown as (...x: unknown[]) => unknown).apply(delegate, a);
  return out as Pick<D, O>;
}

/** BookingIntent rows (booking core, owner PROVIDER): growth, continuity, passport and diagnostics read bookings through this. */
export const BOOKING_INTENT_READS = Symbol('BOOKING_INTENT_READS');
export type BookingIntentReads = Pk<PrismaService['bookingIntent']>;
/** BookingEvent rows (booking core, owner PROVIDER). */
export const BOOKING_EVENT_READS = Symbol('BOOKING_EVENT_READS');
export type BookingEventReads = Pk<PrismaService['bookingEvent']>;
/** Provider directory rows (owner PROVIDER). */
export const PROVIDER_DIRECTORY_READS = Symbol('PROVIDER_DIRECTORY_READS');
export type ProviderDirectoryReads = Pk<PrismaService['provider']>;

// ───────────── batch 2: grouped read views, one token per OWNING zone, keyed by Prisma delegate name ─────────────
/** Tables the PROVIDER zone owns (registry, vertical backends, patient link, partner connections); the booking module binds the token. */
export const PROVIDER_OWNED_DELEGATES = [
  'registryFacility', 'registryPractitioner', 'registryAffiliation', 'registryPrivilege',
  'labBooking', 'labOrder', 'labFacilityRecord', 'imagingBooking', 'imagingFacilityRecord', 'imagingReferral', 'pharmacyOrder',
  'kiorlyPatientLink', 'partnerConnection', 'partnerEnrolment', 'providerApplication', 'widgetRegistration',
  // F-01 / D10 (W260): the partner registry is owned by the PROVIDER (onboarding outcome, credentials used at request time). It stays listed under the MARKETPLACE tokens below for ONE
  // transition release (expand, then contract) so a peer on an older pin keeps answering; nothing in this package reads it through the MARKETPLACE tokens any more.
  'partnerRegistration',
  // D09 wave 6 P2 (W528): the vertical booking table is owned by the PROVIDER (care-hub and growth reads already go through ZoneReads.of('VerticalBooking')). Like partnerRegistration it
  // stays listed under the MARKETPLACE tokens below for ONE transition release (expand, then contract) so a peer on an older pin keeps answering.
  'verticalBooking',
] as const;
/** Tables the MARKETPLACE zone owns (partner registration is listed for the transition only: its owner is the PROVIDER, see above; vertical bookings, vault shares, surgical and travel workspace, slugs, analytics); the growth module binds the token. */
export const MARKETPLACE_OWNED_DELEGATES = [
  'partnerRegistration', 'partnerIntakeNonce', 'verticalBooking', 'sharedRecord', 'recordShareConsent',
  'surgicalActorScope', 'surgicalProcedure', 'surgicalCase', 'surgicalQuotation', 'raDispute', 'travelAgency', 'travelAgencyMember', 'travelAgreement', 'review',
  'growthSlug', 'growthConfigVersion', 'analyticsEvent',
] as const;
export type ReadViews<N extends keyof PrismaService> = { [K in N]: Pk<PrismaService[K]> };
export type ProviderOwnedReads = ReadViews<(typeof PROVIDER_OWNED_DELEGATES)[number]>;
export type MarketplaceOwnedReads = ReadViews<(typeof MARKETPLACE_OWNED_DELEGATES)[number]>;
export const PROVIDER_OWNED_READS = Symbol('PROVIDER_OWNED_READS');
export const MARKETPLACE_OWNED_READS = Symbol('MARKETPLACE_OWNED_READS');

/** One read-only view per delegate name (the same rule as `readOnlyView`, applied to a list). */
export function readViews<N extends keyof PrismaService>(prisma: PrismaService, names: readonly N[]): ReadViews<N> {
  const out: Record<string, unknown> = {};
  for (const n of names) out[n as string] = readOnlyView(prisma[n] as object, READ_OPS as unknown as readonly never[]);
  return out as ReadViews<N>;
}

// ───────────── batch 2: transaction-aware write ports for the booking core's rows ─────────────
/** The Prisma transaction client of the caller, or the root client when omitted. */
export type OwnerTx = Prisma.TransactionClient | undefined;
/** The growth attribution and loyalty code stamps and counts BookingIntent rows inside its own transaction through this port (the booking core executes the statement). */
export interface BookingIntentTxPort {
  count(tx: OwnerTx, args: Prisma.BookingIntentCountArgs): Promise<number>;
  updateMany(tx: OwnerTx, args: Prisma.BookingIntentUpdateManyArgs): Promise<{ count: number }>;
}
export const BOOKING_INTENT_TX = Symbol('BOOKING_INTENT_TX');
/** Passport launch controls clear the provider slot index through this port. */
export interface ProviderIndexWritePort { updateMany(args: Prisma.ProviderUpdateManyArgs): Promise<{ count: number }> }
export const PROVIDER_INDEX_WRITES = Symbol('PROVIDER_INDEX_WRITES');

// ───────────── batch 3: typed access (reads, writes, caller transaction) to another zone's table, with the allowed operations spelled out per table ─────────────
/** What each foreign table may be asked to do. Anything not listed is not reachable through the port (runtime-enforced). */
export const PROVIDER_OWNED_ACCESS_OPS = {
  labFacilityRecord: ['findMany', 'upsert'],
  labOrder: ['findFirst', 'findMany', 'findUnique', 'create', 'update'],
  widgetRegistration: ['count', 'findMany', 'findUnique', 'update'],
  partnerEnrolment: ['findUnique', 'update'],
  registryFacility: ['findMany', 'findUnique', 'updateMany'],
  registryPractitioner: ['findFirst', 'findMany', 'findUnique', 'findUniqueOrThrow', 'update', 'updateMany'],
  registryAffiliation: ['findFirst', 'findMany', 'findUnique', 'update', 'updateMany'],
  professionalCalendarEntry: ['findMany'],
  patientAddress: ['count', 'create', 'findFirst', 'findMany', 'update', 'updateMany'],
  bookingVisitAddress: ['findUnique', 'updateMany', 'upsert'],
  kiorlyPatientLink: ['create', 'delete', 'deleteMany', 'findMany', 'update', 'updateMany'],
  registryBranch: ['create', 'findFirst', 'findMany', 'findUnique', 'updateMany'],
  masterOrganization: ['create', 'findMany', 'findUnique', 'update'],
  identityRegistration: ['create', 'findMany', 'findUnique', 'update'],
  partnerConnection: ['findFirst'],
  reconciliationRun: ['create', 'findMany', 'findUnique'],
  /** F-01 / D10: partner credentials and webhook secrets. Every operation the registry needs (inbound webhook auth, outbound conn, onboarding go-live, ops console); no delete. */
  partnerRegistration: ['count', 'create', 'findFirst', 'findMany', 'findUnique', 'update', 'upsert'],
} as const;
export const MARKETPLACE_OWNED_ACCESS_OPS = {
  analyticsEvent: ['create'],
  partnerIntakeNonce: ['create', 'deleteMany'],
  verticalBooking: ['findFirst', 'findMany', 'findUnique', 'upsert', 'update', 'updateMany'],
  surgicalCase: ['findMany'],
  sharedRecord: ['findMany', 'findUnique'],
  growthConfigVersion: ['create', 'findFirst'],
  /** TRANSITION ONLY (F-01 / D10): the owner is the PROVIDER (PROVIDER_OWNED_ACCESS_OPS.partnerRegistration). Kept for one release so an older peer pin still resolves; removed in the contract step. */
  partnerRegistration: ['create', 'findFirst', 'findMany', 'findUnique', 'update', 'upsert'],
  recordAccessEvent: ['create'],
  customerSuccessAccount: ['count', 'create', 'findFirst', 'findMany', 'findUnique', 'findUniqueOrThrow', 'updateMany'],
  workflowOpsTask: ['updateMany', 'upsert'],
  growthJobRun: ['create', 'update'],
} as const;
/** A caller's transaction client or the root client: both carry the delegates, either may be passed. */
export type AccessDb<K extends keyof PrismaService> = Pick<PrismaService, K>;
export type TableAccess<K extends keyof PrismaService, O extends readonly string[]> = (db?: AccessDb<K>) => Pick<PrismaService[K], Extract<O[number], keyof PrismaService[K]>>;
export type AccessOf<M extends Record<string, readonly string[]>> = { [K in keyof M & keyof PrismaService]: TableAccess<K, M[K]> };
export type ProviderOwnedAccess = AccessOf<typeof PROVIDER_OWNED_ACCESS_OPS>;
export type MarketplaceOwnedAccess = AccessOf<typeof MARKETPLACE_OWNED_ACCESS_OPS>;
export const PROVIDER_OWNED_ACCESS = Symbol('PROVIDER_OWNED_ACCESS');
export const MARKETPLACE_OWNED_ACCESS = Symbol('MARKETPLACE_OWNED_ACCESS');

/** Builds the accessors: `access.labOrder()` runs on the root client, `access.labOrder(tx)` on the caller's transaction. */
export function buildAccess<M extends Record<string, readonly string[]>>(prisma: PrismaService, ops: M): AccessOf<M> {
  const out: Record<string, unknown> = {};
  for (const [name, list] of Object.entries(ops)) {
    out[name] = (db?: Record<string, object>) => readOnlyView((db ?? (prisma as unknown as Record<string, object>))[name] as object, list as unknown as readonly never[]);
  }
  return out as AccessOf<M>;
}
