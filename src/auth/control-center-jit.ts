/**
 * Control Center JIT → governed PAM (founder P0, 13 Dec 2026). Pure helpers, no Nest / Prisma imports (unit tested).
 *
 * Lifecycle:  PENDING_APPROVAL ──approve──▶ APPROVED ──activate──▶ ACTIVE ──(expiresAt)──▶ EXPIRED
 *                   │ reject / cancel            │ cancel / revoke        │ revoke
 *                   ▼                            ▼                        ▼
 *             REJECTED / CANCELLED          CANCELLED / REVOKED        REVOKED
 *
 * Invariants:
 * - `grantedRoles` is empty until ACTIVE: the auth guard merges grantedRoles of any row with revokedAt=null and expiresAt>now, so a request or
 *   an approval can never elevate anyone. Terminal states set revokedAt (REVOKED/REJECTED/CANCELLED) or rely on expiresAt (EXPIRED).
 * - Workforce first: the grantee must be an ACTIVE InternalStaffMember (passportSub = grantee) of the brand that owns the requested roles.
 * - Maker-checker: the approver is neither the requester nor the grantee. Nobody approves or activates their own elevation on someone else's behalf.
 * - JIT never mints platform_owner / super_admin, patient, clinical, or legacy broad roles (JIT_ALLOW_ROLES).
 *   Legacy ops_admin / finance / support / growth_admin are refused at plan time (R-01 × R-09 residual).
 */
import { JIT_ALLOW_ROLES, allowedMarketsForRoles, planJitRoles } from './control-center-p12-core';

export const JIT_STATUSES = ['PENDING_APPROVAL', 'APPROVED', 'ACTIVE', 'EXPIRED', 'REVOKED', 'REJECTED', 'CANCELLED'] as const;
export type JitStatus = (typeof JIT_STATUSES)[number];
export const JIT_OPEN_STATUSES: readonly JitStatus[] = ['PENDING_APPROVAL', 'APPROVED', 'ACTIVE'];

export const JIT_PRODUCTS = ['marketplace', 'business', 'global'] as const;
export type JitProduct = (typeof JIT_PRODUCTS)[number];
export const JIT_VERTICALS = ['clinic', 'nurse', 'pharmacy', 'lab', 'radiology', 'dental', 'homecare', 'surgical'] as const;

export const JIT_TTL_DEFAULT_MIN = 60;
export const JIT_TTL_MIN_MIN = 5;
/** Active elevation is capped at 8 hours (one shift); longer needs a new request. */
export const JIT_TTL_MAX_MIN = 8 * 60;
/** A request must be decided within 24 h; an approval must be activated within 24 h. */
export const JIT_DECISION_WINDOW_MS = 24 * 60 * 60_000;

/**
 * Which product scope may carry which JIT role, and which directory brand must vouch for the grantee.
 * Only product-super seats remain; legacy broad roles were scrubbed from JIT_ALLOW_ROLES (Wave 1 R-01×R-09).
 */
export const JIT_ROLE_POLICY: Record<(typeof JIT_ALLOW_ROLES)[number], { products: readonly JitProduct[]; brand: 'marketplace' | 'kiorly' }> = {
  marketplace_super_admin: { products: ['marketplace'], brand: 'marketplace' },
  business_super_admin: { products: ['business'], brand: 'kiorly' },
};

/** Directory brand that must vouch for a grantee of these (already validated, single-brand) roles. */
export function brandOfJitRoles(roles: readonly string[]): 'marketplace' | 'kiorly' {
  return roles.some((r) => JIT_ROLE_POLICY[r as keyof typeof JIT_ROLE_POLICY]?.brand === 'kiorly') ? 'kiorly' : 'marketplace';
}

/** Supers only a break-glass holder (platform_owner / legacy super_admin) may approve. */
const SUPER_JIT_ROLES = new Set(['marketplace_super_admin', 'business_super_admin']);
const BREAK_GLASS = new Set(['platform_owner', 'super_admin']);

export interface JitScope { product: JitProduct; market: string; vertical: string | null; orgId: string | null }

export interface JitRequestPlan {
  roles: string[];
  brand: 'marketplace' | 'kiorly';
  scope: JitScope;
  ttlMinutes: number;
  reason: string;
  ticketRef: string | null;
}

export type JitPlanError = { code: string; message: string; details?: Record<string, unknown> };

const clampTtl = (v: unknown): number => {
  const n = Number(v ?? JIT_TTL_DEFAULT_MIN);
  if (!Number.isFinite(n)) return JIT_TTL_DEFAULT_MIN;
  return Math.min(JIT_TTL_MAX_MIN, Math.max(JIT_TTL_MIN_MIN, Math.round(n)));
};

