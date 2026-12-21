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
  // Create-like commands (the same input means the same entity) replay by a hash of the call. State changes that can legitimately repeat with the SAME input
  // (VERIFIED, SUSPENDED, VERIFIED again; ACTIVE then REVOKED then ACTIVE) use a key per logical call: a hash would replay the first answer and skip the change.
  // The transport retries one logical call with the same key either way.
  const command = (method: string, args: unknown[], toggles = false) => {
    const wire = encodeWire(args);
    const business = toggles ? randomUUID() : createHash('sha256').update(JSON.stringify([method, wire])).digest('hex').slice(0, 40);
    return remote.call(PORT, 'command', { key: KEY, method, args: wire }, `registry:${method}:${business}`);
  };
  return {
    registerPractitioner: (u, input) => command('registerPractitioner', [actor(u), input]),
    registerFacility: (u, input) => command('registerFacility', [actor(u), input]),
    setStatus: (u, kind, id, status, reason) => command('setStatus', [actor(u), kind, id, status, reason], true),
    linkAccount: (_db, practitionerId, accountSub) => command('linkAccount', [practitionerId, accountSub]) as Promise<boolean>,
    requestAffiliation: (u, practitionerId, facilityId, validTo) => command('requestAffiliation', [actor(u), practitionerId, facilityId, validTo]),
    affiliationsFor: (facilityId) => read('affiliationsFor', [facilityId]),
    decideAffiliation: (u, facilityId, affiliationId, decision) => command('decideAffiliation', [actor(u), facilityId, affiliationId, decision], true),
    grantPrivilege: (u, facilityId, affiliationId, input) => command('grantPrivilege', [actor(u), facilityId, affiliationId, input], true),
    endAffiliation: (u, affiliationId, status, reason) => command('endAffiliation', [actor(u), affiliationId, status, reason], true),
    check: (q, at) => read('check', [q, at]),
    assertEligible: (_db, q, at) => read('assertEligible', [q, at]),
  };
}
