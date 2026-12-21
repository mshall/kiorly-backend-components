import type { GrowthConfigVersion } from '@kiorly/prisma-client';

/**
 * Port: the versioned maker-checker config engine (hosted by growth today) that Pay (control plane) and commissions (policy) use for their own config kinds.
 * Shared modules depend on this port; the growth module provides GrowthConfigService under VERSIONED_CONFIG. (Target: the engine itself moves to the control plane.)
 */
export interface ConfigActor { sub: string; roles: string[] }
export type ConfigScope = { scope: 'GLOBAL'; scopeId?: '' } | { scope: 'MARKET'; scopeId: string };
export interface ResolvedConfig<T = Record<string, unknown>> {
  versionId: string; version: number; kind: string; scope: string; scopeId: string; payload: T;
  source: 'ACTIVE' | 'PROPOSED_DEFAULT'; effectiveFrom: Date | null;
}
export interface VersionedConfigPort {
  resolve<T = Record<string, unknown>>(kind: string, o?: { market?: string; at?: Date }): Promise<ResolvedConfig<T>>;
  createDraft(actor: ConfigActor, i: ConfigScope & { kind: string; payload: Record<string, unknown>; effectiveFrom?: Date | null; ticket?: string; reason?: string; announcement?: string }): Promise<GrowthConfigVersion>;
  submit(actor: ConfigActor, id: string, now?: Date): Promise<GrowthConfigVersion>;
  approve(actor: ConfigActor, id: string, now?: Date): Promise<GrowthConfigVersion>;
  reject(actor: ConfigActor, id: string, reason: string): Promise<GrowthConfigVersion>;
  activateDue(now?: Date): Promise<number>;
  get(id: string): Promise<GrowthConfigVersion>;
}
import { SVC } from './service-handles';
/** The same symbol as SVC.versionedConfig: the marketplace serves it over the signed handle port and the provider's remote client is bound to it. */
export const VERSIONED_CONFIG = SVC.versionedConfig;
