import { Injectable } from '@nestjs/common';
import { providerEnv, providerProblems } from '../common/providers/env';
import { providerStatus } from '../common/providers/startup';
import { enabledPsps, vendorPspProblems, PSP_VENDOR_MODE } from '../common/providers/problems';
import { signedWebhookHeaders, verifyWebhookBody } from '../common/providers/webhook';
import { MessagingOpsService, testAllowlist, testModeOn } from '../messaging/messaging-public';
import { runtimeChannelEnv, validateChannelConfig, orderOf, founderValues, type ChannelConfigDoc } from './channel-config';
import { defaultSecretResolver, loadChannelConfigDoc } from './boot';
import { goLiveChecklist, type ChecklistState, type SecretState } from './checklists';
import { DeadLetterService } from './dead-letter.service';
import { CHANNELS, providerSpec, providersFor, type Channel } from './provider-catalog';
import type { SecretResolver } from './secret-ref';

type Env = Record<string, string | undefined>;
const KIND: Record<Channel, 'PAYMENT' | 'WHATSAPP' | 'EMAIL' | 'SMS'> = { payments: 'PAYMENT', whatsapp_messages: 'WHATSAPP', whatsapp_bot: 'WHATSAPP', email: 'EMAIL', sms: 'SMS' };
const MSG: Partial<Record<Channel, 'WHATSAPP' | 'EMAIL' | 'SMS'>> = { whatsapp_messages: 'WHATSAPP', whatsapp_bot: 'WHATSAPP', email: 'EMAIL', sms: 'SMS' };

/** Ops view of the five channels: configured mode, provider, config problems, secret presence (never values), runtime status, checklist, dead letters. Reads only; the one action is the safe test. */
@Injectable()
export class ChannelConfigService {
  private resolver: SecretResolver | null = null;
  constructor(private readonly ops: MessagingOpsService, private readonly dead: DeadLetterService) {}
  private res(env: Env) { return (this.resolver ??= defaultSecretResolver(env as never)); }
  /** Test hook. */
  useResolver(r: SecretResolver | null) { this.resolver = r; }

  catalogue() {
    return CHANNELS.map((c) => ({ channel: c, providers: providersFor(c).map((p) => ({ id: p.id, label: p.label, modes: p.modes, needsHuman: p.needsHuman, note: p.note ?? null, webhook: p.webhook ?? null, founderValues: founderValues(c, p.id) })) }));
  }

  private runtime(channel: Channel, env: Env): { mode: 'mock' | 'real' | null; problems: string[] } {
    const kind = KIND[channel]; const st = providerStatus(env).find((s) => s.provider === kind.toLowerCase());
    const problems = kind === 'PAYMENT' ? (providerEnv('PAYMENT', env).mode === 'real' ? (PSP_VENDOR_MODE(env) ? vendorPspProblems(env) : providerProblems('PAYMENT', env)) : []) : providerProblems(kind, env);
    return { mode: st?.mode ?? null, problems };
  }

  async overview(env: Env = process.env) {
    const doc = loadChannelConfigDoc(env);
    const report = doc === undefined ? null : validateChannelConfig(doc, env);
    const d = (doc ?? null) as ChannelConfigDoc | null;
    const dead = await this.dead.counts().catch(() => []);
    const channels = [];
    for (const channel of CHANNELS) {
      const e = d?.channels?.[channel]; const ids = e ? orderOf(e, channel) : [];
      const provider = ids[0] ?? null; const spec = provider ? providerSpec(channel, provider) : undefined;
      const rt = this.runtime(channel, env);
      const secrets: Record<string, SecretState> = {};
      if (e && spec) for (const fs of spec.fields.filter((x) => x.secret)) { const ref = e.providers?.[spec.id]?.[fs.key]; secrets[fs.key] = ref ? (await this.res(env).describe(ref)).state : 'NOT_SET'; }
      const mode = e?.mode ?? (rt.mode === 'real' ? 'live' : 'simulated');
      const st: ChecklistState = { mode, configProblems: report?.problems.filter((p) => p.startsWith(`channels.${channel}`)) ?? [], secrets, runtimeProblems: rt.problems, runtimeMode: rt.mode };
      const kind = MSG[channel];
      channels.push({
        channel, configured: !!e, mode, configuredProvider: provider, providers: providersFor(channel).map((p) => p.id), runtimeMode: rt.mode, runtimeProblems: rt.problems,
        testMode: kind ? { on: testModeOn(kind, env), allowlistSize: testAllowlist(kind, env).length } : { on: mode === 'sandbox', allowlistSize: 0 },
        secrets, configProblems: st.configProblems,
        deadLetter: dead.filter((x) => x.channel === (kind ?? '')).reduce<Record<string, number>>((a, x) => ({ ...a, [x.status]: x.count }), {}),
        checklist: provider ? goLiveChecklist(channel, provider, st) : [],
      });
    }
    return { environment: d?.environment ?? runtimeChannelEnv(env), documentLoaded: doc !== undefined, problems: report?.problems ?? [], warnings: report?.warnings ?? [], channels };
  }

  /** Validate a proposed document without storing or applying it (names only). */
  validate(doc: unknown, env: Env = process.env) { return validateChannelConfig(doc, env); }
  checklist(channel: Channel, provider: string) { return goLiveChecklist(channel, provider, { mode: 'simulated', configProblems: [], secrets: {}, runtimeProblems: [], runtimeMode: null }); }

  /**
   * Safe test. Messaging channels: the existing allow-listed test send (mock mode: dev inbox only). Payments: a LOCAL signature round trip with the configured webhook secret scheme
   * (no vendor call, no payment created). Never accepts a recipient outside the allow-list, never prints a secret.
   */
  async test(channel: Channel, to: string | undefined, actor: string, env: Env = process.env) {
    if (channel === 'payments') {
      const e = providerEnv('PAYMENT', env); const secret = e.webhookSecret || 'selftest-secret-0123456789';
      const body = JSON.stringify({ id: 'selftest', type: 'payment.captured' }); const h = signedWebhookHeaders(secret, body);
      const ok = verifyWebhookBody({ secret, rawBody: body, headers: h }) && !verifyWebhookBody({ secret, rawBody: `${body} `, headers: h });
      return { channel, kind: 'signature-self-test', ok, mode: e.mode, enabledPsps: PSP_VENDOR_MODE(env) ? enabledPsps(env) : [], vendorCalled: false, note: 'No vendor call and no payment: the gateway-style signature scheme round-trips and a tampered body is rejected. Run a sandbox payment from the checklist for the vendor side.' };
    }
    if (!to) return { channel, ok: false, error: 'RECIPIENT_REQUIRED' };
    const r = await this.ops.testSend(MSG[channel]!, to, actor);
    return { channel, ...r };
  }
}
