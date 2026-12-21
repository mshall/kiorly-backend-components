import { CanActivate, Inject, Injectable, Logger } from '@nestjs/common';
import type { HmacKey } from '@kiorly/patient-identity';
import { unavailable } from '../common/errors';
import { parseKeyring } from './passport-core';

export const PASSPORT_KEYS = Symbol('PASSPORT_KEYS');

/**
 * Resolved at provider construction. A MALFORMED ring still fails the boot (a typo must not silently disable signing), but an ABSENT HEALTH_PASSPORT_KEYS in production does not stop the
 * platform: one warning (no values) is logged and the ring is empty, so every passport route answers 503 HEALTH_PASSPORT_KEYS_NOT_CONFIGURED (PassportKeysGuard). Nothing else is affected.
 */
export const passportKeysFactory = (): HmacKey[] => {
  const keys = parseKeyring(process.env.HEALTH_PASSPORT_KEYS, process.env.NODE_ENV === 'production');
  if (keys.length === 0) new Logger('Passport').warn('HEALTH_PASSPORT_KEYS is not set: the Kiorly Digital Health Passport is unavailable (passport routes answer 503 HEALTH_PASSPORT_KEYS_NOT_CONFIGURED) until a signing key is configured');
  return keys;
};

/** Class-level guard of both passport controllers: no signing key, no passport. */
@Injectable()
export class PassportKeysGuard implements CanActivate {
  constructor(@Inject(PASSPORT_KEYS) private readonly keys: HmacKey[]) {}
  canActivate(): boolean {
    if (this.keys.length === 0) throw unavailable('HEALTH_PASSPORT_KEYS_NOT_CONFIGURED', 'The Health Passport is not configured on this deployment', { retryable: false });
    return true;
  }
}
