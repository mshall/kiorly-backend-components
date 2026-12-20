import { CONTROL_PLANE_PRODUCT_KEY_HEADER } from '@kiorly/contracts';
import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { ApiError } from '../common/errors';
import { verifyControlPlaneRequest } from '../common/hmac';
import { FlagsService } from '../control-plane/control-plane-public';
import { PrismaService } from '../prisma/prisma.service';
import { PgRateLimiter } from '../common/rate-limit';

export const COMMS_MAX_BODY = 32 * 1024;
/** Ingress budget per product key (requests per minute, all operations). Over it: 429 RATE_LIMITED with Retry-After; the product's outbox retries. */
export const commsProductRatePerMin = () => { const n = Number(process.env.COMMS_INGRESS_RATE_PER_MIN); return Number.isInteger(n) && n > 0 ? n : 600; };

/**
 * ADR-101 ingress guard: the product-key HMAC scheme of ProductKeyGuard (same canonical string, 5-minute window), with the nonce kept in a SHARED store
 * (CommsNonce, unique per key) so two hub instances can never accept the same request twice, the per-product source IP allow-list and the 32 KiB limit.
 */
@Injectable()
export class CommsProductGuard implements CanActivate {
  private readonly limiter: PgRateLimiter;
  constructor(private readonly flags: FlagsService, private readonly prisma: PrismaService) { this.limiter = new PgRateLimiter(prisma as never); }
  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();
    const raw: Buffer = req.rawBody ?? Buffer.alloc(0);
    if (raw.length > COMMS_MAX_BODY) throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Body over 32 KiB');
    const keyId = String(req.headers[CONTROL_PLANE_PRODUCT_KEY_HEADER.toLowerCase()] ?? '');
    if (!keyId) throw new ApiError(401, 'PRODUCT_KEY_REQUIRED', 'Product key header required');
    const reg = await this.flags.productSecret(keyId);
    if (!reg) throw new ApiError(401, 'UNKNOWN_PRODUCT_KEY', 'Unknown product key');
    const r = verifyControlPlaneRequest({ headers: req.headers, method: req.method, path: req.originalUrl.split('?')[0], body: raw, secret: reg.secret });
    if (!r.ok) {
      const reason = String(r.reason); const code = reason === 'stale_timestamp' ? 'HMAC_STALE_TIMESTAMP' : reason === 'missing_headers' ? 'HMAC_MISSING_HEADERS' : 'HMAC_BAD_SIGNATURE';
      throw new ApiError(401, code, 'Request signature rejected');
    }
    const nonce = String(req.headers['x-kiorly-nonce'] ?? '');
    try { await this.prisma.commsNonce.create({ data: { keyId, nonce } }); }
    catch (e) { if ((e as { code?: string }).code === 'P2002') throw new ApiError(401, 'NONCE_REUSED', 'Nonce already used', { retryable: true }); throw e; }
    const cfg = await this.prisma.commsProductConfig.findUnique({ where: { product: reg.product } });
    if (cfg?.allowedIps.length) {
      const ip = String(req.ip ?? '').replace(/^::ffff:/, '');
      if (!cfg.allowedIps.includes(ip)) throw new ApiError(403, 'SOURCE_NOT_ALLOWED', 'Source address not allowed for this product key');
    }
    const lim = await this.limiter.hit(`comms:product:${reg.product}`, commsProductRatePerMin(), 60_000);
    if (!lim.ok) { ctx.switchToHttp().getResponse().setHeader('Retry-After', String(lim.retryAfterSec)); throw new ApiError(429, 'RATE_LIMITED', 'Ingress budget for this product key exceeded', { retryable: true, retryAfterSeconds: lim.retryAfterSec }); }
    req.product = reg.product;
    return true;
  }
}
