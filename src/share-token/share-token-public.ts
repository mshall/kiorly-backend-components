// Public barrel of the shared secure-sharing token capability (KUXF CAP-09). Test fakes (`share-token.testkit.testutil`) are intentionally not exported.
export * from './types';
export * from './config';
export { SHARE_ID_RE, GRANT_ID_RE, OPAQUE_ID_RE, formatSecret, normalizeSecret, SECRET_LENGTH } from './secret';
export { createMemoryRateLimiter } from './rate-limiter';
export { createShareTokenService } from './service';
export type { RequestContext, ShareTokenService, ShareTokenServiceConfig } from './service';
