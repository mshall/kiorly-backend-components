import { randomUUID } from 'node:crypto';
import type { ProductAdapter } from '../adapter';
import { PassportSdkClient, type Transport } from '../client';
import type { AuthenticatedSession, PolicyPort } from '../context';
import { defaultPolicy } from '../context';
import { PassportSdkError } from '../errors';
import type { WebhookEnvelope } from '../events';
import { PassportSdkServer, type AuditRecord, type EventPublisher } from '../server';
import { signWebhook } from '../webhooks';
import { SANDBOX_ORGS } from '../adopters/local-memory';
import { SandboxPassportPort } from './passport-port';
import { seedSandbox } from '../adopters/products';
import { CONTRACT_VERSION } from '../version';

export const SANDBOX_WEBHOOK_SECRET = 'sandbox-only-webhook-secret-not-a-credential';
export const SESSIONS: Record<string, AuthenticatedSession> = {
  reception: { actorId: 'staff_reception_1', orgRef: SANDBOX_ORGS.A, branchRef: 'br_1', persona: 'RECEPTION', sessionId: 'ses_r1' },
  cashier: { actorId: 'staff_cashier_1', orgRef: SANDBOX_ORGS.A, branchRef: 'br_1', persona: 'CASHIER', sessionId: 'ses_c1' },
  clinician: { actorId: 'staff_clin_1', orgRef: SANDBOX_ORGS.A, branchRef: 'br_1', persona: 'CLINICIAN', sessionId: 'ses_d1' },
  technician: { actorId: 'staff_tech_1', orgRef: SANDBOX_ORGS.A, branchRef: 'br_1', persona: 'TECHNICIAN', sessionId: 'ses_t1' },
  manager: { actorId: 'staff_mgr_1', orgRef: SANDBOX_ORGS.A, branchRef: 'br_1', persona: 'BRANCH_MANAGER', sessionId: 'ses_m1' },
  manager2: { actorId: 'staff_mgr_2', orgRef: SANDBOX_ORGS.A, branchRef: 'br_1', persona: 'BRANCH_MANAGER', sessionId: 'ses_m2' },
  otherOrgReception: { actorId: 'staff_reception_9', orgRef: SANDBOX_ORGS.B, branchRef: 'br_9', persona: 'RECEPTION', sessionId: 'ses_r9' },
};
export interface Harness { adapter: ProductAdapter; pp: SandboxPassportPort; server: PassportSdkServer; audit: AuditRecord[]; events: WebhookEnvelope[]; deliveries: { header: string; rawBody: string }[]; clientAs(session: keyof typeof SESSIONS, o?: { fail?: () => boolean }): PassportSdkClient; transportAs(session: keyof typeof SESSIONS | null): Transport; clock: { now: number }; local: unknown }

export function consentPolicy(pp: SandboxPassportPort, base: PolicyPort = defaultPolicy): PolicyPort {
  return {
    personaAllowed: (c, o) => base.personaAllowed(c, o),
    consent: (ctx, op, subjectRef, input) => {
      if (op === 'launchPortal') return pp.linkFor(ctx.orgRef, subjectRef) ? 'ALLOW' : 'NOT_FOUND';
      if (op === 'releaseDocument' && input.recipient === 'PATIENT') return pp.linkFor(ctx.orgRef, subjectRef) ? 'ALLOW' : 'NOT_FOUND';
      return 'ALLOW'; // consent for third-party recipients is evaluated per document kind inside the handler
    },
  };
}
/** Wires a product adapter into the SDK server with a deterministic clock, sandbox Passport side, audit capture and signed webhook capture. */
export function createHarness(make: (pp: SandboxPassportPort) => { adapter: ProductAdapter; local: unknown }, o: { seed?: boolean } = {}): Harness {
  const clock = { now: Date.UTC(2026, 11, 18, 9, 0, 0) };
  const pp = new SandboxPassportPort(() => clock.now);
  if (o.seed !== false) seedSandbox(pp);
  const { adapter, local } = make(pp);
  const audit: AuditRecord[] = []; const events: WebhookEnvelope[] = []; const deliveries: { header: string; rawBody: string }[] = [];
  const publisher: EventPublisher = { emit: (e) => {
    const env: WebhookEnvelope = { id: `evt_${randomUUID().replace(/-/g, '')}`, type: e.type, schemaVersion: '1', createdAt: new Date(clock.now).toISOString(), correlationId: e.correlationId, data: e.data };
    const rawBody = JSON.stringify(env); events.push(env); deliveries.push({ rawBody, header: signWebhook(SANDBOX_WEBHOOK_SECRET, rawBody, clock.now) });
  } };
  const server = new PassportSdkServer({ adapter, policy: consentPolicy(pp), audit: { record: (r) => audit.push(r) }, events: publisher, now: () => clock.now });
  const transportAs = (who: keyof typeof SESSIONS | null): Transport => async (r) => {
    try {
      const body = (r.method === 'GET' ? r.query : (r.body as Record<string, unknown> | undefined)) ?? {};
      const out = await server.handle({ op: r.op, contractVersion: r.headers['x-kiorly-contract'], idempotencyKey: r.headers['idempotency-key'], session: who ? SESSIONS[who] : null, body });
      return { status: r.method === 'POST' && r.op !== 'lookupPatient' ? 201 : 200, body: out };
    } catch (e) {
      const err = e instanceof PassportSdkError ? e : new PassportSdkError('INTERNAL');
      return { status: err.status, body: err.toBody() };
    }
  };
  return { adapter, pp, server, audit, events, deliveries, clock, local, transportAs, clientAs: (who, opt) => new PassportSdkClient({ transport: opt?.fail ? async (r) => { if (opt.fail!()) throw new Error('network'); return transportAs(who)(r); } : transportAs(who), sleep: async () => undefined, rand: () => 0.5 }) };
}
export { CONTRACT_VERSION };
