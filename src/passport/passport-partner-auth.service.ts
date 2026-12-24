import { Injectable, Inject } from '@nestjs/common';
import { verifyKiorlyRequest } from '@kiorly/contracts';
import { createHash } from 'node:crypto';
import { cfg } from '../common/config';
import { ApiError } from '../common/errors';
import { ipHashOf } from '../common/privacy-hash';
import { PgRateLimiter, SlidingWindowLimiter, type RateLimiter } from '../common/rate-limit';
import { clinicAuthMode, clinicOrgSecret } from '../common/commission-partner-signing';
import { PartnerRegistry } from '../partners/partners-public';
import { PrismaService } from '../prisma/prisma.service';
import type { PassportProduct } from './passport-core';
import { MARKETPLACE_OWNED_ACCESS, type MarketplaceOwnedAccess, PROVIDER_OWNED_ACCESS, type ProviderOwnedAccess } from '../common/ports/owner-reads.port';

export type PassportPartnerReq = { ip?: string; originalUrl: string; method: string; rawBody?: Buffer; headers: Record<string, string | string[] | undefined> };
export type PassportPartnerAuth = { orgRef: string; product: PassportProduct; clientKey: string; /** opts.tenantOrgRef only: the centre named in X-Kiorly-Org-Ref (multi-centre products) */ tenantOrgRef?: string };

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.trim();
const ORG_RE = /^[A-Za-z0-9_-]{3,64}$/;
const lim = (name: string, def: number) => { const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? n : def; };

/**
 * Kiorly product signed request (same credentials as the settlement-statement partner route): X-Kiorly-Client-Key/-Timestamp/-Nonce/-Signature over method, path and body hash.
 *  - Clinic: the Clinic client key with its per-organisation secret (or the shared Clinic secret where the deployment still allows it); the tenant is X-Kiorly-Org-Ref and IS the provider organisation.
 *  - Pharmacy, Lab and Radiology: their registered client key (PartnerRegistration kind PHARMACY, LAB or RADIOLOGY; Radiology has no env default); the organisation is the registration id, whatever the request says.
 * A one-time nonce makes a captured request unreplayable. The provider organisation is always the authenticated one, never a value in the body.
 */
@Injectable()
export class PassportPartnerAuthService {
  private readonly limiter: RateLimiter;
  constructor(private readonly prisma: PrismaService, @Inject(MARKETPLACE_OWNED_ACCESS) private readonly marketplaceAccess: MarketplaceOwnedAccess, private readonly partners: PartnerRegistry, @Inject(PROVIDER_OWNED_ACCESS) private readonly providerAccess: ProviderOwnedAccess) {
    this.limiter = process.env.RATE_LIMIT_STORE === 'memory' ? new SlidingWindowLimiter() : new PgRateLimiter(prisma as never);
  }

  async take(key: string, limit: number) {
    const r = await this.limiter.hit(`passport-partner:${key}`, limit, 60_000);
    if (!r.ok) throw new ApiError(429, 'PARTNER_RATE_LIMITED', 'Too many requests, try again later', { retryAfterSec: r.retryAfterSec });
  }

  /**
   * opts.tenantOrgRef (patient feedback engine): a multi-centre product (one Radiology or Dental registration for many centres) names the centre in X-Kiorly-Org-Ref;
   * it is returned as tenantOrgRef instead of being refused as a mismatch. Every other caller keeps the strict rule (header must equal the registration).
   */
  async authenticate(req: PassportPartnerReq, opts: { tenantOrgRef?: boolean } = {}): Promise<PassportPartnerAuth> {
    await this.take(`ip:${ipHashOf(req.ip)}`, lim('HEALTH_PASSPORT_REDEEM_RATE_IP_PER_MIN', 120)); // before any crypto or database lookup
    const unauth = () => new ApiError(401, 'PARTNER_UNAUTHORIZED', 'Request could not be authenticated');
    if (!req.headers['x-kiorly-signature']) throw new ApiError(401, 'UNAUTHENTICATED', 'A signed partner request is required');
    const clientKey = one(req.headers['x-kiorly-client-key']);
    if (!clientKey || clientKey.length > 200) throw unauth();
    const c = cfg();
    const claimedHeader = one(req.headers['x-kiorly-org-ref']);
    const secrets: string[] = []; let product: PassportProduct = 'CLINIC'; let registrationId: string | null = null;
    if (clientKey === c.kiorlyClientKey) {
      const mode = clinicAuthMode();
      const own = mode !== 'shared' && claimedHeader && ORG_RE.test(claimedHeader) ? clinicOrgSecret(claimedHeader) : null; // the (unsigned) header only selects WHICH key must verify
      if (own) secrets.push(own);
      if (mode !== 'per_org') secrets.push(c.kiorlyWebhookSecret);
    } else {
      for (const kind of ['PHARMACY', 'LAB', 'RADIOLOGY', 'DENTAL'] as const) {
        const a = await this.partners.webhookAuth(kind, clientKey);
        if (a) { secrets.push(a.secret); product = kind; registrationId = a.registrationId; break; }
      }
    }
    const path = req.originalUrl.split('?')[0]!;
    if (!secrets.some((secret) => verifyKiorlyRequest({ headers: req.headers, method: req.method, path, body: req.rawBody ?? Buffer.alloc(0), secret }).ok)) throw unauth();
    const nonce = createHash('sha256').update(`passport|${clientKey}|${one(req.headers['x-kiorly-nonce'])}`).digest('hex');
    try { await this.marketplaceAccess.partnerIntakeNonce().create({ data: { id: nonce } }); } catch { throw unauth(); } // replay
    let orgRef: string;
    if (product === 'CLINIC') {
      if (!claimedHeader || !ORG_RE.test(claimedHeader)) throw new ApiError(401, 'PARTNER_UNAUTHORIZED', 'X-Kiorly-Org-Ref is required');
      if (await this.providerAccess.partnerRegistration().findUnique({ where: { id: claimedHeader }, select: { id: true } })) throw new ApiError(403, 'PARTNER_ORG_MISMATCH', 'A partner can only act for its own organisation');
      orgRef = claimedHeader;
    } else {
      if (!registrationId) throw new ApiError(403, 'PARTNER_ORG_UNKNOWN', 'This client is not a registered partner organisation'); // env-default dev credentials carry no organisation
      orgRef = registrationId;
      if (claimedHeader && claimedHeader !== orgRef && !(opts.tenantOrgRef && ORG_RE.test(claimedHeader))) throw new ApiError(403, 'PARTNER_ORG_MISMATCH', 'A partner can only act for its own organisation');
    }
    await this.take(`org:${product}:${orgRef}`, lim('HEALTH_PASSPORT_REDEEM_RATE_PER_MIN', 60));
    return { orgRef, product, clientKey, ...(opts.tenantOrgRef && product !== 'CLINIC' && claimedHeader && claimedHeader !== orgRef ? { tenantOrgRef: claimedHeader } : {}) };
  }
}
