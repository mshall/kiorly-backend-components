/**
 * CLOSE-017 / CLOSE-020 — signed product partner-read client (Clinic+Nurse / Pharmacy / Lab / Dental / Radiology).
 *
 * Each product exposes `GET /marketplace/v1/billing-subscriptions` and `GET /marketplace/v1/adoption-signals`
 * behind the Kiorly HMAC door. Credentials are env references only (never in code). Unset credentials,
 * timeouts, open circuits and schema violations all surface as UNAVAILABLE with a reason — never a zero.
 */
import { Injectable, Logger } from '@nestjs/common';
import { PartnerHttpError, PartnerTransientError, partnerRequest, type PartnerConn, type PartnerReq } from '../common/partner-http';
import type { BillingSourceFreshness, BillingSubscriptionProjection, BillingVertical } from './billing-read-contracts';
import {
  ADOPTION_SIGNALS_PATH,
  BILLING_SUBSCRIPTIONS_PATH,
  PARTNER_READ_KINDS,
  VERTICALS_OF_KIND,
  validateAdoptionSnapshot,
  validateBillingSnapshot,
  withClientFreshness,
  type PartnerReadFailure,
  type PartnerReadKind,
  type ValidatedAdoptionSnapshot,
  type ValidatedBillingSnapshot,
} from './partner-read-contracts';

/** Back-compat alias: the billing door and the adoption door share one credential per product. */
export type ProductBillingKind = PartnerReadKind;

const ENV_PREFIX: Record<PartnerReadKind, string> = {
  clinic: 'KX_CLINIC_BILLING',
  pharmacy: 'KX_PHARMACY_BILLING',
  lab: 'KX_LAB_BILLING',
  dental: 'KX_DENTAL_BILLING',
  radiology: 'KX_RADIOLOGY_BILLING',
};

export function productBillingEnvKeys(kind: PartnerReadKind): { baseUrl: string; clientKey: string; clientSecret: string } {
  const prefix = ENV_PREFIX[kind];
  return { baseUrl: `${prefix}_BASE_URL`, clientKey: `${prefix}_CLIENT_KEY`, clientSecret: `${prefix}_CLIENT_SECRET` };
}