/** Validates a JIT request body (roles, scope, reason, ttl, ticket) without touching the database. */
export function planJitRequest(body: Record<string, unknown>, env: NodeJS.ProcessEnv = process.env): { ok: true; plan: JitRequestPlan } | { ok: false; error: JitPlanError } {
  const rolesIn = Array.isArray(body?.roles) ? body.roles.map(String) : [];
  const roles = planJitRoles(rolesIn);
  if ('invalid' in roles) return { ok: false, error: { code: 'ROLE_INVALID', message: 'JIT roles invalid', details: { invalid: roles.invalid, allowed: [...JIT_ALLOW_ROLES] } } };

  const brands = new Set(roles.roles.map((r) => JIT_ROLE_POLICY[r as keyof typeof JIT_ROLE_POLICY].brand));
  if (brands.size !== 1) return { ok: false, error: { code: 'MIXED_ROLES', message: 'A JIT request holds Marketplace roles or Kiorly for Business roles, never both', details: { roles: roles.roles } } };
  const brand = [...brands][0]!;

  const productIn = String((body?.scope as Record<string, unknown> | undefined)?.product ?? body?.product ?? '').trim().toLowerCase();
  const product = (productIn || JIT_ROLE_POLICY[roles.roles[0] as keyof typeof JIT_ROLE_POLICY].products[0]) as JitProduct;
  if (!(JIT_PRODUCTS as readonly string[]).includes(product)) return { ok: false, error: { code: 'SCOPE_INVALID', message: 'scope.product must be marketplace, business or global' } };
  const offProduct = roles.roles.filter((r) => !JIT_ROLE_POLICY[r as keyof typeof JIT_ROLE_POLICY].products.includes(product));
  if (offProduct.length) return { ok: false, error: { code: 'SCOPE_ROLE_MISMATCH', message: 'Role not grantable in this product scope', details: { product, roles: offProduct } } };

  const scopeIn = (body?.scope ?? {}) as Record<string, unknown>;
  const market = String(scopeIn.market ?? body?.market ?? 'EG').trim().toUpperCase() || 'EG';
  const markets = allowedMarketsForRoles(roles.roles, env);
  if (!markets.includes(market)) return { ok: false, error: { code: 'FORBIDDEN_COUNTRY', message: 'Market not allowed for these roles', details: { market, allowed: markets } } };

  const verticalRaw = scopeIn.vertical ?? body?.vertical;
  const vertical = verticalRaw == null || verticalRaw === '' ? null : String(verticalRaw).trim().toLowerCase();
  if (vertical && !(JIT_VERTICALS as readonly string[]).includes(vertical)) return { ok: false, error: { code: 'SCOPE_INVALID', message: 'Unknown vertical', details: { allowed: [...JIT_VERTICALS] } } };

  const orgRaw = scopeIn.orgId ?? body?.orgId;
  const orgId = orgRaw == null || orgRaw === '' ? null : String(orgRaw).trim();
  if (orgId && !/^[A-Za-z0-9_-]{3,64}$/.test(orgId)) return { ok: false, error: { code: 'SCOPE_INVALID', message: 'orgId must be an opaque id (3-64 of A-Z a-z 0-9 _ -)' } };

  const reason = String(body?.reason ?? '').trim();
  if (reason.length < 10 || reason.length > 300) return { ok: false, error: { code: 'REASON_REQUIRED', message: 'reason of 10 to 300 characters is required' } };

  const ticketRaw = typeof body?.ticketRef === 'string' ? body.ticketRef.trim() : '';
  const ticketRef = ticketRaw || null;
  if (ticketRef && !/^[A-Za-z0-9_-]{3,64}$/.test(ticketRef)) return { ok: false, error: { code: 'TICKET_INVALID', message: 'ticketRef must be a masked reference' } };

  return { ok: true, plan: { roles: roles.roles, brand, scope: { product, market, vertical, orgId }, ttlMinutes: clampTtl(body?.ttlMinutes), reason, ticketRef } };
}

export interface JitRowLike {
  status: string;
  granteeSub: string;
  requestedBy: string | null;
  grantedBy: string;
  requestedRoles: string[];
  grantedRoles: string[];
  expiresAt: Date;
  revokedAt: Date | null;
  scopeProduct?: string | null;
  scopeMarket?: string | null;
  scopeVertical?: string | null;
  scopeOrgId?: string | null;
}

/** Status as of `now`: open rows past their window read as EXPIRED even before the sweeper writes it. */
export function effectiveJitStatus(row: Pick<JitRowLike, 'status' | 'expiresAt' | 'revokedAt'>, now: Date = new Date()): JitStatus {
  const s = (JIT_STATUSES as readonly string[]).includes(row.status) ? (row.status as JitStatus) : 'ACTIVE';
  if (row.revokedAt && s !== 'REJECTED' && s !== 'CANCELLED') return 'REVOKED';
  if ((JIT_OPEN_STATUSES as readonly string[]).includes(s) && row.expiresAt.getTime() <= now.getTime()) return 'EXPIRED';
  return s;
}

