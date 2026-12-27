import 'reflect-metadata';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Module } from '@nestjs/common';
import { configureConsumerInputs } from '../common/consumer-inputs';
import { ProvidersAdminModule } from '../providers/providers-admin.module';
import { ProvidersModule } from '../providers/providers.module';
import { WebhooksInboxAdminModule } from '../webhooks/webhooks-inbox-admin.module';
import { WebhooksModule } from '../webhooks/webhooks.module';
import { createServiceModule, excludedRootReferences, selectRoots, useAppModule, type RootExclusion } from './service-profile-public';

/**
 * P12-31: the two controller-only admin modules are valid S5 exclusion entries (compose-time `validateExclusions` + importer check) while ProvidersModule and
 * WebhooksModule stay mounted. The AppModule here is synthetic (the real one is the consumer's) but its roots are the REAL module classes, so the Nest import
 * metadata that `excludedRootReferences` walks is the shipped one. No provider is instantiated: composition only.
 */
@Module({}) class KeptMarketModule {}
@Module({ imports: [ProvidersModule] }) class PayLikeImporterModule {}
@Module({ imports: [KeptMarketModule, PayLikeImporterModule, ProvidersModule, ProvidersAdminModule, WebhooksModule, WebhooksInboxAdminModule] }) class AppModule {}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-split-'));
fs.writeFileSync(path.join(dir, 'module-zones.json'), JSON.stringify({ KeptMarketModule: { dir: 'kept', zone: 'MARKETPLACE' }, PayLikeImporterModule: { dir: 'importer', zone: 'MARKETPLACE' } }));
fs.writeFileSync(path.join(dir, 'service-dependencies.json'), JSON.stringify({ marketplace: [], provider: [] }));
fs.writeFileSync(path.join(dir, 'model-databases.json'), '{}');

const ADMIN: RootExclusion[] = [
  { module: 'ProvidersAdminModule', reason: 'provider adapter admin routes served by the owner', servedBy: 'platform' },
  { module: 'WebhooksInboxAdminModule', reason: 'inbound dead-letter inbox routes served by the owner', servedBy: 'platform' },
];
const names = (xs: unknown[]) => xs.map((x) => (x as { name: string }).name).sort();

beforeAll(() => { configureConsumerInputs(dir); useAppModule(AppModule); });
afterAll(() => { configureConsumerInputs(undefined); fs.rmSync(dir, { recursive: true, force: true }); });

describe('P12-31 admin split: compose and exclusion validation (declared view)', () => {
  it('with no exclusions every root is mounted and nothing changes (flags OFF)', () => {
    const sel = selectRoots('marketplace', undefined, undefined, []);
    expect(names(sel.active)).toEqual(['KeptMarketModule', 'PayLikeImporterModule', 'ProvidersAdminModule', 'ProvidersModule', 'WebhooksInboxAdminModule', 'WebhooksModule']);
    expect(sel.excluded).toEqual([]);
  });

  it('the declared view with both new names composes: validateExclusions accepts them and no mounted module imports them', () => {
    const sel = selectRoots('marketplace', undefined, undefined, ADMIN);
    expect(names(sel.excluded)).toEqual(['ProvidersAdminModule', 'WebhooksInboxAdminModule']);
    expect(names(sel.active)).toEqual(['KeptMarketModule', 'PayLikeImporterModule', 'ProvidersModule', 'WebhooksModule']);
    expect(excludedRootReferences(sel.active, sel.excluded)).toEqual([]);
    expect(() => createServiceModule('marketplace', [], undefined, ADMIN)).not.toThrow();
  });

  it('ProvidersModule and WebhooksModule (runtime providers, the importers PayLike/Records, the 5 public receivers) stay mounted when the admin modules are excluded', () => {
    const root = createServiceModule('marketplace', [], undefined, ADMIN);
    const imported = (Reflect.getMetadata('imports', root) as Function[]).map((m) => m.name);
    expect(imported).toEqual(expect.arrayContaining(['ProvidersModule', 'WebhooksModule', 'PayLikeImporterModule']));
    expect(imported).not.toContain('ProvidersAdminModule');
    expect(imported).not.toContain('WebhooksInboxAdminModule');
  });

  it('excluding the whole ProvidersModule or WebhooksModule is still refused: the admin modules and the importers import them (literal Option L stays unreachable)', () => {
    const whole: RootExclusion[] = [{ module: 'ProvidersModule', reason: 'x', servedBy: 'platform' }];
    expect(() => createServiceModule('marketplace', [], undefined, whole)).toThrow(/ProvidersModule is still imported by (PayLikeImporterModule|ProvidersAdminModule)/);
    const wh: RootExclusion[] = [{ module: 'WebhooksModule', reason: 'x', servedBy: 'platform' }];
    expect(() => createServiceModule('marketplace', [], undefined, wh)).toThrow(/WebhooksModule is still imported by WebhooksInboxAdminModule/);
  });

  it('a stale name is still refused (the validator is not weakened)', () => {
    expect(() => selectRoots('marketplace', undefined, undefined, [{ module: 'ProvidersAdminModuleX', reason: 'x', servedBy: 'platform' }])).toThrow(/names no AppModule root/);
  });
});
