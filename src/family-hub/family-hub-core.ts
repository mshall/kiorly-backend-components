/**
 * V7-D (section 06) Family Health Hub: pure authority and aggregation rules. No I/O; the service reads every row afresh on EVERY request,
 * so a revoked, expired or aged-out authority is refused on the next request and never from a cache.
 *
 * Four separate permissions per person: VIEW, BOOK, PAY, RESHARE. Holding one never implies another.
 *  - SELF: everything.
 *  - GUARDIAN (primary, `Dependant.guardianSub`): everything while the guardian is VERIFIED (evidence on the dependant); unverified = VIEW only.
 *  - CO_GUARDIAN (second guardian): only while ACTIVE (accepted) AND verified by Kiorly operations, with the permissions recorded on the row.
 *  - PAYER: PAY only, never clinical data (no appointment titles, documents, reminders, insurance): sees amount and status of what they pay.
 *  - DELEGATE (adult grant, `CareFamilyGrant`): VIEW for the granted categories only; BOOK/PAY/RESHARE only when the owner turned them on.
 *    Never transitive: the owner's dependants are not reachable through a delegation.
 * A dependant reaches the age of majority: every guardian authority ends that day (never silently extended).
 */
export const PERMISSIONS = ['VIEW', 'BOOK', 'PAY', 'RESHARE'] as const;
export type FamilyPermission = (typeof PERMISSIONS)[number];
export const ITEM_KINDS = ['APPOINTMENT', 'DOCUMENT', 'PAYMENT', 'REMINDER', 'INSURANCE_EXPIRY'] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];
export type Relation = 'SELF' | 'GUARDIAN' | 'CO_GUARDIAN' | 'PAYER' | 'DELEGATE';

/** Record categories a delegate may be granted (same names as the continuity timeline). Grants without scopes keep the legacy set. */
export const LEGACY_SCOPES = ['VISITS', 'CARE_PLANS', 'FOLLOW_UPS', 'RECEIPTS'] as const;
export const KIND_CATEGORIES: Record<ItemKind, readonly string[]> = {
  APPOINTMENT: ['VISITS'],
  DOCUMENT: ['RESULTS', 'IMAGING', 'PRESCRIPTIONS'],
  PAYMENT: ['RECEIPTS'],
  REMINDER: ['FOLLOW_UPS'],
  INSURANCE_EXPIRY: ['RECEIPTS'],
};
export const AGE_OF_MAJORITY_YEARS = 18;
export const AUTHORITY_MAX_DAYS = 365;

export interface DependantFact { id: string; guardianSub: string; nameEn: string; nameAr: string | null; dateOfBirth: Date; evidence: string | null; expiresAt: Date | null; deletedAt: Date | null }
export interface GrantFact { id: string; ownerSub: string; memberSub: string; scope: string; scopes: readonly string[]; status: string; expiresAt: Date; revokedAt: Date | null }
export interface AuthorityFact {
  id: string; kind: string; dependantId: string | null; grantId: string | null; ownerSub: string; holderSub: string | null; permissions: readonly string[];
  status: string; verifiedAt: Date | null; expiresAt: Date | null; revokedAt: Date | null; version: number;
}

/** When guardianship ends: the recorded date, else the 18th birthday. */
export const majorityAt = (d: Pick<DependantFact, 'dateOfBirth' | 'expiresAt'>): Date => {
  if (d.expiresAt) return d.expiresAt;
  const x = new Date(d.dateOfBirth.getTime());
  x.setUTCFullYear(x.getUTCFullYear() + AGE_OF_MAJORITY_YEARS);
  return x;
};
export const isMinor = (d: DependantFact, now: Date) => majorityAt(d) > now;

export interface PersonAccess {
  /** Opaque key the client sends back: `self`, `dep:<id>` or `grant:<id>`. Never a sub. */
  key: string;
  relation: Relation;
  ownerSub: string;
  dependantId: string | null;
  grantId: string | null;
  permissions: ReadonlySet<FamilyPermission>;
  /** null = every category. A PAYER only ever gets PAYMENT-kind items regardless. */
  categories: ReadonlySet<string> | null;
  verified: boolean;
  /** Why a permission is missing, for the person's own screen (never reveals who else is in the family). */
  limits: string[];
  expiresAt: string | null;
  authorityIds: string[];
}