/** Who may approve: break-glass for every role; nobody for their own request or their own elevation. */
export function approvalDecision(actor: { sub: string; roles: readonly string[] }, row: Pick<JitRowLike, 'granteeSub' | 'requestedBy' | 'grantedBy' | 'requestedRoles'>):
  { ok: true } | { ok: false; code: string; message: string } {
  const maker = row.requestedBy ?? row.grantedBy;
  if (actor.sub === row.granteeSub) return { ok: false, code: 'SELF_APPROVAL', message: 'You cannot approve your own elevation' };
  if (actor.sub === maker) return { ok: false, code: 'SECOND_PERSON_REQUIRED', message: 'A different person must approve this request' };
  const breakGlass = actor.roles.some((r) => BREAK_GLASS.has(r));
  if (!breakGlass) {
    if (row.requestedRoles.some((r) => SUPER_JIT_ROLES.has(r))) return { ok: false, code: 'FORBIDDEN', message: 'Only a platform owner approves a product-super elevation' };
    return { ok: false, code: 'FORBIDDEN', message: 'Only a platform owner approves JIT elevation' };
  }
  return { ok: true };
}

/** Who may request: never the grantee (SELF_JIT); only break-glass may request elevation for somebody else. */
export function requestDecision(actor: { sub: string; roles: readonly string[] }, granteeSub: string): { ok: true } | { ok: false; code: string; message: string } {
  if (!granteeSub) return { ok: false, code: 'GRANTEE_REQUIRED', message: 'granteeSub is required' };
  if (granteeSub === actor.sub) return { ok: false, code: 'SELF_JIT', message: 'You cannot JIT-elevate yourself' };
  if (actor.roles.some((r) => BREAK_GLASS.has(r))) return { ok: true };
  return { ok: false, code: 'FORBIDDEN', message: 'Only a platform owner requests elevation for somebody else' };
}

/**
 * Admin-principal gate for the per-request JIT lookup: only a token that already holds an internal Control Center role can carry JIT
 * (the grantee is a verified workforce member, whose Passport token carries their directory roles). Patient, clinician and partner tokens
 * never hit the JIT table. Fail closed: a workforce token without an internal role simply gets no JIT.
 */
export function mayCarryJit(tokenRoles: readonly string[], isInternalRole: (role: string) => boolean): boolean {
  return tokenRoles.some((r) => isInternalRole(r));
}

export interface JitRequestContext {
  market?: string | null;
  workspace?: 'global' | 'marketplace' | 'business' | null;
  vertical?: string | null;
  orgId?: string | null;
}

/**
 * Scope filter for one request context (fail closed). A pre-PAM row without scope fields is unscoped.
 * - market: the grant's market must equal the request market (EG when absent).
 * - product: a marketplace/business grant applies only on routes of that workspace (or untagged routes); only a `global` grant reaches
 *   Global-tagged routes.
 * - vertical / org: a grant narrowed to a vertical or an organisation applies only when the caller supplies the same value; without that
 *   context it does not apply at all (it never silently widens to every org).
 */
export function grantAppliesTo(g: Pick<JitRowLike, 'scopeProduct' | 'scopeMarket' | 'scopeVertical' | 'scopeOrgId'>, ctx: JitRequestContext): boolean {
  const market = (ctx.market ?? 'EG').trim().toUpperCase() || 'EG';
  if (g.scopeMarket && g.scopeMarket.toUpperCase() !== market) return false;
  if (g.scopeProduct && g.scopeProduct !== 'global' && ctx.workspace && ctx.workspace !== g.scopeProduct) return false;
  if (g.scopeVertical && (ctx.vertical ?? '').toLowerCase() !== g.scopeVertical) return false;
  if (g.scopeOrgId && (ctx.orgId ?? '') !== g.scopeOrgId) return false;
  return true;
}

/**
 * Tiny per-process TTL cache of the active grants of one sub. Revocation lag across instances is bounded by `ttlMs` (default 15 s, capped
 * at 30 s); the instance that writes a change invalidates its own entry immediately. Never caches longer than the earliest grant expiry.
 */
