/**
 * R11-21 Unified Business Calendar — orchestration read model.
 *
 * Live aggregation over existing systems of record. No second calendar table.
 * Unavailable sources surface UNAVAILABLE (never empty-as-zero success).
 * Flag OFF by default: CONTROL_CENTER_BUSINESS_CALENDAR_ENABLED.
 *
 * Pure helpers (no Nest, no Prisma) so unit tests stay fixture-only.
 */
import type { AuthRoleAssignment, AuthUser } from '../common/auth';
import {
  SCOPE_ANY,
  buildScopeTuples,
  narrowScopeTuples,
  scopeDimensionUnion,
  type ScopeTuple,
} from '../common/assignment-scoped-query';
import { allowedMarketsForRoles, deploymentSupportedMarkets } from './control-center-p12';

export const BUSINESS_CALENDAR_ENABLE_ENV = 'CONTROL_CENTER_BUSINESS_CALENDAR_ENABLED';

export const CALENDAR_VIEWS = ['day', 'week', 'month', 'agenda'] as const;
export type CalendarView = (typeof CALENDAR_VIEWS)[number];

export const CALENDAR_PRODUCTS = ['marketplace', 'business', 'global'] as const;
export type CalendarProduct = (typeof CALENDAR_PRODUCTS)[number];

export const CALENDAR_PRIORITIES = ['LOW', 'NORMAL', 'HIGH', 'URGENT', 'P1', 'P2', 'P3', 'P4'] as const;

/** Bounded query window — never an unbounded scan. */
export const CALENDAR_MAX_WINDOW_MS = 62 * 24 * 60 * 60_000;
export const CALENDAR_DEFAULT_TZ = 'Africa/Cairo';
export const CALENDAR_SOURCE_TAKE = 400;

export const CALENDAR_READ_ROLES = [
  'platform_owner',
  'super_admin',
  'marketplace_super_admin',
  'business_super_admin',
  'ops_admin',
  'finance',
  'support',
  'growth_admin',
  'marketing',
  'sales',
  'legal',
  'hr',
  'kiorly_admin',
  'kiorly_ops',
  'kiorly_marketing',
  'kiorly_sales',
  'kiorly_finance',
  'kiorly_legal',
  'kiorly_hr',
  'kiorly_support',
  'pricing_publisher',
  'identity_provider_steward',
  'identity_org_steward',
  'identity_workforce_steward',
] as const;

export type CalendarSourceId =
  | 'sales_demos'
  | 'provider_follow_ups'
  | 'onboarding_tasks'
  | 'migration_milestones'
  | 'trial_expiration'
  | 'subscription_renewal'
  | 'contract_expiration'
  | 'package_price_discount_windows'
  | 'cms_publication'
  | 'credential_expiry'
  | 'support_sla'
  | 'scheduled_reports'
  | 'access_reviews'
  | 'privileged_assignment_expiration';

export type CalendarSourceStatus = 'OK' | 'UNAVAILABLE' | 'DISABLED';

export type CalendarSourceReport = {
  id: CalendarSourceId;
  status: CalendarSourceStatus;
  reasonCode: string | null;
  limitation: string;
  /** Null when the source is not OK — never coerce UNAVAILABLE to 0. */
  eventCount: number | null;
};

export type CalendarEvent = {
  id: string;
  source: CalendarSourceId;
  kind: string;
  title: string;
  startsAt: string;
  endsAt: string | null;
  product: CalendarProduct;
  market: string | null;
  ownerSub: string | null;
  status: string | null;
  priority: string | null;
  authority: 'AUTHORITATIVE' | 'CS_RECORDED' | 'DERIVED';
  href: string;
  action: 'open';
};

export type CalendarQuery = {
  view: CalendarView;
  timezone: string;
  anchor: string;
  from: Date;
  to: Date;
  product?: CalendarProduct;
  market?: string;
  owner?: string;
  status?: string;
  priority?: string;
};

export type CalendarScope = {
  markets: string[];
  products: CalendarProduct[];
  tuples: ScopeTuple[];
  source: 'assignments' | 'legacy-roles';
};

type PrincipalObject = { roles: readonly string[]; assignments?: readonly AuthRoleAssignment[] | null };
type Principal = readonly string[] | PrincipalObject | Pick<AuthUser, 'roles' | 'assignments'>;

function isPrincipalObject(principal: Principal): principal is PrincipalObject {
  return typeof principal === 'object' && principal !== null && !Array.isArray(principal) && 'roles' in principal;
}