const live = (a: { status: string; expiresAt: Date | null; revokedAt: Date | null }, now: Date) => a.status === 'ACTIVE' && !a.revokedAt && (!a.expiresAt || a.expiresAt > now);
const known = (p: readonly string[]): FamilyPermission[] => PERMISSIONS.filter((x) => p.includes(x));
const minDate = (...d: (Date | null)[]) => d.filter((x): x is Date => !!x).sort((a, b) => a.getTime() - b.getTime())[0] ?? null;

export interface AuthorityFacts {
  actorSub: string;
  dependants: readonly DependantFact[];
  grants: readonly GrantFact[];
  authorities: readonly AuthorityFact[];
}

/** Every person the actor may reach right now, with the exact permissions. Hidden people are simply absent. */
export function resolvePeople(f: AuthorityFacts, now: Date): PersonAccess[] {
  const out: PersonAccess[] = [{
    key: 'self', relation: 'SELF', ownerSub: f.actorSub, dependantId: null, grantId: null,
    permissions: new Set(PERMISSIONS), categories: null, verified: true, limits: [], expiresAt: null, authorityIds: [],
  }];

  for (const d of f.dependants) {
    if (d.deletedAt || !isMinor(d, now)) continue;
    const end = majorityAt(d);
    if (d.guardianSub === f.actorSub) {
      const verified = !!d.evidence;
      out.push({
        key: `dep:${d.id}`, relation: 'GUARDIAN', ownerSub: d.guardianSub, dependantId: d.id, grantId: null,
        permissions: new Set(verified ? PERMISSIONS : ['VIEW' as const]), categories: null, verified,
        limits: verified ? [] : ['GUARDIAN_NOT_VERIFIED'], expiresAt: end.toISOString(), authorityIds: [],
      });
      continue;
    }
    const mine = f.authorities.filter((a) => a.dependantId === d.id && a.holderSub === f.actorSub && live(a, now));
    const co = mine.find((a) => a.kind === 'CO_GUARDIAN');
    if (co && co.verifiedAt) {
      out.push({
        key: `dep:${d.id}`, relation: 'CO_GUARDIAN', ownerSub: d.guardianSub, dependantId: d.id, grantId: null,
        permissions: new Set(known(co.permissions)), categories: null, verified: true, limits: [],
        expiresAt: minDate(end, co.expiresAt)?.toISOString() ?? null, authorityIds: [co.id],
      });
      continue;
    }
    const payer = mine.find((a) => a.kind === 'PAYER');
    if (payer) {
      out.push({
        key: `dep:${d.id}`, relation: 'PAYER', ownerSub: d.guardianSub, dependantId: d.id, grantId: null,
        permissions: new Set<FamilyPermission>(['PAY']), categories: new Set(), verified: true, limits: ['NO_CLINICAL_ACCESS'],
        expiresAt: minDate(end, payer.expiresAt)?.toISOString() ?? null, authorityIds: [payer.id],
      });
    }
  }

  // An adult who pays for another adult's care: PAY only, no clinical access, no dependants of the owner.
  for (const a of f.authorities) {
    if (a.kind !== 'PAYER' || a.dependantId || a.holderSub !== f.actorSub || a.ownerSub === f.actorSub || !live(a, now)) continue;
    out.push({
      key: `pay:${a.id}`, relation: 'PAYER', ownerSub: a.ownerSub, dependantId: null, grantId: null,
      permissions: new Set<FamilyPermission>(['PAY']), categories: new Set(), verified: true, limits: ['NO_CLINICAL_ACCESS'],
      expiresAt: a.expiresAt?.toISOString() ?? null, authorityIds: [a.id],
    });
  }

  for (const g of f.grants) {
    if (g.memberSub !== f.actorSub || g.ownerSub === f.actorSub) continue;
    if (g.status !== 'ACTIVE' || g.revokedAt || g.expiresAt <= now) continue;
    const overlay = f.authorities.find((a) => a.kind === 'DELEGATE_OVERLAY' && a.grantId === g.id && live(a, now));
    const perms = new Set<FamilyPermission>(['VIEW']);
    if (overlay) known(overlay.permissions).filter((p) => p !== 'VIEW').forEach((p) => perms.add(p));
    else if (g.scope === 'VIEW_AND_PAY') perms.add('PAY'); // legacy grants: the N04 pay right is kept, nothing else is added
    const named = g.scopes.filter((s) => Object.values(KIND_CATEGORIES).some((c) => c.includes(s)));
    out.push({
      key: `grant:${g.id}`, relation: 'DELEGATE', ownerSub: g.ownerSub, dependantId: null, grantId: g.id,
      permissions: perms, categories: new Set(named.length ? named : LEGACY_SCOPES), verified: true, limits: [],
      expiresAt: g.expiresAt.toISOString(), authorityIds: overlay ? [g.id, overlay.id] : [g.id],
    });
  }
  return out;
}

