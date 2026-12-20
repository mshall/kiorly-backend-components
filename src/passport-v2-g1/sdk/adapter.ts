import type { TrustedContext } from './context';
import type { OperationId } from './operations';
import { OPERATION_IDS } from './operations';
import type { Product } from './version';

/** A product states, per operation, whether it offers it. The library never forces an unsupported feature into a product. */
export type Capability = { supported: true } | { supported: false; reason: string; evidence: string; reviewedBy: string; reviewedAt: string };
export type Handler = (ctx: TrustedContext, input: Record<string, unknown>) => Promise<Record<string, unknown>>;

/** Section 26 integration descriptor: what the product does for each certification capability and where the evidence lives. */
export const INTEGRATION_CAPABILITIES = ['globalIdentity', 'registration', 'localLinking', 'consent', 'portal', 'messaging', 'serviceCatalog', 'marketplaceReadiness', 'audit', 'tenantIsolation', 'languages', 'guides', 'endToEnd'] as const;
export type IntegrationCapability = (typeof INTEGRATION_CAPABILITIES)[number];
export type IntegrationEntry = { status: 'IMPLEMENTED'; evidence: string; owner: string } | { status: 'EXCLUDED'; reason: string; evidence: string; reviewedBy: string; reviewedAt: string };
export type IntegrationDescriptor = Record<IntegrationCapability, IntegrationEntry>;

/** Synthetic data the certification runner uses for THIS product (reference formats differ per vertical). */
export interface SandboxFixtures { arrivalReference: string; invoiceRef: string; documentId?: string; documentSubject?: string; documentKind?: string; registerContext: string; registerExtra?: Record<string, unknown> }

export interface ProductAdapter {
  product: Product | string;
  adapterVersion: string;
  /** Contract generations this adapter speaks. */
  contractVersions: readonly string[];
  /** The namespace in which this product's local record numbers are unique (never global). */
  localIdNamespace: string;
  capabilities: Record<OperationId, Capability>;
  handlers: Partial<Record<OperationId, Handler>>;
  integration: IntegrationDescriptor;
  /** Four-language strings the product contributes for SDK-driven UI. */
  sandboxFixtures: SandboxFixtures;
  guides: Record<'ar' | 'en' | 'fr' | 'es', Record<string, string>>;
}
export const supports = (a: ProductAdapter, op: OperationId): boolean => a.capabilities[op]?.supported === true;
export const supportedOperations = (a: ProductAdapter): OperationId[] => OPERATION_IDS.filter((o) => supports(a, o));
