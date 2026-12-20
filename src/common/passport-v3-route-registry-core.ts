/**
 * PASSPORT V3 section 09 (g4): ONE route registry for iOS Universal Links, Android App Links, internal routes, browser/PWA fallbacks, QR and push. PURE: no Nest, no Prisma.
 *
 * A link, a QR code and a push all carry the same thing: `/l/<opaque intent reference>` (see link-intent-core.ts). The reference holds no health detail and no object id; what it points to is
 * resolved on the server after sign-in and subject checks. Opening a link NEVER executes a payment, a grant or a check-in: entries with `confirm: 'EXPLICIT'` only lead to the screen that asks.
 * The pre-existing public paths of the patient app (doctor, clinic, invite, r, q, appointment, a) stay valid and are part of the same table so the association files are derived from ONE list.
 */
export const INTENT_KINDS = [
  'PHARMACY_RECEIPT', 'LAB_RESULT', 'IMAGING_REPORT', 'CLINIC_APPOINTMENT', 'DENTAL_PLAN', 'NURSING_VISIT',
  'SHARING_CONSENT', 'PAYMENT_CHECKOUT', 'ARRIVAL_CHECKIN', 'PROVIDER_INVITE', 'MARKETPLACE_INVITE',
] as const;
export type IntentKind = (typeof INTENT_KINDS)[number];
export type DelegationNeed = 'PAY' | 'SCHEDULE' | 'CLINICAL';

export interface RouteEntry {
  /** Stable id, never reused (survives tab changes and renames). */
  routeId: string;
  intent: IntentKind;
  /** The product that issues it (the sender; the destination is always the one Kiorly patient app). */
  source: 'PHARMACY' | 'LAB' | 'RADIOLOGY' | 'CLINIC' | 'DENTAL' | 'NURSING' | 'PASSPORT' | 'PAY' | 'MARKETPLACE';
  /** In-app route the server returns AFTER the checks; `{ref}` is the server-side object reference (never in the link). */
  appRoute: string;
  /** Browser / PWA completion for an uninstalled client (secure web sign-in; no health detail before sign-in). */
  webRoute: string;
  /** What the destination screen may do: opening never does it. EXPLICIT = a separate confirmation screen is mandatory. */
  confirm: 'NONE' | 'EXPLICIT';
  /** One-time claim: consumed only by an authenticated, confirmed POST, never by a GET, HEAD, link preview or bot. */
  oneTime: boolean;
  /** Bound to one patient subject at issue time (everything but a generic invitation). */
  subjectBound: boolean;
  /** Which delegated scope a family delegate needs to open it (persona-core `mayAccess` vocabulary). */
  delegation: DelegationNeed;
  /** Default lifetime of the opaque reference. */
  ttlMs: number;
  /** Lowest native build number whose app implements the destination screen; null = no native screen yet (a native client is sent to the secure web route, a browser opens it). */
  nativeBuild: number | null;
  channels: { link: true; qr: boolean; push: boolean };
  /** Neutral notification class (lock screen text never names the vertical or a result). */
  notify: 'UPDATE' | 'ACTION' | 'REMINDER';
  /** pushChannelFor() template family so the existing Android channel mapping applies. Neutral on purpose: the id travels in the push payload, so it never names a vertical. */
  pushTemplate: string;
}

