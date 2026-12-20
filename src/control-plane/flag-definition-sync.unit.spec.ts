import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FLAG_KEYS } from '@kiorly/contracts';
import { FLAG_CATALOGUE, canonicalFlagKey } from './flag-catalogue';
import { DefinitionRow, driftOf, fieldsOf, planSync, syncableCatalogue } from './flag-definition-sync.core';
import { FlagDefinitionSyncService } from './flag-definition-sync.service';

const rowsFrom = (cat = syncableCatalogue(FLAG_CATALOGUE)): DefinitionRow[] => cat.map((d) => ({ key: d.key, description: d.description, ...fieldsOf(d) }));
const PASSPORT = ['clinic.passport_portal_v1', 'clinic.passport_identity_v1', 'pharmacy.passport_portal', 'lab.passport_portal', 'radiology.passport_portal_v1', 'dental.passport_portal'];

describe('catalogue-to-database definition sync (drift guard)', () => {
  it('on an empty database plans exactly one definition per catalogue key, and the Passport keys are among them', () => {
    const plan = planSync(FLAG_CATALOGUE, []);
    const want = syncableCatalogue(FLAG_CATALOGUE).map((d) => d.key);
    expect(plan.create.map((c) => c.key).sort()).toEqual([...want].sort());
    expect(new Set(want).size).toBe(want.length);
    expect(plan.update).toEqual([]);
    for (const k of PASSPORT) expect(want).toContain(k);
    for (const k of ['clinic.enterprise_org', 'clinic.free_forever_v1', 'platform.i18n_fr', 'platform.i18n_es']) expect(want).toContain(k);
  });

  it('is idempotent: with every row present nothing is created or updated, drift is 0', () => {
    const plan = planSync(FLAG_CATALOGUE, rowsFrom());
    expect(plan.create).toEqual([]);
    expect(plan.update).toEqual([]);
    expect(driftOf(plan, syncableCatalogue(FLAG_CATALOGUE).length).drift).toBe(0);
  });

  it('detects a changed definition and a missing row, and reports (never touches) a row with no catalogue entry', () => {
    const rows = rowsFrom().filter((r) => r.key !== 'clinic.passport_portal_v1');
    rows.find((r) => r.key === 'clinic.passport_identity_v1')!.launchLocked = false;
    rows.push({ key: 'runtime.registered_flag', description: 'x', product: 'all', class: 'MODULE', scopes: ['GLOBAL'], dependsOn: [], launchLocked: false, moneyPath: false, whenOff: null, gateHint: null, gateIds: [], edition: null });
    const report = driftOf(planSync(FLAG_CATALOGUE, rows), rows.length);
    expect(report.missingInDatabase).toEqual(['clinic.passport_portal_v1']);
    expect(report.changed).toEqual(['clinic.passport_identity_v1']);
    expect(report.notInCode).toEqual(['runtime.registered_flag']);
    expect(report.drift).toBe(2);
  });

  it('array order does not count as a change', () => {
    const rows = rowsFrom();
    const r = rows.find((x) => x.scopes.length > 1)!;
    r.scopes = [...r.scopes].reverse();
    expect(planSync(FLAG_CATALOGUE, rows).update).toEqual([]);
  });

  it('every @kiorly/contracts flag key (canonical name) has a catalogue entry, so a new contracts key is synced with no manual step', () => {
    const have = new Set(syncableCatalogue(FLAG_CATALOGUE).map((d) => d.key));
    const missing = (FLAG_KEYS as readonly string[]).filter((k) => !k.includes('<')).map(canonicalFlagKey).filter((k) => !have.has(k));
    expect(missing).toEqual([]);
  });

  it('every flag of the rename baseline has a catalogue entry under its canonical name; legacy names are never catalogue keys', () => {
    const base = JSON.parse(readFileSync(join(__dirname, 'flag-rename.baseline.json'), 'utf8')) as Array<{ flag: string }>;
    const have = new Set(syncableCatalogue(FLAG_CATALOGUE).map((d) => d.key));
    expect(base.map((b) => canonicalFlagKey(b.flag)).filter((k) => !have.has(k))).toEqual([]);
    for (const k of have) expect(k).not.toMatch(/kiorex/i);
  });

  it('the boot sync is on by default, off under NODE_ENV=test, and FLAG_DEFINITION_SYNC overrides both ways', () => {
    expect(FlagDefinitionSyncService.enabledByEnv({} as never)).toBe(true);
    expect(FlagDefinitionSyncService.enabledByEnv({ NODE_ENV: 'production' } as never)).toBe(true);
    expect(FlagDefinitionSyncService.enabledByEnv({ NODE_ENV: 'test' } as never)).toBe(false);
    expect(FlagDefinitionSyncService.enabledByEnv({ NODE_ENV: 'test', FLAG_DEFINITION_SYNC: 'on' } as never)).toBe(true);
    expect(FlagDefinitionSyncService.enabledByEnv({ NODE_ENV: 'production', FLAG_DEFINITION_SYNC: 'off' } as never)).toBe(false);
  });
});
