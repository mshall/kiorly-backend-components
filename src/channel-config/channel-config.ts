import { ALL_CHANNELS, CHANNELS, CHANNEL_MODES, ENVIRONMENTS, providerSpec, providersFor, type AnyChannel, type Channel, type ChannelEnvironment, type ChannelMode, type FieldSpec } from './provider-catalog';
import { looksLikeSecretValue, parseSecretRef, SecretResolver, SecretResolutionError } from './secret-ref';
import { COMMS_PURPOSES } from '@kiorly/contracts';

/**
 * Per-environment channel configuration (one JSON document per environment, loaded from CHANNEL_CONFIG_FILE or CHANNEL_CONFIG_JSON), validated at boot and FAIL CLOSED:
 * any problem aborts startup and lists paths only (never a value). The document holds modes, provider choices, plain settings and secret REFERENCES, nothing else.
 *
 *   { "version": 1, "environment": "staging",
 *     "channels": {
 *       "payments": { "mode": "sandbox", "order": ["stripe"], "providers": { "stripe": { "secretKey": "aws-sm:/kiorex/staging/stripe-secret-key", "webhookSecret": "aws-sm:/kiorex/staging/stripe-webhook-secret", "publicBaseUrl": "https://api.example.org" } } },
 *       "email":    { "mode": "simulated", "order": ["ses"] } } }
 *
 * Environment policy: dev and test: simulated or sandbox; staging: simulated or sandbox (a real vendor is rehearsed with test credentials, never live); prod: live (simulated = warning, sandbox refused).
 * Switching a channel from simulated to a real provider is therefore editing `mode` and the provider block, nothing else; the founder-supplied values are the secret references' targets.
 */
export interface ProviderValues { [key: string]: string }
/** Rate card line for cost per message (ADR-101 hub extras): minor units of `currency`; perUnitMinor is per billable unit (SMS segment), perMessageMinor per message. */
export interface ProviderRate { currency: string; perMessageMinor?: number; perUnitMinor?: number }
export interface ChannelEntry {
  mode: ChannelMode; order?: string[]; providers?: Record<string, ProviderValues>;
  /** Messaging channels only: provider order per message purpose (contracts COMMS_PURPOSES), applied to the channel's failover chain; providers not listed keep their place after the listed ones. */
  purposeOrder?: Record<string, string[]>;
  /** Messaging channels only: rate card per provider id, or `default` for any provider without a line (also simulated sends). */
  rates?: Record<string, ProviderRate>;
}
/** Channels of the document that carry the hub's per-purpose order and rate card. */
export const COMMS_DOC_CHANNELS = ['whatsapp_messages', 'email', 'sms'] as const;
export interface ChannelConfigDoc { version: 1; environment: ChannelEnvironment; channels: Partial<Record<AnyChannel, ChannelEntry>> }
type Env = Record<string, string | undefined>;

export class ChannelConfigError extends Error {
  constructor(public readonly problems: string[]) { super(`Channel configuration invalid: ${problems.join('; ')}`); this.name = 'ChannelConfigError'; }
}

/** The environment this process runs as: CHANNEL_ENV (dev|test|staging|prod), else NODE_ENV production = prod, test = test, anything else = dev. */
export function runtimeChannelEnv(env: Env = process.env): ChannelEnvironment {
  const v = (env.CHANNEL_ENV ?? '').trim().toLowerCase();
  if ((ENVIRONMENTS as readonly string[]).includes(v)) return v as ChannelEnvironment;
  return env.NODE_ENV === 'production' ? 'prod' : env.NODE_ENV === 'test' ? 'test' : 'dev';
}

const ALLOWED_MODES: Record<ChannelEnvironment, ChannelMode[]> = { dev: ['simulated', 'sandbox'], test: ['simulated', 'sandbox'], staging: ['simulated', 'sandbox'], prod: ['simulated', 'live'] };
const RANK: Record<ChannelMode, number> = { simulated: 0, sandbox: 1, live: 2 };
export const orderOf = (c: ChannelEntry | undefined, channel: AnyChannel): string[] => (c?.order?.length ? c.order : c?.providers ? Object.keys(c.providers).slice(0, 1) : [providersFor(channel)[0]?.id].filter(Boolean));