function rolesOf(principal: Principal): readonly string[] {
  return isPrincipalObject(principal) ? principal.roles : principal;
}

function assignmentsOf(principal: Principal): readonly AuthRoleAssignment[] {
  if (!isPrincipalObject(principal)) return [];
  return principal.assignments?.length ? principal.assignments : [];
}

export function businessCalendarEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[BUSINESS_CALENDAR_ENABLE_ENV] ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'on';
}

export function businessCalendarDenial(
  env: NodeJS.ProcessEnv = process.env,
): { code: 'FEATURE_DISABLED'; key: string; scope: 'env'; message: string } | null {
  if (businessCalendarEnabled(env)) return null;
  return {
    code: 'FEATURE_DISABLED',
    key: BUSINESS_CALENDAR_ENABLE_ENV,
    scope: 'env',
    message: `Unified Business Calendar is off (set ${BUSINESS_CALENDAR_ENABLE_ENV}=true to enable)`,
  };
}

export function unavailableSource(
  id: CalendarSourceId,
  reasonCode: string,
  limitation: string,
  status: CalendarSourceStatus = 'UNAVAILABLE',
): CalendarSourceReport {
  return { id, status, reasonCode, limitation, eventCount: null };
}

export function okSource(id: CalendarSourceId, eventCount: number, limitation = ''): CalendarSourceReport {
  return { id, status: 'OK', reasonCode: null, limitation, eventCount };
}

/**
 * Source counts must match the events the caller can see.
 * A successful read that loaded out-of-tuple rows must not leak those rows as a count.
 * UNAVAILABLE and DISABLED stay `eventCount: null`.
 */
export function recountVisibleSources(
  sources: readonly CalendarSourceReport[],
  visible: readonly Pick<CalendarEvent, 'source'>[],
): CalendarSourceReport[] {
  const counts = new Map<CalendarSourceId, number>();
  for (const event of visible) counts.set(event.source, (counts.get(event.source) ?? 0) + 1);
  return sources.map((source) =>
    source.status === 'OK' ? { ...source, eventCount: counts.get(source.id) ?? 0 } : source,
  );
}

export function isIanaTimeZone(tz: string): boolean {
  try {
    Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date());
    return true;
  } catch {
    return false;
  }
}

function zoneParts(date: Date, timeZone: string): {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const bag: Record<string, string> = {};
  for (const p of fmt.formatToParts(date)) {
    if (p.type !== 'literal') bag[p.type] = p.value;
  }
  return {
    year: Number(bag.year),
    month: Number(bag.month),
    day: Number(bag.day),
    hour: Number(bag.hour),
    minute: Number(bag.minute),
    second: Number(bag.second),
  };
}

/** UTC instant for a civil local time in `timeZone` (DST-safe, two-pass). */
export function zonedLocalToUtc(
  parts: { year: number; month: number; day: number; hour?: number; minute?: number; second?: number },
  timeZone: string,
): Date {
  const hour = parts.hour ?? 0;
  const minute = parts.minute ?? 0;
  const second = parts.second ?? 0;
  let guess = Date.UTC(parts.year, parts.month - 1, parts.day, hour, minute, second);
  for (let i = 0; i < 3; i += 1) {
    const got = zoneParts(new Date(guess), timeZone);
    const gotUtc = Date.UTC(got.year, got.month - 1, got.day, got.hour, got.minute, got.second);
    const wantUtc = Date.UTC(parts.year, parts.month - 1, parts.day, hour, minute, second);
    const delta = wantUtc - gotUtc;
    if (delta === 0) break;
    guess += delta;
  }
  return new Date(guess);
}

export function zonedYmd(date: Date, timeZone: string): { year: number; month: number; day: number } {
  const p = zoneParts(date, timeZone);
  return { year: p.year, month: p.month, day: p.day };
}

function addCalendarDays(ymd: { year: number; month: number; day: number }, days: number): {
  year: number;
  month: number;
  day: number;
} {
  const utc = new Date(Date.UTC(ymd.year, ymd.month - 1, ymd.day + days));
  return { year: utc.getUTCFullYear(), month: utc.getUTCMonth() + 1, day: utc.getUTCDate() };
}

function weekdayUtc(ymd: { year: number; month: number; day: number }): number {
  return new Date(Date.UTC(ymd.year, ymd.month - 1, ymd.day)).getUTCDay();
}

/**
 * Timezone window for day / week / month / agenda.
 * Week starts Monday (ISO). Agenda uses the same month window as `month` unless
 * the caller later supplies from/to (still bounded).
 */
