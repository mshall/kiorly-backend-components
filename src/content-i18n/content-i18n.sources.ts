/**
 * Registry of the in-code translatable sources (templates, catalogue rows). The owning modules register a provider at import time (see engagement/templates.i18n.ts),
 * so this module never imports them (no cycle) and a new source is one `registerContentSources` call. Dynamic sources (CMS documents, SEO settings, an ops-edited
 * comms template) are resolved from the database by the service.
 */
import { itemId, type SourceItem, type TranslationEntity } from './content-i18n.core';

const providers = new Map<string, () => SourceItem[]>();
let cached: { size: number; byId: Map<string, SourceItem> } | null = null;

export function registerContentSources(name: TranslationEntity, provider: () => SourceItem[]): void {
  providers.set(name, provider);
  cached = null;
}

function index(): Map<string, SourceItem> {
  if (cached && cached.size === providers.size) return cached.byId;
  const byId = new Map<string, SourceItem>();
  for (const p of providers.values()) for (const i of p()) byId.set(itemId(i), i);
  cached = { size: providers.size, byId };
  return byId;
}

export function staticSources(entity?: TranslationEntity): SourceItem[] {
  const all = [...index().values()];
  return entity ? all.filter((i) => i.entity === entity) : all;
}
export function staticSource(entity: string, entityKey: string, field: string): SourceItem | undefined { return index().get(itemId({ entity, entityKey, field })); }