const fieldRequired = (fs: FieldSpec, mode: ChannelMode) => mode !== 'simulated' && fs.required && (fs.requiredIn ? fs.requiredIn.includes(mode) : true);

export interface ChannelConfigReport { problems: string[]; warnings: string[] }

export function validateChannelConfig(doc: unknown, env: Env = process.env): ChannelConfigReport {
  const problems: string[] = []; const warnings: string[] = [];
  const P = (path: string, msg: string) => problems.push(`${path}: ${msg}`);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return { problems: ['config: must be a JSON object'], warnings };
  const d = doc as Record<string, any>;
  for (const k of Object.keys(d)) if (!['version', 'environment', 'channels', '_note'].includes(k)) P(k, 'unknown top-level key');
  if (d.version !== 1) P('version', 'must be 1');
  if (!ENVIRONMENTS.includes(d.environment)) P('environment', `must be one of ${ENVIRONMENTS.join(', ')}`);
  else if (d.environment !== runtimeChannelEnv(env)) P('environment', `the document is for "${d.environment}" but this process runs as "${runtimeChannelEnv(env)}" (set CHANNEL_ENV or load the right file)`);
  const environment: ChannelEnvironment = ENVIRONMENTS.includes(d.environment) ? d.environment : runtimeChannelEnv(env);
  if (!d.channels || typeof d.channels !== 'object' || Array.isArray(d.channels)) { P('channels', 'must be an object'); return { problems, warnings }; }
  for (const k of Object.keys(d.channels)) if (!(ALL_CHANNELS as readonly string[]).includes(k)) P(`channels.${k}`, `unknown channel (known: ${ALL_CHANNELS.join(', ')})`);
  const modeOf: Partial<Record<AnyChannel, ChannelMode>> = {};
  for (const channel of ALL_CHANNELS) {
    const legacy = (CHANNELS as readonly string[]).includes(channel);
    const e = d.channels[channel] as ChannelEntry | undefined; const base = `channels.${channel}`;
    if (e === undefined) { if (legacy) warnings.push(`${base}: not configured (the process env contract applies; the channel stays as it is today)`); continue; }
    if (!e || typeof e !== 'object' || Array.isArray(e)) { P(base, 'must be an object'); continue; }
    for (const k of Object.keys(e)) if (!['mode', 'order', 'providers', 'purposeOrder', 'rates', '_note'].includes(k)) P(`${base}.${k}`, 'unknown key');
    validateCommsExtras(channel, e, base, P);
    if (!(CHANNEL_MODES as readonly string[]).includes(e.mode)) { P(`${base}.mode`, `must be one of ${CHANNEL_MODES.join(', ')}`); continue; }
    modeOf[channel] = e.mode;
    if (!ALLOWED_MODES[environment].includes(e.mode)) P(`${base}.mode`, e.mode === 'live' ? `live is only allowed in prod (this is ${environment}): rehearse with sandbox` : `sandbox is not allowed in prod: prod runs live or (before launch) simulated`);
    if (environment === 'prod' && e.mode === 'simulated') warnings.push(`${base}.mode: simulated in prod: no real delivery / payments for this channel`);
    const order = orderOf(e, channel);
    if (e.order !== undefined && (!Array.isArray(e.order) || !e.order.every((x) => typeof x === 'string'))) { P(`${base}.order`, 'must be an array of provider ids'); continue; }
    if (new Set(order).size !== order.length) P(`${base}.order`, 'duplicate provider');
    if (legacy && channel !== 'payments' && order.length > 1) P(`${base}.order`, 'one primary provider here; extra failover providers are set in the MESSAGING_CHANNELS configuration (maker-checker)');
    const known = providersFor(channel).map((p) => p.id);
    for (const id of order) {
      const spec = providerSpec(channel, id); const pb = `${base}.providers.${id}`;
      if (!spec) { P(`${base}.order`, `unknown provider "${String(id).slice(0, 40)}" (known: ${known.join(', ')})`); continue; }
      if (!spec.modes.includes(e.mode)) P(`${base}.mode`, `${id} does not offer ${e.mode} (it offers ${spec.modes.join(', ')})`);
      const vals = (e.providers?.[id] ?? {}) as Record<string, unknown>;
      if (vals && typeof vals !== 'object') { P(pb, 'must be an object'); continue; }
      const fieldKeys = new Set(spec.fields.map((x) => x.key));
      for (const k of Object.keys(vals)) if (!fieldKeys.has(k)) P(`${pb}.${k}`, 'unknown field');
      for (const fs of spec.fields) {
        const v = vals[fs.key]; const fp = `${pb}.${fs.key}`;
        if (v === undefined || v === '') { if (fieldRequired(fs, e.mode)) P(fp, `required in ${e.mode} mode${fs.secret ? ' (a secret reference)' : ''}`); continue; }
        if (typeof v !== 'string') { P(fp, 'must be a string'); continue; }
        if (fs.secret) { if (!parseSecretRef(v)) P(fp, 'must be a secret REFERENCE (aws-sm:/product/env/purpose, huawei-csms:/product/env/purpose or env:NAME), never the value'); continue; }
        if (looksLikeSecretValue(v)) { P(fp, 'looks like a credential value: secrets are only stored as references'); continue; }
        if (fs.pattern && !fs.pattern.test(v)) P(fp, `invalid format${fs.patternHint ? ` (${fs.patternHint})` : ''}`);
      }
      if (channel === 'payments' && id === 'stripe' && String(vals.allowLive) === 'true') warnings.push(`${pb}.allowLive: Stripe live keys would be accepted (founder decision)`);
    }
    for (const k of Object.keys(e.providers ?? {})) if (!order.includes(k)) P(`${base}.providers.${k}`, 'not listed in order');
  }
  // cross-channel: the bot rides on the WhatsApp messages credentials
  const bot = modeOf.whatsapp_bot; const wa = modeOf.whatsapp_messages;
  if (bot && bot !== 'simulated') {
    if (!wa || RANK[wa] < RANK[bot]) P('channels.whatsapp_bot.mode', `the bot shares the WhatsApp number and token: whatsapp_messages must be configured at ${bot} or higher`);
  }
  return { problems, warnings };
}

