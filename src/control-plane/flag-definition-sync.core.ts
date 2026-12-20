/**
 * Catalogue-to-database DEFINITION sync (pure planning). The code catalogue (FLAG_CATALOGUE, derived in part from @kiorly/contracts) is the source of
 * truth for what a flag IS (product, class, scopes, dependencies, whenOff, lock, gate ids, money path, edition). The database holds one FlagDefinition row
 * per key because the Control Center lists those rows. This module only decides which rows to create or change; it never touches values or gates.
 */
import type { FlagDef } from './flag-catalogue';
import { isSafetyControlKey } from './safety-controls';

export interface DefinitionFields {
  product: string; class: string; scopes: string[]; dependsOn: string[]; launchLocked: boolean; moneyPath: boolean;
  whenOff: string | null; gateHint: string | null; gateIds: string[]; edition: string | null;
}
export interface DefinitionRow extends DefinitionFields { key: string; description: string }

export const isPatternKey = (key: string): boolean => key.includes('<');

export function fieldsOf(d: FlagDef): DefinitionFields {
  return {
    product: d.product, class: d.class, scopes: [...d.scopes], dependsOn: [...d.dependsOn], launchLocked: !!d.launchLocked, moneyPath: !!d.moneyPath,
    whenOff: d.whenOff ?? null, gateHint: d.gateHint ?? null, gateIds: [...(d.gateIds ?? [])], edition: d.edition ?? null,
  };
}

const norm = (f: DefinitionFields) => JSON.stringify({
  product: f.product, class: f.class, scopes: [...f.scopes].sort(), dependsOn: [...f.dependsOn].sort(), launchLocked: f.launchLocked, moneyPath: f.moneyPath,
  whenOff: f.whenOff, gateHint: f.gateHint, gateIds: [...f.gateIds].sort(), edition: f.edition,
});
export const sameDefinition = (a: DefinitionFields, b: DefinitionFields): boolean => norm(a) === norm(b);

export interface SyncPlan {
  create: Array<{ key: string; description: string } & DefinitionFields>;
  update: Array<{ key: string } & DefinitionFields>;
  /** Keys with a definition in the database and none in the catalogue (registered at run time, or legacy aliases): reported, never touched. */
  orphanKeys: string[];
  catalogueKeys: number;
}

/** The catalogue entries that become definition rows: pattern keys (`<code>`) are expanded elsewhere or are not flags themselves. Safety controls are never flags. */
export function syncableCatalogue(catalogue: readonly FlagDef[]): FlagDef[] {
  const out: FlagDef[] = [];
  const seen = new Set<string>();
  for (const d of catalogue) {
    if (isPatternKey(d.key) || seen.has(d.key)) continue;
    if (isSafetyControlKey(d.key)) throw new Error(`catalogue contains safety control ${d.key}`);
    seen.add(d.key); out.push(d);
  }
  return out;
}

export function planSync(catalogue: readonly FlagDef[], existing: readonly DefinitionRow[]): SyncPlan {
  const defs = syncableCatalogue(catalogue);
  const byKey = new Map(existing.map((r) => [r.key, r]));
  const create: SyncPlan['create'] = [];
  const update: SyncPlan['update'] = [];
  for (const d of defs) {
    const want = fieldsOf(d);
    const row = byKey.get(d.key);
    if (!row) create.push({ key: d.key, description: d.description, ...want });
    else if (!sameDefinition(want, row)) update.push({ key: d.key, ...want });
  }
  const inCode = new Set(defs.map((d) => d.key));
  const orphanKeys = existing.map((r) => r.key).filter((k) => !inCode.has(k)).sort();
  return { create, update, orphanKeys, catalogueKeys: defs.length };
}

export interface DriftReport {
  catalogueKeys: number; databaseDefinitions: number;
  /** In code, no row: the Control Center cannot list them. */
  missingInDatabase: string[];
  /** Row differs from the catalogue. */
  changed: string[];
  /** In the database only (run-time registered definitions). Informational. */
  notInCode: string[];
  /** missingInDatabase + changed: 0 when healthy. */
  drift: number;
}

export function driftOf(plan: SyncPlan, databaseDefinitions: number): DriftReport {
  const missingInDatabase = plan.create.map((c) => c.key).sort();
  const changed = plan.update.map((c) => c.key).sort();
  return { catalogueKeys: plan.catalogueKeys, databaseDefinitions, missingInDatabase, changed, notInCode: plan.orphanKeys, drift: missingInDatabase.length + changed.length };
}