export class JitGrantCache<T extends { expiresAt: Date }> {
  private readonly entries = new Map<string, { at: number; until: number; rows: T[] }>();
  readonly ttlMs: number;
  constructor(ttlMs: number = Number(process.env.CONTROL_CENTER_JIT_CACHE_MS ?? 15_000), private readonly max = 5_000) {
    this.ttlMs = Number.isFinite(ttlMs) ? Math.min(30_000, Math.max(0, ttlMs)) : 15_000;
  }
  get(sub: string, nowMs = Date.now()): T[] | undefined {
    const e = this.entries.get(sub);
    if (!e) return undefined;
    if (nowMs >= e.until) { this.entries.delete(sub); return undefined; }
    return e.rows.filter((r) => r.expiresAt.getTime() > nowMs);
  }
  set(sub: string, rows: T[], nowMs = Date.now()): void {
    if (this.ttlMs <= 0) return;
    if (this.entries.size >= this.max) this.entries.delete(this.entries.keys().next().value as string);
    const earliest = rows.reduce((m, r) => Math.min(m, r.expiresAt.getTime()), Number.POSITIVE_INFINITY);
    this.entries.set(sub, { at: nowMs, until: Math.min(nowMs + this.ttlMs, earliest), rows });
  }
  invalidate(sub: string): void { this.entries.delete(sub); }
  clear(): void { this.entries.clear(); }
}

export type JitActiveGrant = { id: string; grantedRoles: string[]; expiresAt: Date; scopeProduct: string | null; scopeMarket: string | null; scopeVertical: string | null; scopeOrgId: string | null };

/**
 * Mock notification outbox types (R-09): durable record only — MessagingHub stays mock / no live WhatsApp or email.
 * Registered as RECORD_ONLY_EVENTS so the outbox dispatcher no-ops them.
 */
export const JIT_OUTBOX_EXPIRED = 'ControlCenterJitExpired' as const;
export const JIT_OUTBOX_EXPIRING_SOON = 'ControlCenterJitExpiringSoon' as const;
/** T-15m warning window before ACTIVE grant expiry (stub notify via outbox). */
export const JIT_EXPIRY_WARN_MS = 15 * 60_000;
export type JitNotifyKind = 'EXPIRED' | 'EXPIRING_SOON';

export interface JitNotifyRow {
  id: string;
  granteeSub: string;
  grantedRoles: string[];
  requestedRoles: string[];
  expiresAt: Date;
  scopeProduct?: string | null;
  scopeMarket?: string | null;
}

/** Pure outbox shape for JIT expiry / T-15m warning (refs + roles only; delivery is always mock). */
export function jitNotifyOutboxEvent(row: JitNotifyRow, kind: JitNotifyKind, now: Date = new Date()) {
  const type = kind === 'EXPIRED' ? JIT_OUTBOX_EXPIRED : JIT_OUTBOX_EXPIRING_SOON;
  const roles = (row.grantedRoles.length ? row.grantedRoles : row.requestedRoles).slice();
  return {
    type,
    aggregateType: 'ControlCenterJitGrant' as const,
    aggregateId: row.id,
    target: 'INTERNAL' as const,
    payload: {
      kind,
      grantId: row.id,
      granteeSub: row.granteeSub,
      roles,
      expiresAt: row.expiresAt.toISOString(),
      notifiedAt: now.toISOString(),
      scopeProduct: row.scopeProduct ?? null,
      scopeMarket: row.scopeMarket ?? null,
      delivery: 'mock' as const,
    },
    dedupeKey: `cc:jit:${kind === 'EXPIRED' ? 'expired' : 'expiring'}:${row.id}`.slice(0, 190),
  };
}

/** One cache per process, shared by the auth guard and ControlCenterJitService so a revoke on this instance is seen by the next request. */
export const jitGrantCache = new JitGrantCache<JitActiveGrant>();

/** The only query for grants that are in force: ACTIVE, not revoked, not expired (pending / approved rows carry no grantedRoles anyway). */
export function jitActiveGrantQuery(sub: string, now = new Date()) {
  return {
    where: { granteeSub: sub, status: 'ACTIVE', revokedAt: null, expiresAt: { gt: now } },
    select: { id: true, grantedRoles: true, expiresAt: true, scopeProduct: true, scopeMarket: true, scopeVertical: true, scopeOrgId: true },
    take: 20,
  };
}

/**
 * JIT roles in force for one request. `load` is never called for a token without an internal role (patients, clinicians, partners), so
 * ordinary traffic pays no JIT query. Fails closed: a load error yields no JIT roles and is not cached.
 */
export async function resolveActiveJitRoles(
  sub: string | undefined,
  tokenRoles: readonly string[],
  isInternalRole: (role: string) => boolean,
  load: (sub: string) => Promise<JitActiveGrant[]>,
  ctx: JitRequestContext = {},
  cache: JitGrantCache<JitActiveGrant> = jitGrantCache,
): Promise<string[]> {
  if (!sub || !mayCarryJit(tokenRoles, isInternalRole)) return [];
  let rows = cache.get(sub);
  if (!rows) {
    try {
      rows = await load(sub);
    } catch {
      return [];
    }
    cache.set(sub, rows);
  }
  return [...new Set(rows.filter((g) => grantAppliesTo(g, ctx)).flatMap((g) => g.grantedRoles))];
}