export function readProductBillingCredential(
  kind: PartnerReadKind,
  env: NodeJS.ProcessEnv = process.env,
): { baseUrl: string; clientKey: string; clientSecret: string } | null {
  const keys = productBillingEnvKeys(kind);
  const baseUrl = (env[keys.baseUrl] ?? '').trim().replace(/\/$/, '');
  const clientKey = (env[keys.clientKey] ?? '').trim();
  const clientSecret = (env[keys.clientSecret] ?? '').trim();
  if (!baseUrl || clientKey.length < 8 || clientSecret.length < 24) return null;
  // Production products are HTTPS; plain http only for loopback (local stacks / tests).
  if (!/^https:\/\//i.test(baseUrl) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(baseUrl)) return null;
  return { baseUrl, clientKey, clientSecret };
}

export function verticalForProductKind(kind: PartnerReadKind): BillingVertical {
  return VERTICALS_OF_KIND[kind][0]!;
}

/** Map a marketplace vertical / connection kind onto the product door that owns its billing SoR. */
export function partnerKindForVertical(vertical: string | null | undefined): PartnerReadKind | null {
  const v = (vertical ?? '').trim().toUpperCase();
  if (v === 'CLINIC' || v === 'NURSE' || v === 'NURSING') return 'clinic';
  if (v === 'PHARMACY') return 'pharmacy';
  if (v === 'LAB') return 'lab';
  if (v === 'DENTAL') return 'dental';
  if (v === 'RADIOLOGY') return 'radiology';
  return null;
}

function snapshotRows(snapshot: unknown): BillingSubscriptionProjection[] {
  if (!snapshot || typeof snapshot !== 'object') return [];
  const subs = (snapshot as { subscriptions?: unknown; rows?: unknown }).subscriptions ?? (snapshot as { rows?: unknown }).rows;
  if (!Array.isArray(subs)) return [];
  return subs.filter((row): row is BillingSubscriptionProjection => {
    return !!row && typeof row === 'object' && (row as BillingSubscriptionProjection).schema === 'kiorly.billing-subscription-projection.v1';
  });
}

function rowMatchesOrg(
  r: BillingSubscriptionProjection,
  want: Set<string>,
  verticalHint?: BillingVertical,
): boolean {
  if (!want.has(r.canonicalOrgId ?? '') && !want.has(r.subscriptionId ?? '')) return false;
  if (verticalHint && r.vertical !== verticalHint && !(verticalHint === 'CLINIC' && r.vertical === 'NURSING')) return false;
  return true;
}

/** All matching subscription rows for an org — concurrent products are not collapsed. */
export function listOrgSubscriptionProjections(
  snapshot: unknown,
  canonicalOrgId: string,
  verticalHint?: BillingVertical,
  alsoMatch: readonly string[] = [],
): BillingSubscriptionProjection[] {
  const want = new Set([canonicalOrgId.trim(), ...alsoMatch.map((x) => x.trim())].filter(Boolean));
  return snapshotRows(snapshot).filter((r) => rowMatchesOrg(r, want, verticalHint));
}

/** Pick an org's subscription row by canonical org id / product org id / subscription id. */
export function pickOrgSubscriptionProjection(
  snapshot: unknown,
  canonicalOrgId: string,
  verticalHint?: BillingVertical,
  alsoMatch: readonly string[] = [],
): BillingSubscriptionProjection | null {
  const matches = listOrgSubscriptionProjections(snapshot, canonicalOrgId, verticalHint, alsoMatch);
  if (matches.length === 1) return matches[0]!;
  if (matches.length === 0) return null;
  // Multiple concurrent rows: only collapse when they agree on lifecycle + contracted amount.
  const first = matches[0]!;
  const same = matches.every(
    (r) =>
      r.subscriptionStatus === first.subscriptionStatus
      && r.contractedRecurringMinor === first.contractedRecurringMinor
      && r.vertical === first.vertical,
  );
  return same ? first : null;
}

export interface IngressCatalogueRow {
  kind: PartnerReadKind;
  verticals: readonly BillingVertical[];
  paths: readonly string[];
  env: ReturnType<typeof productBillingEnvKeys>;
  status: 'CONFIGURED' | 'NOT_CONFIGURED';
  limitation: string;
}

/** Documented ingress map for ops / NEEDS_HUMAN. Credentials stay env-only; status reflects the runtime env. */
export function productBillingIngressCatalogue(env: NodeJS.ProcessEnv = process.env): IngressCatalogueRow[] {
  return PARTNER_READ_KINDS.map((kind) => ({
    kind,
    verticals: VERTICALS_OF_KIND[kind],
    paths: [BILLING_SUBSCRIPTIONS_PATH, ADOPTION_SIGNALS_PATH],
    env: productBillingEnvKeys(kind),
    status: readProductBillingCredential(kind, env) ? 'CONFIGURED' : 'NOT_CONFIGURED',
    limitation:
      'Signed HMAC read; unset credentials keep the vertical UNAVAILABLE (never invented). Dental SoR is OrgSubscription×PlanPrice (FINAL-GAP-12).',
  }));
}

// ───────────── runtime client ─────────────

export interface PartnerReadPolicy {
  timeoutMs: number;
  retries: number;
  backoffMs: number;
  /** Consecutive failures that open the circuit. */
  breakerThreshold: number;
  breakerCooldownMs: number;
  /** A cached success younger than this is served without a call. */
  freshTtlMs: number;
  /** On failure, a cached success younger than this is served as cached_stale_ok. */
  maxStaleMs: number;
}

export const DEFAULT_PARTNER_READ_POLICY: PartnerReadPolicy = {
  timeoutMs: 4_000,
  retries: 2,
  backoffMs: 250,
  breakerThreshold: 3,
  breakerCooldownMs: 60_000,
  freshTtlMs: 60_000,
  maxStaleMs: 15 * 60_000,
};

export type PartnerReadOutcome<T> =
  | { ok: true; kind: PartnerReadKind; data: T; freshness: BillingSourceFreshness; fetchedAt: string; attempts: number }
  | { ok: false; kind: PartnerReadKind; reasonCode: PartnerReadFailure; limitation: string; attempts: number };

type Requester = (c: PartnerConn, r: PartnerReq) => Promise<{ status: number; data: unknown }>;

interface Breaker { failures: number; openedAt: number | null }
interface CacheEntry { data: unknown; at: number }

/**
 * Stateful (per process) partner-read client. Construct with injected requester / clock / sleep in tests.
 */
export class PartnerReadRuntime {
  private readonly breakers = new Map<string, Breaker>();
  private readonly cache = new Map<string, CacheEntry>();

  constructor(
    private readonly deps: {
      request?: Requester;
      now?: () => number;
      sleep?: (ms: number) => Promise<void>;
      env?: () => NodeJS.ProcessEnv;
      policy?: Partial<PartnerReadPolicy>;
      log?: (msg: string) => void;
    } = {},
  ) {}

  private get policy(): PartnerReadPolicy {
    return { ...DEFAULT_PARTNER_READ_POLICY, ...(this.deps.policy ?? {}) };
  }
  private now() { return (this.deps.now ?? Date.now)(); }

  breakerState(kind: PartnerReadKind, path: string): 'closed' | 'open' | 'half_open' {
    const b = this.breakers.get(`${kind}:${path}`);
    if (!b?.openedAt) return 'closed';
    return this.now() - b.openedAt >= this.policy.breakerCooldownMs ? 'half_open' : 'open';
  }

  async read<T>(
    kind: PartnerReadKind,
    path: string,
    query: Record<string, string | number | undefined>,
    validate: (raw: unknown) => T | null,
  ): Promise<PartnerReadOutcome<T>> {
    const cred = readProductBillingCredential(kind, (this.deps.env ?? (() => process.env))());
    if (!cred) {
      const keys = productBillingEnvKeys(kind);
      return { ok: false, kind, reasonCode: 'NOT_CONFIGURED', attempts: 0, limitation: `Set ${keys.baseUrl}, ${keys.clientKey} and ${keys.clientSecret} (secret ≥ 24 chars) to read this product` };
    }
    const p = this.policy;
    const key = `${kind}:${path}:${JSON.stringify(query)}`;
    const bkey = `${kind}:${path}`;
    const cached = this.cache.get(key);
    const now = this.now();
    if (cached && now - cached.at < p.freshTtlMs) {
      return { ok: true, kind, data: cached.data as T, freshness: 'request_time', fetchedAt: new Date(cached.at).toISOString(), attempts: 0 };
    }
    const stale = (reasonCode: PartnerReadFailure, limitation: string, attempts: number): PartnerReadOutcome<T> => {
      if (cached && now - cached.at < p.maxStaleMs) {
        return { ok: true, kind, data: cached.data as T, freshness: 'cached_stale_ok', fetchedAt: new Date(cached.at).toISOString(), attempts };
      }
      return { ok: false, kind, reasonCode, limitation, attempts };
    };

    const state = this.breakerState(kind, path);
    if (state === 'open') return stale('CIRCUIT_OPEN', `Circuit open after ${p.breakerThreshold} consecutive failures; retry after cooldown`, 0);

    const conn: PartnerConn = { ...cred, timeoutMs: p.timeoutMs };
    const request = this.deps.request ?? partnerRequest;
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    // Half-open: a single trial call, no retries.
    const maxAttempts = state === 'half_open' ? 1 : 1 + Math.max(0, p.retries);
    let attempts = 0;
    let failure: { code: PartnerReadFailure; msg: string } = { code: 'NETWORK', msg: 'no attempt' };
    while (attempts < maxAttempts) {
      attempts += 1;
      try {
        const res = await request(conn, { method: 'GET', path, query });
        const valid = validate(res.data);
        if (!valid) {
          failure = { code: 'INVALID_SCHEMA', msg: 'Product response failed schema validation' };
          break; // not transient — retrying returns the same bytes
        }
        this.cache.set(key, { data: valid, at: this.now() });
        this.breakers.set(bkey, { failures: 0, openedAt: null });
        return { ok: true, kind, data: valid, freshness: 'request_time', fetchedAt: new Date(this.now()).toISOString(), attempts };
      } catch (e) {
        if (e instanceof PartnerHttpError) {
          failure = { code: 'REJECTED_4XX', msg: `Product answered ${e.status}${e.code ? ` ${e.code}` : ''}` };
          break;
        }
        if (e instanceof PartnerTransientError) {
          failure = { code: e.kind === 'TIMEOUT' ? 'TIMEOUT' : e.kind === 'HTTP_5XX' ? 'HTTP_5XX' : 'NETWORK', msg: e.message.slice(0, 120) };
        } else {
          failure = { code: 'NETWORK', msg: (e as Error)?.message?.slice(0, 120) ?? 'unknown' };
        }
        if (attempts < maxAttempts) await sleep(p.backoffMs * 2 ** (attempts - 1));
      }
    }
    const b = this.breakers.get(bkey) ?? { failures: 0, openedAt: null };
    b.failures += 1;
    if (state === 'half_open' || b.failures >= p.breakerThreshold) b.openedAt = this.now();
    this.breakers.set(bkey, b);
    this.deps.log?.(`partner read ${kind} ${path} failed: ${failure.code} (${failure.msg})`);
    return stale(failure.code, failure.msg, attempts);
  }

  async billing(kind: PartnerReadKind, market: string): Promise<PartnerReadOutcome<ValidatedBillingSnapshot>> {
    const outcome = await this.read(kind, BILLING_SUBSCRIPTIONS_PATH, { market: market.toUpperCase() }, (raw) =>
      validateBillingSnapshot(raw, kind),
    );
    if (!outcome.ok) return outcome;
    return {
      ...outcome,
      data: withClientFreshness(outcome.data, outcome.freshness),
    };
  }

  adoption(kind: PartnerReadKind, market: string, windowDays: number): Promise<PartnerReadOutcome<ValidatedAdoptionSnapshot>> {
    const w = Math.min(90, Math.max(1, Math.trunc(windowDays)));
    return this.read(kind, ADOPTION_SIGNALS_PATH, { market: market.toUpperCase(), windowDays: w }, (raw) => validateAdoptionSnapshot(raw, kind));
  }
}

/** Nest-injectable singleton over the runtime (one breaker/cache per API process). */
@Injectable()
export class ProductPartnerReadClient extends PartnerReadRuntime {
  constructor() {
    const log = new Logger('product-partner-read');
    super({ log: (m) => log.warn(m) });
  }

  async billingAll(market: string) {
    return Promise.all(PARTNER_READ_KINDS.map((k) => this.billing(k, market)));
  }

  async adoptionAll(market: string, windowDays: number) {
    return Promise.all(PARTNER_READ_KINDS.map((k) => this.adoption(k, market, windowDays)));
  }
}
