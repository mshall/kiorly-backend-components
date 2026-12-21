/**
 * Help Center authorization (Workstream F). Pure functions, no Nest, no Prisma.
 *
 * Visibility is derived from the caller's EFFECTIVE authorization, never from a role name written on an article:
 *   - each effective seat (structured assignment, active, inside its window) is evaluated as ONE atomic tuple (product x country x vertical), exactly like
 *     the rest of the Control Center (`evaluateAssignmentAccess`): several seats never combine into a Cartesian product;
 *   - a custom role resolves to its ACTIVE base role and can only NARROW it (its permission list may name capability keys; it never widens);
 *   - an unknown role, a suspended, revoked, expired or not-yet-effective seat holds nothing.
 * The same predicate guards the listing, search, direct article URL, media, export and feedback, so no path can show more than another.
 */
import { evaluateAssignmentAccess, internalRole, isAssignmentEffective, type RoleAssignment } from '../auth/auth-public';
import { CAPABILITY_BY_KEY } from './help-capabilities';

export interface CustomRoleDef { key: string; baseRole: string; permissions: readonly string[]; status: string }

/** What an article asks of a reader. `capabilities` is any-of; products/verticals/markets are any-of within one seat. */
export interface ArticleRequires { capabilities: readonly string[]; products?: readonly string[]; verticals?: readonly string[]; markets?: readonly string[] }
export interface ArticleAccessMeta { articleId: string; workspace: 'global' | 'marketplace' | 'business' | 'any'; requires: ArticleRequires }

export interface EffectiveSeat {
  assignment: RoleAssignment;
  /** The built-in role this seat acts as (the base role for a custom role). */
  role: string;
  /** Capability keys a custom role narrows to (undefined = the whole base role). */
  narrowedTo?: ReadonlySet<string>;
  viaCustomRole?: string;
}

/** The seats that are in force right now. Anything that is not an effective seat of a known role is dropped (fail closed). */
export function effectiveSeats(assignments: readonly RoleAssignment[] | undefined, customRoles: ReadonlyMap<string, CustomRoleDef> = new Map(), now: Date = new Date()): EffectiveSeat[] {
  const out: EffectiveSeat[] = [];
  for (const a of assignments ?? []) {
    if (!a || typeof a.role !== 'string' || !isAssignmentEffective(a, now)) continue;
    if (internalRole(a.role)) { out.push({ assignment: a, role: a.role }); continue; }
    const c = customRoles.get(a.role);
    if (!c || c.status !== 'ACTIVE' || !internalRole(c.baseRole)) continue;
    const named = c.permissions.filter((p) => CAPABILITY_BY_KEY.has(p));
    out.push({ assignment: a, role: c.baseRole, viaCustomRole: c.key, ...(named.length ? { narrowedTo: new Set(named) } : {}) });
  }
  return out;
}

const seatHolds = (s: EffectiveSeat, capKey: string): boolean => {
  const cap = CAPABILITY_BY_KEY.get(capKey);
  if (!cap || !cap.roles.includes(s.role)) return false;
  return !s.narrowedTo || s.narrowedTo.has(capKey);
};

/** Capability keys held by ONE seat. */
export const capabilitiesOfSeat = (s: EffectiveSeat): string[] => [...CAPABILITY_BY_KEY.keys()].filter((k) => seatHolds(s, k));

/** Union over seats: only for explaining ("you hold these capabilities"); a read decision never uses the union (see canReadArticle). */
export function capabilitiesOf(seats: readonly EffectiveSeat[]): string[] {
  return [...new Set(seats.flatMap(capabilitiesOfSeat))].sort();
}

const tupleOk = (s: EffectiveSeat, product: string | undefined, vertical: string | undefined, country: string | undefined, roles: readonly string[]): boolean =>
  evaluateAssignmentAccess([{ ...s.assignment, role: s.role }], {
    rolesAnyOf: roles,
    ...(product ? { product } : {}),
    ...(vertical ? { vertical } : {}),
    ...(country ? { country } : {}),
    enforceVerticalRestriction: false,
  }).allowed;

/** May a caller with these seats read this article? One seat must satisfy every dimension the article names. */
export function canReadArticle(meta: ArticleAccessMeta, seats: readonly EffectiveSeat[]): boolean {
  const need = meta.requires.capabilities;
  if (!need.length) return false; // an article that names no capability is unreadable (fail closed)
  const products: Array<string | undefined> = meta.requires.products?.length ? [...meta.requires.products] : [meta.workspace === 'any' ? undefined : meta.workspace];
  const verticals: Array<string | undefined> = meta.requires.verticals?.length ? [...meta.requires.verticals] : [undefined];
  const markets: Array<string | undefined> = meta.requires.markets?.length ? [...meta.requires.markets] : [undefined];
  for (const s of seats) {
    for (const k of need) {
      if (!seatHolds(s, k)) continue;
      const roles = CAPABILITY_BY_KEY.get(k)!.roles;
      // any-of product / vertical / market, all inside the SAME seat
      const ok = products.some((p) => verticals.some((v) => markets.some((m) => tupleOk(s, p, v, m, roles))));
      if (ok) return true;
    }
  }
  return false;
}

/** Feature availability is a SEPARATE fact from authorization: a person who may read an article about a switched-off feature still sees that it is off. */
export type AvailabilityState = 'available' | 'disabled' | 'partial' | 'planned';
export function availabilityOf(meta: { availability: { status: string; envFlag?: string; note?: string } }, env: NodeJS.ProcessEnv = process.env): { state: AvailabilityState; envFlag?: string } {
  const a = meta.availability;
  if (a.status === 'planned') return { state: 'planned' };
  if (a.status === 'partial') return { state: 'partial', ...(a.envFlag ? { envFlag: a.envFlag } : {}) };
  if (a.status === 'flagged' && a.envFlag) {
    const v = (env[a.envFlag] ?? '').trim().toLowerCase();
    return { state: v === 'true' || v === '1' || v === 'on' ? 'available' : 'disabled', envFlag: a.envFlag };
  }
  return { state: 'available' };
}

/** The "who can see this" label used by governance screens (never the authorization input). */
export const describeRequirement = (r: ArticleRequires): string => `any of [${r.capabilities.join(', ')}]${r.products?.length ? ` in product ${r.products.join('|')}` : ''}${r.verticals?.length ? ` vertical ${r.verticals.join('|')}` : ''}${r.markets?.length ? ` market ${r.markets.join('|')}` : ''}`;