export function calendarWindow(opts: {
  view: CalendarView;
  timezone: string;
  anchor: Date;
}): { from: Date; to: Date } {
  const tz = opts.timezone;
  const ymd = zonedYmd(opts.anchor, tz);
  if (opts.view === 'day') {
    const from = zonedLocalToUtc(ymd, tz);
    const next = addCalendarDays(ymd, 1);
    return { from, to: zonedLocalToUtc(next, tz) };
  }
  if (opts.view === 'week') {
    const dow = weekdayUtc(ymd); // 0 Sun .. 6 Sat in civil calendar
    const mondayOffset = dow === 0 ? -6 : 1 - dow;
    const start = addCalendarDays(ymd, mondayOffset);
    const end = addCalendarDays(start, 7);
    return { from: zonedLocalToUtc(start, tz), to: zonedLocalToUtc(end, tz) };
  }
  // month + agenda
  const start = { year: ymd.year, month: ymd.month, day: 1 };
  const endMonth = ymd.month === 12 ? { year: ymd.year + 1, month: 1, day: 1 } : { year: ymd.year, month: ymd.month + 1, day: 1 };
  return { from: zonedLocalToUtc(start, tz), to: zonedLocalToUtc(endMonth, tz) };
}

/**
 * Migration Hub jobs carry a stage and `updatedAt`, not a separate due date.
 * The calendar shows the current stage at that recorded timestamp.
 * A missing market is rejected here: market-less rows skip the country check and would widen a seat.
 */
export function migrationMilestoneEvent(input: {
  jobId: string;
  stage: string;
  updatedAt: string;
  market: string;
  orgRef: string;
  ownerSub: string | null;
}): CalendarEvent | null {
  const jobId = input.jobId.trim();
  const stage = input.stage.trim();
  const market = input.market.trim().toUpperCase();
  const orgRef = input.orgRef.trim();
  const at = new Date(input.updatedAt);
  if (!jobId || !stage || !orgRef || !/^[A-Z]{2}$/.test(market) || Number.isNaN(at.getTime())) return null;
  const blocked = stage === 'FAILED' || stage === 'PAUSED' || stage === 'EXCEPTION_RESOLUTION';
  return {
    id: `migration:${jobId}`,
    source: 'migration_milestones',
    kind: 'MIGRATION_STAGE',
    title: stage,
    startsAt: at.toISOString(),
    endsAt: null,
    product: 'business',
    market,
    ownerSub: input.ownerSub,
    status: stage,
    priority: blocked ? 'HIGH' : 'NORMAL',
    authority: 'AUTHORITATIVE',
    href: `/control-center/providers/${encodeURIComponent(orgRef)}`,
    action: 'open',
  };
}

export function eventInWindow(startsAt: Date, from: Date, to: Date): boolean {
  const t = startsAt.getTime();
  return t >= from.getTime() && t < to.getTime();
}

function roleCanRead(role: string): boolean {
  return (CALENDAR_READ_ROLES as readonly string[]).includes(role);
}

/**
 * Nest-free mirror of internal-roles productScope for calendar read roles.
 * This file must not import auth internals or auth-public (session façade loads Nest).
 */
const CALENDAR_ROLE_PRODUCT: Record<(typeof CALENDAR_READ_ROLES)[number], CalendarProduct> = {
  platform_owner: 'global',
  super_admin: 'global',
  marketplace_super_admin: 'marketplace',
  business_super_admin: 'business',
  ops_admin: 'marketplace',
  finance: 'global',
  support: 'marketplace',
  growth_admin: 'marketplace',
  marketing: 'marketplace',
  sales: 'marketplace',
  legal: 'global',
  hr: 'global',
  kiorly_admin: 'business',
  kiorly_ops: 'business',
  kiorly_marketing: 'business',
  kiorly_sales: 'business',
  kiorly_finance: 'business',
  kiorly_legal: 'business',
  kiorly_hr: 'business',
  kiorly_support: 'business',
  pricing_publisher: 'business',
  identity_provider_steward: 'global',
  identity_org_steward: 'global',
  identity_workforce_steward: 'global',
};

/** Mirrors CONTROL_CENTER_LEGACY_BROAD_WORKSPACE: unset stays enabled. */
const LEGACY_BROAD_CALENDAR_ROLES = ['ops_admin', 'finance', 'support', 'growth_admin'] as const;

