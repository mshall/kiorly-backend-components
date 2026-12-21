import { CONTROL_PLANE_PRODUCT_KEY_HEADER } from '@kiorly/contracts';
import { CanActivate, ExecutionContext, Injectable, Logger } from '@nestjs/common';
import { KIORLY_HEADERS, verifyKiorlyRequest } from '@kiorly/contracts';
import { cfg } from '../common/config';
import { ApiError } from '../common/errors';
import { ProductKeyGuard } from '../control-plane/control-plane-public';
import { findFeedClient, parseFeedClients } from './reference-feed-clients';

const nonces = new Map<string, number>();
const log = new Logger('reference-feed');
let warned = '';

/**
 * Authentication of the reference catalogue feed. TWO ways in, both HMAC over the canonical request with the secret never sent, and the response page is signed with the same secret:
 *  1. the control-plane PRODUCT KEY of a product (`X-Kiorly-Product-Key`);
 *  2. the DEDICATED reference-feed client of the environment (`KIORLY_REFERENCE_FEED_CLIENTS`, `X-Kiorly-Client-Key` scheme): one key id and secret per consuming product (and at most two active per product,
 *     for rotation), so the platform knows who pulled and can revoke one product without the other. It is NOT the plan-price pair (`KIORLY_PLANS_ADMIN_CLIENT_*`) and never falls back to it.
 * No credential configured, or an unknown key id: 401 (nothing is served). Kind scoping (pharmacy only the medicine list, lab only the lab tests) is enforced by the service with 403.
 */
@Injectable()
export class ReferenceFeedGuard implements CanActivate {
  constructor(private readonly productKey: ProductKeyGuard) {}
  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest();
    if (req.headers[CONTROL_PLANE_PRODUCT_KEY_HEADER.toLowerCase()]) { const ok = await this.productKey.canActivate(ctx); req.feedKeyId = 'product-key'; return ok; }
    const key = String(req.headers[KIORLY_HEADERS.clientKey.toLowerCase()] ?? '');
    if (!key) throw new ApiError(401, 'PRODUCT_KEY_REQUIRED', 'A product key or the reference feed credential is required');
    const { clients, problems } = parseFeedClients(cfg().referenceFeedClients);
    const sig = problems.join('|'); if (sig && sig !== warned) { warned = sig; log.warn(`KIORLY_REFERENCE_FEED_CLIENTS: ${sig}`); }
    const client = findFeedClient(clients, key);
    if (!client) throw new ApiError(401, 'UNKNOWN_CLIENT_KEY', 'Unknown client key');
    const v = verifyKiorlyRequest({ headers: req.headers, method: req.method, path: req.originalUrl.split('?')[0], body: req.rawBody ?? Buffer.alloc(0), secret: client.secret });
    if (!v.ok) throw new ApiError(401, `HMAC_${v.reason.toUpperCase()}`, 'Request signature rejected');
    const nonce = String(req.headers[KIORLY_HEADERS.nonce.toLowerCase()] ?? ''); const now = Date.now();
    for (const [k, t] of nonces) if (now - t > 10 * 60_000) nonces.delete(k);
    if (nonces.has(`${client.keyId}:${nonce}`)) throw new ApiError(401, 'NONCE_REUSED', 'Nonce already used');
    nonces.set(`${client.keyId}:${nonce}`, now);
    req.product = client.product; req.productSecret = client.secret; req.feedKeyId = client.keyId;
    return true;
  }
}
