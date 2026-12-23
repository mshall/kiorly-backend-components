import { Injectable } from '@nestjs/common';
import { defaultSecretResolver, loadChannelConfigDoc, providersFor, runtimeChannelEnv, type AnyChannel, type ChannelConfigDoc, type SecretResolver } from '../common/providers/channel-config-core/core-public';
import { badRequest, forbidden, notFound, unavailable, ApiError } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { providers } from '@kiorly/engines';
const { sanitizeAudit, eventHash, isWebhookCapable, ProviderRuntime, normalizeError, ProviderCallError, FAMILIES, familyOf } = providers;
type FamilyDef<P extends providers.ProviderPort = providers.ProviderPort> = providers.FamilyDef<P>; type InboundEvent = providers.InboundEvent; type HttpTransport = providers.HttpTransport; type StreamTransport = providers.StreamTransport;
type Mode = providers.Mode; type ProviderPort = providers.ProviderPort; type Stamped<T> = providers.Stamped<T>; type TenantCtx = providers.TenantCtx; type ProviderRuntime = providers.ProviderRuntime;
import { effectiveMode, familyEnabled, familyFlag, flipEnabled, prodFlipAllowed, RANK, resolveAdapter, type Resolved } from './providers.config';
type Extra = providers.Extra;
import { PrismaAuditSink, PrismaIdempotency, PrismaOtpStore, PrismaReplay } from './providers.stores';

type Env = Record<string, string | undefined>;
/** A port as callers see it: every method answers a Stamped result (value + provenance), is retried, breaker-protected, idempotent and audited. */
export type Guarded<P> = { [K in keyof P]: P[K] extends (i: infer I) => Promise<infer R> ? (i: I) => Promise<Stamped<R>> : P[K] };

const LEGACY_BRIDGED = [
  { family: 'payments', channel: 'payments', implementation: 'src/pay (PSP adapters: paymob, fawry, card, instapay, stripe, kiorly_pay; own breaker, ledger, reconciliation)' },
  { family: 'whatsapp', channel: 'whatsapp_messages', implementation: 'src/messaging (Meta Cloud API adapter; own retry, dead letter and delivery webhook)' },
  { family: 'email', channel: 'email', implementation: 'src/messaging (SES and SMTP adapters)' },
  { family: 'sms', channel: 'sms', implementation: 'src/messaging (aggregator and Twilio-style adapters)' },
] as const;

@Injectable()
export class ProvidersService {
  private env: Env = process.env;
  private secretsOverride: SecretResolver | null = null; private secrets: SecretResolver | null = null;
  private docOverride: ChannelConfigDoc | null | undefined;
  private transport?: HttpTransport; private stream?: StreamTransport; private clock?: () => number;
  private hostExtra: Extra = {};
  private runtime: ProviderRuntime; private readonly hooks = new Map<string, Array<(e: InboundEvent & { tenantId: string }) => void | Promise<void>>>();
  private runtimeOpts: ConstructorParameters<typeof ProviderRuntime>[0] extends infer D ? Partial<D> : never = {};

  constructor(private readonly prisma: PrismaService, private readonly audit: PrismaAuditSink, private readonly idem: PrismaIdempotency, private readonly replay: PrismaReplay, private readonly otp: PrismaOtpStore) {
    this.runtime = new ProviderRuntime({ audit, idem });
  }
  /** Test hook: inject transports, secrets, environment, document and runtime options (sleep, random, breaker). Nothing here is used in production wiring. */
  useDeps(d: { env?: Env; secrets?: SecretResolver; doc?: ChannelConfigDoc | null; transport?: HttpTransport; stream?: StreamTransport; now?: () => number; runtime?: Partial<ConstructorParameters<typeof ProviderRuntime>[0]> }) {
    if (d.env) this.env = d.env; if (d.secrets) this.secretsOverride = d.secrets; if ('doc' in d) this.docOverride = d.doc; this.transport = d.transport; this.stream = d.stream; this.clock = d.now;
    this.runtime = new ProviderRuntime({ audit: this.audit, idem: this.idem, now: d.now, ...(d.runtime ?? {}) });
  }
  /** The host application supplies what an adapter needs but configuration cannot: the SMS sender used by sms_otp, the SFTP/bucket reader used by camt053_sftp. */
  provideCollaborators(e: Pick<Extra, 'sendSms' | 'bankFiles'>) { this.hostExtra = { ...this.hostExtra, ...e }; }
  private res() { return this.secretsOverride ?? (this.secrets ??= defaultSecretResolver(this.env as never)); }
  private doc(): ChannelConfigDoc | null { if (this.docOverride !== undefined) return this.docOverride; try { return (loadChannelConfigDoc(this.env as never) as ChannelConfigDoc | undefined) ?? null; } catch { return null; } }
  private environment() { return (this.doc()?.environment ?? runtimeChannelEnv(this.env as never)); }
  private fam(name: string): FamilyDef<any> { const f = familyOf(name); if (!f) throw notFound('UNKNOWN_FAMILY', `family must be one of ${FAMILIES.map((x) => x.family).join(', ')}`); return f; }