export type DenyCode = 'PERSON_NOT_AVAILABLE' | 'ACTIVE_SUBJECT_REQUIRED' | 'PERMISSION_NOT_GRANTED' | 'STAMP_STALE';
export interface Decision { allowed: boolean; code: 'OK' | DenyCode; person: PersonAccess | null }

/**
 * One uniform answer for "no such person" and "not yours": a key of a person the actor cannot reach looks exactly like a key that does not exist (T02 zero disclosure).
 * With several people reachable the caller must name one: no silent default to SELF on add, upload, share or pay.
 */
export function authorize(people: readonly PersonAccess[], key: string | null | undefined, permission: FamilyPermission, opts: { stamp?: string | null; requireSubject?: boolean } = {}): Decision {
  if (!key) {
    if (opts.requireSubject && people.length > 1) return { allowed: false, code: 'ACTIVE_SUBJECT_REQUIRED', person: null };
    key = 'self';
  }
  const p = people.find((x) => x.key === key);
  if (!p) return { allowed: false, code: 'PERSON_NOT_AVAILABLE', person: null };
  if (!p.permissions.has(permission)) return { allowed: false, code: 'PERMISSION_NOT_GRANTED', person: p };
  if (opts.stamp && opts.stamp !== stampOf(p)) return { allowed: false, code: 'STAMP_STALE', person: p };
  return { allowed: true, code: 'OK', person: p };
}

/** A short fingerprint of what the actor may do for one person. A queued action carries it; any change (revoke, expiry, narrower permission) makes it stale. */
export function stampOf(p: PersonAccess): string {
  const s = `${p.key}|${p.relation}|${[...p.permissions].sort().join(',')}|${p.categories ? [...p.categories].sort().join(',') : '*'}|${p.verified ? 1 : 0}|${p.authorityIds.join(',')}`;
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}

export interface RawFamilyItem {
  id: string; kind: ItemKind; personKey: string; at: Date; endsAt?: Date | null; status: string; title?: string | null; facilityRef?: string | null;
  amountMinor?: number | null; currency?: string | null;
}
export interface FamilyItem {
  id: string; kind: ItemKind; person: string; at: string; endsAt: string | null; status: string; title: string | null; facilityRef: string | null; amountMinor: number | null; currency: string | null;
}

/** Which item kinds this authority may see. A PAYER sees payments only; a delegate only the categories granted; SELF/guardians all. */
export function canSeeKind(p: PersonAccess, kind: ItemKind): boolean {
  if (p.relation === 'PAYER') return kind === 'PAYMENT' && p.permissions.has('PAY');
  if (!p.permissions.has('VIEW')) return false;
  if (!p.categories) return true;
  return KIND_CATEGORIES[kind].some((c) => p.categories!.has(c));
}

/** A payer sees what they pay for and nothing about the care itself. */
export function redact(p: PersonAccess, i: RawFamilyItem): FamilyItem {
  const payerOnly = p.relation === 'PAYER';
  return {
    id: i.id, kind: i.kind, person: i.personKey, at: i.at.toISOString(), endsAt: i.endsAt?.toISOString() ?? null, status: i.status,
    title: payerOnly ? null : i.title ?? null, facilityRef: payerOnly ? null : i.facilityRef ?? null, amountMinor: i.amountMinor ?? null, currency: i.currency ?? null,
  };
}

export interface Conflict { a: string; b: string; samePerson: boolean; overlapMinutes: number }
/**
 * Schedule conflicts among appointments the actor may see: two appointments that overlap in time. Computed ONLY over visible items, so a hidden person never
 * creates, hides or explains a conflict; the actor sees a clash between people they can reach, and nothing else.
 */