const H = 3_600_000;
export const ROUTE_REGISTRY: readonly RouteEntry[] = [
  { routeId: 'rt.pharmacy.receipt', intent: 'PHARMACY_RECEIPT', source: 'PHARMACY', appRoute: '/invoice/{ref}', webRoute: '/web/invoice', confirm: 'NONE', oneTime: false, subjectBound: true, delegation: 'PAY', ttlMs: 30 * 24 * H, nativeBuild: null, channels: { link: true, qr: true, push: true }, notify: 'UPDATE', pushTemplate: 'RECORD_UPDATE' },
  { routeId: 'rt.lab.result', intent: 'LAB_RESULT', source: 'LAB', appRoute: '/results/{ref}', webRoute: '/web/results', confirm: 'NONE', oneTime: false, subjectBound: true, delegation: 'CLINICAL', ttlMs: 14 * 24 * H, nativeBuild: null, channels: { link: true, qr: false, push: true }, notify: 'UPDATE', pushTemplate: 'RECORD_UPDATE' },
  { routeId: 'rt.imaging.report', intent: 'IMAGING_REPORT', source: 'RADIOLOGY', appRoute: '/reports/{ref}', webRoute: '/web/reports', confirm: 'NONE', oneTime: false, subjectBound: true, delegation: 'CLINICAL', ttlMs: 14 * 24 * H, nativeBuild: null, channels: { link: true, qr: false, push: true }, notify: 'UPDATE', pushTemplate: 'RECORD_UPDATE' },
  { routeId: 'rt.clinic.appointment', intent: 'CLINIC_APPOINTMENT', source: 'CLINIC', appRoute: '/appointment/{ref}', webRoute: '/web/appointment', confirm: 'NONE', oneTime: false, subjectBound: true, delegation: 'SCHEDULE', ttlMs: 30 * 24 * H, nativeBuild: 1, channels: { link: true, qr: true, push: true }, notify: 'REMINDER', pushTemplate: 'BOOKING_UPDATE' },
  { routeId: 'rt.dental.plan', intent: 'DENTAL_PLAN', source: 'DENTAL', appRoute: '/plan/{ref}', webRoute: '/web/plan', confirm: 'NONE', oneTime: false, subjectBound: true, delegation: 'CLINICAL', ttlMs: 14 * 24 * H, nativeBuild: null, channels: { link: true, qr: false, push: true }, notify: 'UPDATE', pushTemplate: 'FOLLOW_UP_UPDATE' },
  { routeId: 'rt.nursing.visit', intent: 'NURSING_VISIT', source: 'NURSING', appRoute: '/visit/{ref}', webRoute: '/web/visit', confirm: 'NONE', oneTime: false, subjectBound: true, delegation: 'SCHEDULE', ttlMs: 7 * 24 * H, nativeBuild: null, channels: { link: true, qr: true, push: true }, notify: 'REMINDER', pushTemplate: 'BOOKING_VISIT' },
  { routeId: 'rt.sharing.consent', intent: 'SHARING_CONSENT', source: 'PASSPORT', appRoute: '/consent/review/{ref}', webRoute: '/web/consent', confirm: 'EXPLICIT', oneTime: false, subjectBound: true, delegation: 'CLINICAL', ttlMs: 7 * 24 * H, nativeBuild: null, channels: { link: true, qr: true, push: true }, notify: 'ACTION', pushTemplate: 'RECORD_REQUEST' },
  { routeId: 'rt.payment.checkout', intent: 'PAYMENT_CHECKOUT', source: 'PAY', appRoute: '/checkout/verify/{ref}', webRoute: '/web/checkout', confirm: 'EXPLICIT', oneTime: false, subjectBound: true, delegation: 'PAY', ttlMs: 24 * H, nativeBuild: null, channels: { link: true, qr: true, push: true }, notify: 'ACTION', pushTemplate: 'BOOKING_PAYMENT' },
  { routeId: 'rt.arrival.checkin', intent: 'ARRIVAL_CHECKIN', source: 'CLINIC', appRoute: '/check-in/{ref}', webRoute: '/web/check-in', confirm: 'EXPLICIT', oneTime: true, subjectBound: true, delegation: 'SCHEDULE', ttlMs: 6 * H, nativeBuild: null, channels: { link: true, qr: true, push: false }, notify: 'ACTION', pushTemplate: 'BOOKING_ARRIVAL' },
  { routeId: 'rt.provider.invite', intent: 'PROVIDER_INVITE', source: 'PASSPORT', appRoute: '/connect/{ref}', webRoute: '/web/connect', confirm: 'EXPLICIT', oneTime: true, subjectBound: false, delegation: 'SCHEDULE', ttlMs: 14 * 24 * H, nativeBuild: null, channels: { link: true, qr: true, push: false }, notify: 'ACTION', pushTemplate: 'RECORD_REQUEST' },
  { routeId: 'rt.marketplace.invite', intent: 'MARKETPLACE_INVITE', source: 'MARKETPLACE', appRoute: '/discover/invite/{ref}', webRoute: '/web/discover', confirm: 'EXPLICIT', oneTime: true, subjectBound: false, delegation: 'SCHEDULE', ttlMs: 14 * 24 * H, nativeBuild: null, channels: { link: true, qr: true, push: false }, notify: 'ACTION', pushTemplate: 'WAITLIST_INVITE' },
];