  private async override(family: string): Promise<Mode | null> {
    const r = await this.prisma.providerModeOverride.findUnique({ where: { family_environment: { family, environment: this.environment() } } });
    return (r?.mode as Mode | undefined) ?? null;
  }
  async resolve(family: string): Promise<Resolved<ProviderPort>> {
    const f = this.fam(family);
    return resolveAdapter(f, { env: this.env, doc: this.doc(), secrets: this.res(), override: await this.override(family), transport: this.transport, stream: this.stream, now: this.clock, extra: { otpStore: this.otp, ...this.hostExtra } });
  }

  /** The port an engine calls. Refuses (FLAG_OFF) while the family flag is off; otherwise every method is guarded by the runtime. */
  async port<P extends ProviderPort>(family: string, ctx: TenantCtx): Promise<Guarded<P> & { provenance: { adapterId: string; mode: Mode } }> {
    if (!familyEnabled(family, this.env)) throw new ProviderCallError('FLAG_OFF');
    const f = this.fam(family); const r = await this.resolve(family); const rt = this.runtime;
    const proxy = new Proxy(r.adapter as object, {
      get: (t, prop: string) => {
        const v = (t as any)[prop];
        if (prop === 'provenance') return { adapterId: r.adapterId, mode: r.mode };
        if (typeof v !== 'function' || prop === 'parseWebhook') return v;
        return (input: { idempotencyKey?: string }) => rt.invoke({ meta: r.def.meta, mode: r.mode, environment: r.environment, ctx, operation: prop, idempotencyKey: input?.idempotencyKey, readOnly: f.readOnly.includes(prop), vendorRefOf: (x: any) => (typeof x?.ref === 'string' ? x.ref : typeof x?.providerRef === 'string' ? x.providerRef : undefined) }, (vk) => v.call(t, f.readOnly.includes(prop) || input === undefined ? input : { ...input, idempotencyKey: vk }));
      },
    });
    return proxy as never;
  }