function legacyBroadCalendarEnabled(env: NodeJS.ProcessEnv): boolean {
  const v = (env.CONTROL_CENTER_LEGACY_BROAD_WORKSPACE ?? 'true').trim().toLowerCase();
  return !(v === 'false' || v === '0' || v === 'off' || v === 'no');
}

/**
 * Products one role may read. A Marketplace or Business seat never receives `global`.
 * Legacy broad department roles span every workspace only while
 * CONTROL_CENTER_LEGACY_BROAD_WORKSPACE stays enabled.
 */
export function productsForRole(role: string, env: NodeJS.ProcessEnv = process.env): CalendarProduct[] {
  if (!roleCanRead(role)) return [];
  if (role === 'platform_owner' || role === 'super_admin') return [...CALENDAR_PRODUCTS];
  if ((LEGACY_BROAD_CALENDAR_ROLES as readonly string[]).includes(role) && legacyBroadCalendarEnabled(env)) {
    return [...CALENDAR_PRODUCTS];
  }
  const scope = CALENDAR_ROLE_PRODUCT[role as (typeof CALENDAR_READ_ROLES)[number]];
  if (scope === 'global' || scope === 'marketplace' || scope === 'business') return [scope];
  return [];
}

function productsForAssignment(a: AuthRoleAssignment, env: NodeJS.ProcessEnv): CalendarProduct[] {
  const allowed = productsForRole(a.role, env);
  if (!allowed.length) return [];
  const seat = String(a.productScope ?? '').trim().toLowerCase();
  if (!seat || seat === SCOPE_ANY) return allowed;
  if (seat === 'global' || seat === 'marketplace' || seat === 'business') {
    return allowed.includes(seat) ? [seat] : [];
  }
  return [];
}

function marketsForAssignment(a: AuthRoleAssignment, deployment: readonly string[]): string[] {
  const list = (a.countries ?? []).map((c) => String(c).trim().toUpperCase()).filter(Boolean);
  if (!list.length) return [];
  if (list.includes(SCOPE_ANY)) return [...deployment];
  return list.filter((c) => deployment.includes(c));
}

/** Assignment-preserving calendar scope. Omitted filters never broaden past the seat. */
export function calendarScopeFor(
  principal: Principal,
  opts: { env?: NodeJS.ProcessEnv; now?: Date } = {},
): CalendarScope {
  const roles = rolesOf(principal);
  const assignments = assignmentsOf(principal);
  const deployment = deploymentSupportedMarkets(opts.env);

  if (assignments.length) {
    const tuples = buildScopeTuples(assignments, {
      heldRoles: roles,
      products: (a) => productsForAssignment(a, opts.env ?? process.env),
      countries: (a) => marketsForAssignment(a, deployment),
    }).filter((t) => (t.product?.length ?? 0) > 0 && (t.country?.length ?? 0) > 0);
    if (!tuples.length) return { markets: [], products: [], tuples: [], source: 'assignments' };
    const products = (scopeDimensionUnion(tuples, 'product') ?? []).filter((p): p is CalendarProduct =>
      (CALENDAR_PRODUCTS as readonly string[]).includes(p),
    );
    return {
      source: 'assignments',
      markets: scopeDimensionUnion(tuples, 'country') ?? [],
      products,
      tuples,
    };
  }

  const tuples: ScopeTuple[] = [];
  const products = new Set<CalendarProduct>();
  for (const role of new Set(roles)) {
    if (!roleCanRead(role)) continue;
    const markets = allowedMarketsForRoles([role], opts.env);
    if (!markets.length) continue;
    const seatProducts = productsForRole(role, opts.env ?? process.env);
    if (!seatProducts.length) continue;
    for (const p of seatProducts) products.add(p);
    tuples.push({
      role,
      product: seatProducts,
      country: markets,
      organization: null,
      tenant: null,
      resourceType: null,
      source: 'legacy-role',
    });
  }
  if (!tuples.length) return { markets: [], products: [], tuples: [], source: 'legacy-roles' };
  return {
    source: 'legacy-roles',
    markets: scopeDimensionUnion(tuples, 'country') ?? [],
    products: [...products],
    tuples,
  };
}

export type FilterParseError = { code: string; message: string };

