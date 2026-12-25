import { createHash } from 'node:crypto';
import { createMemoryRateLimiter } from '../share-token/share-token-public';
import { createFakeIssuerAdapter, type FakeAdapterOptions, type FakeIssuerAdapter } from './fake-adapter';
import { createMemoryWalletStore } from './memory-store';
import { createWalletIssuanceService, type WalletIssuanceConfig } from './service';
import type { AuditSink, CreatePassInput, WalletActor, WalletAuditEvent, WalletAuthorizer } from './types';

export const PEPPER = 'p'.repeat(40);
/** Deterministic, never-repeating bytes (test only). */
export function counterRandom(): (n: number) => Buffer { let c = 0; return (n) => createHash('sha256').update(`rb${++c}`).digest().subarray(0, n); }
export const patient = (subject = 'sub_1', tenant = 'ten_a'): WalletActor => ({ tenantId: tenant, actorId: `act_${createHash('sha256').update(subject).digest('hex').slice(0, 8)}`, role: 'PATIENT', subjectRef: subject, consent: true, stepUp: true });
export const staff = (tenant = 'ten_a', id = 'staff_1', extra: Partial<WalletActor> = {}): WalletActor => ({ tenantId: tenant, actorId: id, role: 'STAFF', consent: true, stepUp: true, ...extra });

export function harness(over: Partial<WalletIssuanceConfig> & { adapterOpts?: FakeAdapterOptions; adapter?: FakeIssuerAdapter } = {}) {
  let t = Date.UTC(2027, 0, 1, 12, 0, 0);
  const clock = { now: () => t, advance: (ms: number) => { t += ms; } };
  const store = createMemoryWalletStore();
  const adapter = over.adapter ?? createFakeIssuerAdapter(over.adapterOpts);
  const sinkEvents: WalletAuditEvent[] = [];
  const sink: AuditSink = { record: async (e) => { sinkEvents.push(e); } };
  const authorizer: WalletAuthorizer = { canIssue: async () => true };
  const limiter = createMemoryRateLimiter(clock.now);
  const svc = createWalletIssuanceService({ store, adapters: [adapter], authorizer, limiter, pepper: PEPPER, audit: sink, now: clock.now, randomBytes: counterRandom(), ...over });
  const input = (o: Partial<CreatePassInput> = {}): CreatePassInput => ({ actor: patient(), idempotencyKey: 'idem_1', subjectRef: 'sub_1', templateId: 'membership', provider: 'fake', region: 'EG', deviceClass: 'ios', ...o });
  return { svc, store, adapter, clock, sinkEvents, input, limiter };
}
export type Harness = ReturnType<typeof harness>;
/** Drives a pass to a target step through the public API. */
export async function drive(h: Harness, upTo: 'create' | 'authorize' | 'sign' | 'distribute' | 'install' | 'active', o: Partial<CreatePassInput> = {}) {
  const inp = h.input(o); const actor = inp.actor;
  const created = await h.svc.create(inp); if (upTo === 'create') return { pass: created, actor };
  let pass = await h.svc.authorize(created.passId, actor); if (upTo === 'authorize') return { pass, actor };
  const signed = await h.svc.sign(pass.passId, actor); if (signed.kind !== 'wallet') throw new Error(`expected wallet, got ${signed.kind}`);
  pass = signed.pass; if (upTo === 'sign') return { pass, actor, token: signed.distributionToken };
  const dist = await h.svc.consumeDistribution(signed.distributionToken, { tenantId: actor.tenantId, subjectRef: inp.subjectRef, deviceClass: inp.deviceClass });
  pass = dist.pass; if (upTo === 'distribute') return { pass, actor, token: signed.distributionToken, artifact: dist.artifact };
  pass = await h.svc.reportInstall(pass.passId, actor); if (upTo === 'install') return { pass, actor };
  pass = await h.svc.confirmActive(pass.passId, staff(actor.tenantId, 'sys', { role: 'SYSTEM' }));
  return { pass, actor };
}