  // ───────── ops ─────────
  async overview() {
    const doc = this.doc(); const env = this.environment();
    const healths = await this.prisma.providerHealth.findMany({ where: { environment: env } });
    const families = [];
    for (const f of FAMILIES) {
      const entry = doc?.channels?.[f.channel as AnyChannel]; const configured: Mode = entry?.mode ?? 'simulated'; const ov = await this.override(f.family); const mode = effectiveMode(configured, ov);
      const lastErr = await this.prisma.providerAudit.findFirst({ where: { family: f.family, outcome: { in: ['ERROR', 'CIRCUIT_OPEN', 'BAD_SIGNATURE'] } }, orderBy: { createdAt: 'desc' }, select: { errorCode: true, adapterId: true, createdAt: true, operation: true } });
      const active = mode === 'simulated' ? f.fixture.meta : (f.vendors[Object.keys(entry?.providers ?? {})[0] ?? entry?.order?.[0] ?? providersFor(f.channel as AnyChannel)[0]?.id] ?? f.fixture).meta;
      const h = healths.find((x) => x.family === f.family && x.adapterId === active.id);
      families.push({
        family: f.family, label: f.label, bridged: false, flag: { name: familyFlag(f.family), on: familyEnabled(f.family, this.env) },
        configuredMode: configured, overrideMode: ov, effectiveMode: mode, documentLoaded: !!doc,
        adapter: { id: active.id, label: active.label, kind: active.kind, fidelity: active.fidelity, verifiedAgainstRealProvider: false, basis: active.basis },
        availableAdapters: [{ id: f.fixture.meta.id, label: f.fixture.meta.label, kind: 'fixture', fidelity: 'FIXTURE_TESTED', modes: ['simulated'] }, ...Object.values(f.vendors).map((v) => ({ id: v.meta.id, label: v.meta.label, kind: v.meta.kind, fidelity: v.meta.fidelity, modes: ['sandbox', 'live'] }))],
        health: h ? { status: h.status, lastCheckAt: h.lastCheckAt, lastOkAt: h.lastOkAt, lastError: h.lastError } : { status: 'UNKNOWN', lastCheckAt: null, lastOkAt: null, lastError: null },
        lastError: lastErr ? { code: lastErr.errorCode, adapterId: lastErr.adapterId, operation: lastErr.operation, at: lastErr.createdAt } : null,
        breakers: Object.fromEntries(Object.entries(this.runtime.breakerStates()).filter(([k]) => k.includes(`|${f.family}|`))),
        provenanceNote: mode === 'live' ? 'LIVE results come from a vendor adapter that is FIXTURE_TESTED only: not verified against the real provider.' : mode === 'sandbox' ? 'SANDBOX: vendor test environment; never reported as live.' : 'SIMULATED: deterministic fixture; never reported as real.',
      });
    }
    const bridged = LEGACY_BRIDGED.map((b) => { const e = doc?.channels?.[b.channel]; return { family: b.family, label: `${b.family} (existing implementation)`, bridged: true, implementation: b.implementation, configuredMode: e?.mode ?? 'simulated', documentLoaded: !!doc, provider: e ? (e.order?.[0] ?? Object.keys(e.providers ?? {})[0] ?? null) : null, fidelity: 'FIXTURE_TESTED', note: 'Managed on /admin/channels; calls, retries and audit run in their own module.' }; });
    return { environment: env, flipEnabled: flipEnabled(this.env), prodFlipAllowed: prodFlipAllowed(this.env), fidelity: 'FIXTURE_TESTED', families, bridged };
  }

  async health(family: string, actor: string) {
    const f = this.fam(family); const r = await this.resolve(family);
    let res: { ok: boolean; code?: string }; let st: string;
    try { const s = await this.runtime.invoke({ meta: r.def.meta, mode: r.mode, environment: r.environment, ctx: { tenantId: 'ops', actor }, operation: 'health', readOnly: true }, () => r.adapter.health()); res = s.value; st = r.mode === 'simulated' ? 'SIMULATED' : res.ok ? 'UP' : 'DOWN'; }
    catch (e) { res = { ok: false, code: normalizeError(e).code }; st = 'DOWN'; }
    const now = new Date(this.clock?.() ?? Date.now()); const key = { family: f.family, adapterId: r.adapterId, environment: r.environment };
    await this.prisma.providerHealth.upsert({ where: { family_adapterId_environment: key }, create: { ...key, status: st, lastCheckAt: now, lastOkAt: res.ok ? now : null, lastError: res.ok ? null : res.code ?? 'ERROR' }, update: { status: st, lastCheckAt: now, ...(res.ok ? { lastOkAt: now, lastError: null } : { lastError: res.code ?? 'ERROR' }) } });
    return { family: f.family, adapterId: r.adapterId, mode: r.mode, provenance: r.mode === 'simulated' ? 'SIMULATED' : r.mode === 'sandbox' ? 'SANDBOX' : 'LIVE', status: st, ok: res.ok, code: res.code ?? null };
  }

  /** Ops test button: runs the family's harmless probe through the full runtime. Refused in live mode (health only) so a test can never touch real customers. */
  async test(family: string, actor: string) {
    const f = this.fam(family); const r = await this.resolve(family);
    if (r.mode === 'live') throw forbidden('TEST_NOT_ALLOWED_LIVE', 'The test probe never runs against a live provider; use the health check.');
    const g = await this.port(family, { tenantId: 'ops', actor }).catch((e) => { if (e instanceof ProviderCallError && e.code === 'FLAG_OFF') { throw unavailable('FLAG_OFF', `${familyFlag(family)} is off`); } throw e; });
    try { const out = await f.probe(g as never) as Stamped<unknown>; return { family: f.family, ok: true, provenance: out.provenance, adapterId: out.adapterId, mode: out.mode, realProviderVerified: false }; }
    catch (e) { const err = normalizeError(e); return { family: f.family, ok: false, code: err.code, mode: r.mode, adapterId: r.adapterId, realProviderVerified: false }; }
  }