export function parseCalendarQuery(
  raw: Record<string, unknown>,
  now = new Date(),
): { ok: true; query: Omit<CalendarQuery, 'from' | 'to'> & { from?: Date; to?: Date } } | { ok: false; error: FilterParseError } {
  const viewRaw = raw.view == null || String(raw.view).trim() === '' ? 'week' : String(raw.view).trim().toLowerCase();
  if (!(CALENDAR_VIEWS as readonly string[]).includes(viewRaw)) {
    return { ok: false, error: { code: 'INVALID_VIEW', message: 'view must be day, week, month, or agenda' } };
  }
  const tzRaw = raw.timezone == null || String(raw.timezone).trim() === '' ? CALENDAR_DEFAULT_TZ : String(raw.timezone).trim();
  if (!isIanaTimeZone(tzRaw)) {
    return { ok: false, error: { code: 'INVALID_TIMEZONE', message: 'timezone must be a valid IANA zone' } };
  }
  const dateRaw = raw.date == null || String(raw.date).trim() === '' ? null : String(raw.date).trim();
  let anchor = now;
  if (dateRaw) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateRaw)) {
      return { ok: false, error: { code: 'INVALID_DATE', message: 'date must be YYYY-MM-DD' } };
    }
    const [y, m, d] = dateRaw.split('-').map(Number);
    anchor = zonedLocalToUtc({ year: y!, month: m!, day: d!, hour: 12 }, tzRaw);
  }

  let product: CalendarProduct | undefined;
  if (raw.product != null && String(raw.product).trim() !== '') {
    const p = String(raw.product).trim().toLowerCase();
    if (!(CALENDAR_PRODUCTS as readonly string[]).includes(p)) {
      return { ok: false, error: { code: 'INVALID_PRODUCT', message: 'product must be marketplace, business, or global' } };
    }
    product = p as CalendarProduct;
  }

  let market: string | undefined;
  if (raw.market != null && String(raw.market).trim() !== '') {
    const mkt = String(raw.market).trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(mkt)) {
      return { ok: false, error: { code: 'INVALID_MARKET', message: 'market must be an ISO country code' } };
    }
    market = mkt;
  }

  const owner = raw.owner == null || String(raw.owner).trim() === '' ? undefined : String(raw.owner).trim();
  if (owner && owner.length > 128) {
    return { ok: false, error: { code: 'INVALID_OWNER', message: 'owner is too long' } };
  }
  const status = raw.status == null || String(raw.status).trim() === '' ? undefined : String(raw.status).trim().toUpperCase();
  if (status && status.length > 40) {
    return { ok: false, error: { code: 'INVALID_STATUS', message: 'status is too long' } };
  }
  let priority: string | undefined;
  if (raw.priority != null && String(raw.priority).trim() !== '') {
    priority = String(raw.priority).trim().toUpperCase();
    if (!(CALENDAR_PRIORITIES as readonly string[]).includes(priority)) {
      return { ok: false, error: { code: 'INVALID_PRIORITY', message: 'priority is not a known calendar priority' } };
    }
  }

  return {
    ok: true,
    query: {
      view: viewRaw as CalendarView,
      timezone: tzRaw,
      anchor: dateRaw ?? zonedYmd(now, tzRaw).year + '-' + String(zonedYmd(now, tzRaw).month).padStart(2, '0') + '-' + String(zonedYmd(now, tzRaw).day).padStart(2, '0'),
      product,
      market,
      owner,
      status,
      priority,
    },
  };
}

/**
 * Resolve markets/products after parse. Invalid or out-of-seat filters never expand access.
 * Omitted market/product stay inside the seat allow-list.
 */
export function resolveCalendarFilters(opts: {
  principal: Principal;
  requestedMarket?: string;
  requestedProduct?: CalendarProduct;
  env?: NodeJS.ProcessEnv;
}):
  | { ok: true; markets: string[]; products: CalendarProduct[]; tuples: ScopeTuple[] }
  | { ok: false; code: string; message: string } {
  const scope = calendarScopeFor(opts.principal, { env: opts.env });
  if (!scope.tuples.length || !scope.markets.length) {
    return { ok: false, code: 'FORBIDDEN_SCOPE', message: 'no calendar assignment covers a market' };
  }

  let tuples = scope.tuples;
  if (opts.requestedMarket) {
    if (!scope.markets.includes(opts.requestedMarket)) {
      return { ok: false, code: 'FORBIDDEN_SCOPE', message: `market ${opts.requestedMarket} is outside calendar assignment scope` };
    }
    tuples = narrowScopeTuples(tuples, 'country', opts.requestedMarket);
  }
  if (opts.requestedProduct) {
    if (!scope.products.includes(opts.requestedProduct)) {
      return { ok: false, code: 'FORBIDDEN_SCOPE', message: `product ${opts.requestedProduct} is outside calendar assignment scope` };
    }
    tuples = narrowScopeTuples(tuples, 'product', opts.requestedProduct);
  }
  const markets = scopeDimensionUnion(tuples, 'country') ?? [];
  const products = (scopeDimensionUnion(tuples, 'product') ?? []).filter((p): p is CalendarProduct =>
    (CALENDAR_PRODUCTS as readonly string[]).includes(p),
  );
  if (!markets.length || !products.length) {
    return { ok: false, code: 'FORBIDDEN_SCOPE', message: 'requested filters match no calendar assignment' };
  }
  return { ok: true, markets, products, tuples };
}