export const entryFor = (k: IntentKind): RouteEntry => ROUTE_REGISTRY.find((r) => r.intent === k)!;
export const isIntentKind = (v: unknown): v is IntentKind => typeof v === 'string' && (INTENT_KINDS as readonly string[]).includes(v);

/** Path of the one opaque link shape, shared by link, QR and push. */
export const LINK_PATH_PREFIX = '/l/';
export const INTENT_REF_RE = /^li_[A-Za-z0-9_-]{22}$/;
export const linkPathFor = (ref: string): string => `${LINK_PATH_PREFIX}${ref}`;

/** Public paths that existed before V3 (kept verbatim: existing installs and printed QR codes must keep working). */
export const LEGACY_LINK_PATHS = ['/ar/*/doctor/*', '/en/*/doctor/*', '/ar/*/clinic/*', '/en/*/clinic/*', '/ar/*/invite/*', '/en/*/invite/*', '/invite/*', '/r/*', '/q/*', '/appointment/*', '/a/*'] as const;
/** The closed list the association files carry: legacy paths plus the one opaque intent path. Never the whole host. */
/** Paths this group ADDS to the legacy list (served by the existing association controller only while the V3 switch is on). */
export const V3_EXTRA_ASSOCIATION_PATHS: readonly string[] = [`${LINK_PATH_PREFIX}*`];
export const ASSOCIATION_PATHS: readonly string[] = [...LEGACY_LINK_PATHS, ...V3_EXTRA_ASSOCIATION_PATHS];

export function appRouteFor(kind: IntentKind, objectRef: string): string {
  return entryFor(kind).appRoute.replace('{ref}', encodeURIComponent(objectRef));
}