export function findConflicts(items: readonly FamilyItem[]): Conflict[] {
  const ap = items.filter((i) => i.kind === 'APPOINTMENT' && i.endsAt && !['CANCELLED', 'EXPIRED', 'NO_SHOW'].includes(i.status)).sort((x, y) => x.at.localeCompare(y.at));
  const out: Conflict[] = [];
  for (let i = 0; i < ap.length; i++) for (let j = i + 1; j < ap.length; j++) {
    if (ap[j].at >= ap[i].endsAt!) break;
    const ms = Math.min(Date.parse(ap[i].endsAt!), Date.parse(ap[j].endsAt!)) - Date.parse(ap[j].at);
    if (ms > 0) out.push({ a: ap[i].id, b: ap[j].id, samePerson: ap[i].person === ap[j].person, overlapMinutes: Math.round(ms / 60000) });
  }
  return out;
}

export interface Overview {
  people: Array<{ key: string; relation: Relation; permissions: FamilyPermission[]; limits: string[]; verified: boolean; expiresAt: string | null; stamp: string }>;
  items: FamilyItem[];
  conflicts: Conflict[];
  totals: { upcomingAppointments: number; documents: number; paymentsOutstanding: number; reminders: number; insuranceExpiring: number };
}

/** Builds the overview from raw items of EVERY person the actor can reach: anything outside `people` or outside the kinds the authority allows is dropped. */
export function buildOverview(people: readonly PersonAccess[], raw: readonly RawFamilyItem[], opts: { person?: string | null; now: Date; horizonDays?: number }): Overview {
  const scope = opts.person ? people.filter((p) => p.key === opts.person) : people;
  const horizon = opts.now.getTime() + (opts.horizonDays ?? 60) * 86_400_000;
  const items: FamilyItem[] = [];
  for (const r of raw) {
    const p = scope.find((x) => x.key === r.personKey);
    if (!p || !canSeeKind(p, r.kind)) continue;
    if (r.kind === 'APPOINTMENT' && (r.at.getTime() < opts.now.getTime() || r.at.getTime() > horizon)) continue;
    items.push(redact(p, r));
  }
  items.sort((a, b) => a.at.localeCompare(b.at));
  const conflicts = findConflicts(items);
  return {
    people: scope.map((p) => ({ key: p.key, relation: p.relation, permissions: PERMISSIONS.filter((x) => p.permissions.has(x)), limits: p.limits, verified: p.verified, expiresAt: p.expiresAt, stamp: stampOf(p) })),
    items, conflicts,
    totals: {
      upcomingAppointments: items.filter((i) => i.kind === 'APPOINTMENT').length,
      documents: items.filter((i) => i.kind === 'DOCUMENT').length,
      paymentsOutstanding: items.filter((i) => i.kind === 'PAYMENT' && ['HELD', 'CREATED', 'PENDING_PAYMENT'].includes(i.status)).length,
      reminders: items.filter((i) => i.kind === 'REMINDER').length,
      insuranceExpiring: items.filter((i) => i.kind === 'INSURANCE_EXPIRY').length,
    },
  };
}

/** Authority rows a holder may be given. Guardians need Kiorly verification; a payer is PAY only; nothing grants more than the inviter holds. */
export function validateInvite(kind: 'CO_GUARDIAN' | 'PAYER', permissions: readonly string[], days: number): { ok: true; permissions: FamilyPermission[] } | { ok: false; code: 'DAYS_INVALID' | 'PERMISSIONS_INVALID' } {
  if (!Number.isInteger(days) || days < 1 || days > AUTHORITY_MAX_DAYS) return { ok: false, code: 'DAYS_INVALID' };
  const p = known(permissions);
  if (!p.length || p.length !== permissions.length) return { ok: false, code: 'PERMISSIONS_INVALID' }; // unknown or repeated names
  if (kind === 'PAYER' && (p.length !== 1 || p[0] !== 'PAY')) return { ok: false, code: 'PERMISSIONS_INVALID' };
  return { ok: true, permissions: p };
}
export function validateOverlay(permissions: readonly string[]): FamilyPermission[] | null {
  const p = known(permissions);
  return p.length === permissions.length && p.every((x) => x !== 'VIEW') ? p : null;
}