/**
 * A row is visible only when ONE assignment tuple covers its product and market.
 * Union-of-markets × union-of-products would Cartesian-expand (Business×SA from a Marketplace×SA seat).
 * Market-less rows still require a product match on that same tuple.
 */
export function eventCoveredByTuples(
  event: Pick<CalendarEvent, 'market' | 'product'>,
  tuples: readonly ScopeTuple[],
): boolean {
  return tuples.some((t) => {
    const products = t.product;
    if (products && products.length && !products.includes(event.product)) return false;
    if (event.market) {
      const countries = t.country;
      if (!countries || !countries.length || !countries.includes(event.market)) return false;
    }
    return true;
  });
}

export function eventVisible(
  event: Pick<CalendarEvent, 'market' | 'product' | 'ownerSub' | 'status' | 'priority'>,
  filters: {
    tuples: readonly ScopeTuple[];
    owner?: string;
    status?: string;
    priority?: string;
  },
): boolean {
  if (!eventCoveredByTuples(event, filters.tuples)) return false;
  if (filters.owner && event.ownerSub !== filters.owner) return false;
  if (filters.status && String(event.status ?? '').toUpperCase() !== filters.status) return false;
  if (filters.priority && String(event.priority ?? '').toUpperCase() !== filters.priority) return false;
  return true;
}

export const CALENDAR_SOURCE_CATALOGUE: ReadonlyArray<{
  id: CalendarSourceId;
  href: string;
  descriptionEn: string;
  descriptionAr: string;
}> = [
  { id: 'sales_demos', href: '/control-center/provider-acquisition', descriptionEn: 'Scheduled sales demos', descriptionAr: 'عروض المبيعات المجدولة' },
  { id: 'provider_follow_ups', href: '/control-center/provider-acquisition', descriptionEn: 'Provider follow-up dates', descriptionAr: 'مواعيد متابعة مقدّمي الخدمة' },
  { id: 'onboarding_tasks', href: '/control-center/customer-success', descriptionEn: 'Onboarding tasks and provider-ops SLA', descriptionAr: 'مهام التهيئة واتفاقية مستوى خدمة عمليات المقدّم' },
  { id: 'migration_milestones', href: '/control-center/providers', descriptionEn: 'Migration Hub milestones', descriptionAr: 'معالم مركز الترحيل' },
  { id: 'trial_expiration', href: '/control-center/renewals', descriptionEn: 'Trial expiration', descriptionAr: 'انتهاء التجربة' },
  { id: 'subscription_renewal', href: '/control-center/renewals', descriptionEn: 'Subscription renewal', descriptionAr: 'تجديد الاشتراك' },
  { id: 'contract_expiration', href: '/revenue-assurance', descriptionEn: 'Contract expiration', descriptionAr: 'انتهاء العقد' },
  { id: 'package_price_discount_windows', href: '/control-center/commercial-management', descriptionEn: 'Package, price, and discount windows', descriptionAr: 'نوافذ الباقات والأسعار والخصومات' },
  { id: 'cms_publication', href: '/control-center/content', descriptionEn: 'CMS publication schedules', descriptionAr: 'جداول نشر المحتوى' },
  { id: 'credential_expiry', href: '/identity-governance', descriptionEn: 'Credential expiry', descriptionAr: 'انتهاء صلاحية الاعتماد' },
  { id: 'support_sla', href: '/control-center/support', descriptionEn: 'Support SLA due times', descriptionAr: 'مواعيد اتفاقية مستوى خدمة الدعم' },
  { id: 'scheduled_reports', href: '/control-center/reporting', descriptionEn: 'Scheduled reports', descriptionAr: 'التقارير المجدولة' },
  { id: 'access_reviews', href: '/access-review', descriptionEn: 'Access review due dates', descriptionAr: 'مواعيد مراجعة الوصول' },
  { id: 'privileged_assignment_expiration', href: '/control-center/jit', descriptionEn: 'Privileged assignment expiration', descriptionAr: 'انتهاء التعيين المميّز' },
];
