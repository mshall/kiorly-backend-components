import { CanActivate, Injectable } from '@nestjs/common';
import { forbidden } from './errors';

/**
 * PASSPORT V3 g4 environment switch (same pattern as KX_PASSPORT_V2_G4, ps-07 and ps-05): `KX_PASSPORT_V3_G4_LINKS` default OFF in code; the TEST template turns it on.
 * It is NOT a registry flag, creates or flips none, and never bypasses a launch-locked or MFA-gated flag. Off: every route here answers 403 FEATURE_DISABLED, and the
 * existing links, association files and notifications are untouched (the opaque path simply is not honoured).
 */
export const passportV3LinksOn = (): boolean => (process.env.KX_PASSPORT_V3_G4_LINKS ?? 'false').trim().toLowerCase() === 'true';
@Injectable()
export class PassportV3G4Guard implements CanActivate {
  canActivate(): boolean {
    if (!passportV3LinksOn()) throw forbidden('FEATURE_DISABLED', 'Passport V3 links are not enabled in this environment', { key: 'KX_PASSPORT_V3_G4_LINKS' });
    return true;
  }
}