  /** Guarded, audited mode flip. It can only LOWER what the per-environment document grants (the document, changed by a deploy, is what grants live); in prod it needs PROVIDERS_ALLOW_PROD_FLIP except the kill switch to simulated. */
  async flip(family: string, target: Mode, reason: string, actor: string) {
    const f = this.fam(family);
    if (!flipEnabled(this.env)) throw forbidden('FLIP_DISABLED', 'PROVIDERS_FLIP_ENABLED is off');
    if (!['simulated', 'sandbox', 'live'].includes(target)) throw badRequest('BAD_MODE', 'mode must be simulated, sandbox or live');
    if (!reason || reason.trim().length < 8 || reason.length > 300) throw badRequest('REASON_REQUIRED', 'a reason of at least 8 characters is required');
    const env = this.environment(); const configured: Mode = this.doc()?.channels?.[f.channel as AnyChannel]?.mode ?? 'simulated';
    if (env === 'prod' && target !== 'simulated' && !prodFlipAllowed(this.env)) throw forbidden('PROD_FLIP_DISABLED', 'Flips in prod are off (only the kill switch to simulated is allowed) unless PROVIDERS_ALLOW_PROD_FLIP is set');
    if (RANK[target] > RANK[configured]) throw badRequest('ABOVE_DOCUMENT', `the per-environment document allows at most ${configured}; change the document (and deploy) to grant more`);
    const before = await this.override(family);
    if (target === configured) await this.prisma.providerModeOverride.deleteMany({ where: { family, environment: env } });
    else await this.prisma.providerModeOverride.upsert({ where: { family_environment: { family, environment: env } }, create: { family, environment: env, mode: target, setBy: actor, reason: reason.trim() }, update: { mode: target, setBy: actor, reason: reason.trim() } });
    await this.prisma.auditLog.create({ data: { actor, action: 'provider.mode_flip', resource: 'provider_family', resourceId: family, metadata: { environment: env, from: before ?? configured, to: target, configured, reasonLength: reason.trim().length } } });
    return { family, environment: env, configuredMode: configured, effectiveMode: target };
  }

  // ───────── inbound webhooks ─────────
  onWebhook(family: string, fn: (e: InboundEvent & { tenantId: string }) => void | Promise<void>) { const a = this.hooks.get(family) ?? []; a.push(fn); this.hooks.set(family, a); }
  async receiveWebhook(family: string, adapterId: string, rawBody: string, headers: Record<string, unknown>) {
    const f = this.fam(family);
    if (!familyEnabled(family, this.env)) throw unavailable('FLAG_OFF', `${familyFlag(family)} is off`);
    const r = await this.resolve(family);
    if (r.adapterId !== adapterId || !isWebhookCapable(r.adapter)) throw notFound('NO_SUCH_WEBHOOK', 'no webhook for this adapter in this mode');
    const base = { direction: 'INBOUND' as const, family: f.family, adapterId, mode: r.mode, provenance: r.mode === 'live' ? 'LIVE' as const : r.mode === 'sandbox' ? 'SANDBOX' as const : 'SIMULATED' as const, operation: 'webhook', tenantId: 'unknown' };
    let ev: InboundEvent;
    try { ev = r.adapter.parseWebhook(rawBody, headers); }
    catch (e) { await this.audit.record({ ...base, outcome: 'BAD_SIGNATURE', errorCode: normalizeError(e).code }); throw new ApiError(401, 'BAD_SIGNATURE', 'signature or timestamp invalid'); }
    const tenantId = ev.tenantId ?? 'unknown';
    if (!(await this.replay.firstSeen({ family: f.family, adapterId, eventHash: eventHash(ev.eventId), tenantId }))) { await this.audit.record({ ...base, tenantId, outcome: 'REPLAY', errorCode: 'REPLAY' }); return { accepted: false, replay: true }; }
    await this.audit.record({ ...base, tenantId, outcome: 'OK', vendorRef: ev.ref });
    for (const h of this.hooks.get(f.family) ?? []) await h({ ...ev, tenantId });
    return { accepted: true, replay: false, type: sanitizeAudit({ ...base, tenantId, outcome: 'OK', operation: ev.type.slice(0, 60) }).operation };
  }
}
