import { ApiError, unavailable } from '../errors';
import { mapPayAdminRemoteError, PAY_ADMIN_OWNER_DOWN_REASON, PAY_ADMIN_OWNER_ERROR, PAY_ADMIN_OWNER_PORT_NAME } from './pay-admin-owner-port';

/** HTTP boundary mapper: ApiError (Nest HttpException) so AllExceptionsFilter emits real 400/503 with port/reason/retryable at top level. */
export function toPayAdminOwnerApiError(err: unknown): ApiError {
  const m = mapPayAdminRemoteError(err);
  if (m.status === 400) return new ApiError(400, PAY_ADMIN_OWNER_ERROR.BAD_INPUT, 'Invalid pay admin owner request');
  return unavailable('PAY_ADMIN_OWNER_UNAVAILABLE', 'The pay admin owner did not answer or refused the request', {
    port: PAY_ADMIN_OWNER_PORT_NAME,
    reason: m.reason ?? PAY_ADMIN_OWNER_DOWN_REASON,
    retryable: true,
    ...(m.uncertain ? { uncertain: true, retrySameKey: true } : {}),
  });
}

export async function wrapPayAdminSeam<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) { throw toPayAdminOwnerApiError(e); }
}
