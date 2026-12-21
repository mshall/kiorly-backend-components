import { Global, Module } from '@nestjs/common';
import { OPS_SAFETY_CONSOLE } from '../common/ports/ops-zone.port';

/**
 * OPS_SAFETY_CONSOLE is presence only (the home-visit gate metric reports whether a safety console is wired; nothing calls a method on it). A service that does not own the
 * console imports this to say "the console exists elsewhere": no data, no network. The owning service keeps binding its own SafetyService under the same token.
 */
@Global()
@Module({ providers: [{ provide: OPS_SAFETY_CONSOLE, useValue: { remote: true } }], exports: [OPS_SAFETY_CONSOLE] })
export class OpsSafetyConsolePresenceModule {}