/** Structural audit of the registry (a unit test runs it; the ops route returns it). Returns problems, empty = consistent. */
export function auditRegistry(reg: readonly RouteEntry[] = ROUTE_REGISTRY): string[] {
  const p: string[] = [];
  const ids = new Set<string>(); const kinds = new Set<string>();
  for (const r of reg) {
    if (ids.has(r.routeId)) p.push(`duplicate routeId ${r.routeId}`); ids.add(r.routeId);
    if (kinds.has(r.intent)) p.push(`duplicate intent ${r.intent}`); kinds.add(r.intent);
    if (!r.appRoute.startsWith('/') || r.appRoute.startsWith('//') || /[:?#]|\.\./.test(r.appRoute.replace('{ref}', ''))) p.push(`${r.routeId}: appRoute must be a plain in-app path`);
    if (!r.webRoute.startsWith('/') || r.webRoute.startsWith('//') || /[:?#]/.test(r.webRoute)) p.push(`${r.routeId}: webRoute must be a plain path`);
    if (['PAYMENT_CHECKOUT', 'ARRIVAL_CHECKIN', 'SHARING_CONSENT', 'PROVIDER_INVITE', 'MARKETPLACE_INVITE'].includes(r.intent) && r.confirm !== 'EXPLICIT') p.push(`${r.routeId}: a payment, check-in, grant or invitation needs EXPLICIT confirmation`);
    if (r.oneTime && r.confirm !== 'EXPLICIT') p.push(`${r.routeId}: a one-time claim needs EXPLICIT confirmation`);
    if (r.ttlMs <= 0 || r.ttlMs > 31 * 24 * H) p.push(`${r.routeId}: ttl out of range`);
    if (r.nativeBuild !== null && r.nativeBuild < 1) p.push(`${r.routeId}: nativeBuild`);
  }
  for (const k of INTENT_KINDS) if (!kinds.has(k)) p.push(`missing intent ${k}`);
  if (ASSOCIATION_PATHS.includes('/*')) p.push('association must never cover the whole host');
  return p;
}

// ───────────────────────── association files per flavor ─────────────────────────
export const FLAVORS = ['production', 'pilot', 'test', 'dev'] as const;
export type Flavor = (typeof FLAVORS)[number];
export const FLAVOR_SUFFIX: Record<Flavor, string> = { production: '', pilot: '.pilot', test: '.test', dev: '.dev' };
export const PATIENT_BUNDLE_ID = 'com.kiorly.app';

export interface FlavorAssociationInput { flavor: Flavor; teamId: string | null; fingerprints: string[] }
export interface Association {
  aasa: { applinks: { details: Array<{ appIDs: string[]; components: Array<{ '/': string }> }> } };
  assetlinks: Array<{ relation: string[]; target: { namespace: 'android_app'; package_name: string; sha256_cert_fingerprints: string[] } }>;
  /** True while a Team ID or fingerprint is missing: the files must not be served as real (NEEDS_HUMAN, no signing keys in this programme). */
  placeholder: boolean;
}
const TEAM_RE = /^[A-Z0-9]{10}$/; const FP_RE = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;
export function buildAssociation(i: FlavorAssociationInput): Association {
  const id = `${PATIENT_BUNDLE_ID}${FLAVOR_SUFFIX[i.flavor]}`;
  const teamOk = !!i.teamId && TEAM_RE.test(i.teamId); const fps = i.fingerprints.map((f) => f.toUpperCase()).filter((f) => FP_RE.test(f));
  return {
    aasa: { applinks: { details: [{ appIDs: [`${teamOk ? i.teamId : 'TODO_NEEDS_HUMAN_APPLE_TEAM_ID'}.${id}`], components: ASSOCIATION_PATHS.map((p) => ({ '/': p })) }] } },
    assetlinks: [{ relation: ['delegate_permission/common.handle_all_urls'], target: { namespace: 'android_app', package_name: id, sha256_cert_fingerprints: fps.length ? fps : ['TODO_NEEDS_HUMAN_SHA256_CERT_FINGERPRINT'] } }],
    placeholder: !teamOk || fps.length === 0,
  };
}

/** Verify what a host actually serves (fetched JSON) against the registry for ONE flavor. Each flavor is verified separately: a pass for production proves nothing for test. */
export function verifyServedAssociation(flavor: Flavor, served: { aasa?: unknown; assetlinks?: unknown }): string[] {
  const p: string[] = []; const id = `${PATIENT_BUNDLE_ID}${FLAVOR_SUFFIX[flavor]}`;
  const a = served.aasa as Association['aasa'] | undefined;
  const d = a?.applinks?.details?.find((x) => x.appIDs?.some((s) => s.endsWith(`.${id}`)));
  if (!d) p.push(`aasa: no entry for ${id}`);
  else {
    if (d.appIDs.some((s) => s.startsWith('TODO_'))) p.push('aasa: placeholder Team ID');
    const paths = d.components.map((c) => c['/']);
    for (const need of ASSOCIATION_PATHS) if (!paths.includes(need)) p.push(`aasa: missing path ${need}`);
    for (const got of paths) if (!ASSOCIATION_PATHS.includes(got)) p.push(`aasa: path not in registry ${got}`);
  }
  const al = (served.assetlinks as Association['assetlinks'] | undefined)?.find((x) => x.target?.package_name === id);
  if (!al) p.push(`assetlinks: no entry for ${id}`);
  else if (al.target.sha256_cert_fingerprints.some((f) => !FP_RE.test(f))) p.push('assetlinks: placeholder or malformed fingerprint');
  return p;
}