export interface HydrateResult { env: Record<string, string>; messagingConfigPatch: Record<string, Record<string, string>>; unresolved: string[]; modes: Partial<Record<Channel, ChannelMode>> }

/** Turns a VALID document into the environment variables the existing adapters read (resolving secret references), plus the MESSAGING_CHANNELS fields that belong to the maker-checker config. */
export async function hydrateChannelConfig(doc: ChannelConfigDoc, resolver: SecretResolver): Promise<HydrateResult> {
  const env: Record<string, string> = {}; const patch: Record<string, Record<string, string>> = {}; const unresolved: string[] = []; const modes: Partial<Record<Channel, ChannelMode>> = {};
  for (const channel of CHANNELS) {
    const e = doc.channels[channel]; if (!e) continue;
    modes[channel] = e.mode;
    const order = orderOf(e, channel); const primary = providerSpec(channel, order[0]); if (!primary) continue;
    Object.assign(env, primary.envBase(e.mode));
    if (channel === 'payments' && e.mode !== 'simulated') env.PAYMENT_ENABLED_PSPS = order.join(',');
    if (e.mode === 'simulated') continue;
    for (const id of order) {
      const spec = providerSpec(channel, id); if (!spec) continue;
      for (const fs of spec.fields) {
        const raw = e.providers?.[id]?.[fs.key]; if (raw === undefined || raw === '') continue;
        let value = raw;
        if (fs.secret) { try { value = await resolver.resolve(raw); } catch (err) { unresolved.push(`channels.${channel}.providers.${id}.${fs.key} (${(err as SecretResolutionError).code ?? 'ERROR'})`); continue; } }
        if (fs.target === 'messaging-config') { (patch[channel] ??= {})[fs.key] = value; continue; }
        if (fs.env) env[fs.env] = value;
      }
    }
  }
  return { env, messagingConfigPatch: patch, unresolved, modes };
}

