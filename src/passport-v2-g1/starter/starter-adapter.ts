import type { ProductAdapter, SandboxFixtures, Capability } from '../sdk/adapter';
import { buildHandlers, capabilities, CONTRACTS, integrationAll, supportedOf, type LocalProductPort } from '../sdk/adopters/common';
import { BASE_GUIDE } from '../sdk/guides';
import type { OperationId } from '../sdk/operations';
import type { SandboxPassportPort } from '../sdk/sandbox/passport-port';
import type { IntegrationDescriptor } from '../sdk/adapter';

/**
 * STARTER ADAPTER for a new vertical (PASSPORT_NETWORK_02 s26).
 *
 * What you write:   a `LocalProductPort` over YOUR storage (search, register, reference lookup, document lookup, who may release what).
 * What you declare: operations your product does NOT offer (only documents and payments may be excluded), each with a reason, evidence and a reviewer.
 * What you never write: authentication, tenant derivation, consent evaluation, idempotency, audit, event signing. The SDK server owns them.
 *
 * Steps: 1) implement LocalProductPort  2) call defineProductAdapter  3) run `certify(factory)` (see examples/quickstart.ts)  4) fix every FAIL  5) replace the
 * `evidenceBase` path with the real location of your guides and tests  6) ask the product owner to review each exclusion.
 */
export interface DefineAdapterInput {
  product: string; local: LocalProductPort; passport: SandboxPassportPort;
  unsupported?: Partial<Record<OperationId, Capability>>; owner: string; fixtures: SandboxFixtures; evidenceBase: string;
  integrationOverrides?: Partial<IntegrationDescriptor>; adapterVersion?: string;
}
export function defineProductAdapter(i: DefineAdapterInput): ProductAdapter {
  const caps = capabilities(i.unsupported ?? {});
  return {
    product: i.product, adapterVersion: i.adapterVersion ?? '1.0.0', contractVersions: CONTRACTS, localIdNamespace: i.local.namespace,
    capabilities: caps, handlers: buildHandlers(i.local, i.passport, supportedOf(caps)),
    integration: integrationAll(i.owner, i.evidenceBase, i.integrationOverrides), sandboxFixtures: i.fixtures, guides: BASE_GUIDE,
  };
}
