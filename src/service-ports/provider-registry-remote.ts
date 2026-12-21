import { createHash, randomUUID } from 'node:crypto';
import type { AuthUser } from '../common/auth';
import type { ProviderRegistryPort } from '../common/ports/provider-registry.port';
import type { OwnerPortRemote } from './owner-port-clients';
import type { PortName } from './port-contract';
import { encodeWire } from './port-wire-codec';

const PORT = 'service-handle-provider' as PortName;
const KEY = 'providerRegistry';

/** The actor crosses the wire as the minimum the registry reads (audit rows use `sub`; `roles` only for the audit detail). */
const actor = (u: AuthUser) => ({ sub: u.sub, roles: u.roles });

/**
 * Caller side of the provider registry intent (docs/PROVIDER_INTENTS_CONTRACT.md, intent 2). Implements ProviderRegistryPort over the signed handle port:
 * the caller's transaction client (`db`) is NEVER sent, the provider binds its own. Commands carry a BUSINESS idempotency key (hash of the validated call), so a
 * retry from another process replays the stored answer instead of writing twice. Strict: an unreachable provider is a typed 503, never skipped.
 * Not bound anywhere by default: a consumer binds PROVIDER_REGISTRY to this when it moves to the remote registry.
 */
export function remoteProviderRegistry(remote: OwnerPortRemote): ProviderRegistryPort {
  const read = (method: string, args: unknown[]) => remote.call(PORT, 'read', { key: KEY, method, args: encodeWire(args) });
  // `perCall` commands use a key per LOGICAL call (a random id, reused only by the transport's retries of that call): a duplicate registration must reach the provider so its
  // unique key answers 409 (a hash key would replay the first 201 to every identical call and hide the conflict), and state changes that can legitimately repeat with the SAME
  // input (VERIFIED, SUSPENDED, VERIFIED again) must not replay the first answer. Only `linkAccount` (setting the same link twice is the same fact) keeps the hash of the call.
  const command = (method: string, args: unknown[], perCall = true) => {
    const wire = encodeWire(args);
    const business = perCall ? randomUUID() : createHash('sha256').update(JSON.stringify([method, wire])).digest('hex').slice(0, 40);
    return remote.call(PORT, 'command', { key: KEY, method, args: wire }, `registry:${method}:${business}`);
  };
  return {
    registerPractitioner: (u, input) => command('registerPractitioner', [actor(u), input]),
    registerFacility: (u, input) => command('registerFacility', [actor(u), input]),
    setStatus: (u, kind, id, status, reason) => command('setStatus', [actor(u), kind, id, status, reason]),
    linkAccount: (_db, practitionerId, accountSub) => command('linkAccount', [practitionerId, accountSub], false) as Promise<boolean>,
    requestAffiliation: (u, practitionerId, facilityId, validTo) => command('requestAffiliation', [actor(u), practitionerId, facilityId, validTo]),
    affiliationsFor: (facilityId) => read('affiliationsFor', [facilityId]),
    decideAffiliation: (u, facilityId, affiliationId, decision) => command('decideAffiliation', [actor(u), facilityId, affiliationId, decision]),
    grantPrivilege: (u, facilityId, affiliationId, input) => command('grantPrivilege', [actor(u), facilityId, affiliationId, input]),
    endAffiliation: (u, affiliationId, status, reason) => command('endAffiliation', [actor(u), affiliationId, status, reason]),
    check: (q, at) => read('check', [q, at]),
    assertEligible: (_db, q, at) => read('assertEligible', [q, at]),
  };
}