/** Names of the variables and the secret references a document would need, by channel and provider: the founder-values list (no values anywhere). */
export function founderValues(channel: Channel, providerId: string): Array<{ key: string; kind: 'secret-reference' | 'setting'; required: string; needed: string; secretPurpose?: string }> {
  const spec = providerSpec(channel, providerId); if (!spec) return [];
  return spec.fields.map((fs) => ({ key: fs.key, kind: fs.secret ? 'secret-reference' as const : 'setting' as const, required: fs.required ? (fs.requiredIn ? `required in ${fs.requiredIn.join(' / ')}` : 'required') : 'optional', needed: fs.founder, ...(fs.purpose ? { secretPurpose: fs.purpose } : {}) }));
}

/** purposeOrder and rates (ADR-101 hub extras): only on the messaging channels, known purposes and providers, whole non-negative minor amounts, ISO currency. */
function validateCommsExtras(channel: AnyChannel, e: ChannelEntry, base: string, P: (path: string, msg: string) => void) {
  if (e.purposeOrder === undefined && e.rates === undefined) return;
  if (!(COMMS_DOC_CHANNELS as readonly string[]).includes(channel)) { P(base, `purposeOrder and rates are only allowed on ${COMMS_DOC_CHANNELS.join(', ')}`); return; }
  const known = new Set(providersFor(channel).map((p) => p.id));
  const purposes = new Set<string>(COMMS_PURPOSES.map((p) => p.code));
  if (e.purposeOrder !== undefined) {
    if (!e.purposeOrder || typeof e.purposeOrder !== 'object' || Array.isArray(e.purposeOrder)) P(`${base}.purposeOrder`, 'must be an object of purpose -> provider ids');
    else for (const [purpose, ids] of Object.entries(e.purposeOrder)) {
      const pp = `${base}.purposeOrder.${purpose}`;
      if (!purposes.has(purpose)) { P(pp, 'unknown purpose (contracts COMMS_PURPOSES)'); continue; }
      if (!Array.isArray(ids) || !ids.length || !ids.every((x) => typeof x === 'string')) { P(pp, 'must be a non-empty array of provider ids'); continue; }
      if (new Set(ids).size !== ids.length) P(pp, 'duplicate provider');
      for (const id of ids) if (!known.has(id)) P(pp, `unknown provider "${String(id).slice(0, 40)}" (known: ${[...known].join(', ')})`);
    }
  }
  if (e.rates !== undefined) {
    if (!e.rates || typeof e.rates !== 'object' || Array.isArray(e.rates)) { P(`${base}.rates`, 'must be an object of provider id -> rate'); return; }
    for (const [id, r] of Object.entries(e.rates)) {
      const rp = `${base}.rates.${id}`;
      if (id !== 'default' && !known.has(id)) { P(rp, `unknown provider (known: ${[...known].join(', ')}, or default)`); continue; }
      if (!r || typeof r !== 'object') { P(rp, 'must be an object'); continue; }
      for (const k of Object.keys(r)) if (!['currency', 'perMessageMinor', 'perUnitMinor'].includes(k)) P(`${rp}.${k}`, 'unknown key');
      if (!/^[A-Z]{3}$/.test(String(r.currency))) P(`${rp}.currency`, 'must be an ISO 4217 code such as EGP');
      for (const k of ['perMessageMinor', 'perUnitMinor'] as const) { const v = r[k]; if (v !== undefined && !(Number.isInteger(v) && v >= 0 && v <= 10_000_000)) P(`${rp}.${k}`, 'must be a whole number of minor units between 0 and 10000000'); }
      if (r.perMessageMinor === undefined && r.perUnitMinor === undefined) P(rp, 'needs perMessageMinor or perUnitMinor');
    }
  }
}
