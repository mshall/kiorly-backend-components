import { orderOf, providerSpec, runtimeChannelEnv, type AnyChannel, type ChannelConfigDoc, type ChannelEntry, type SecretResolver } from '../common/providers/channel-config-core/core-public';
import { providers } from '@kiorly/engines';
type AdapterDef<P extends providers.ProviderPort = providers.ProviderPort> = providers.AdapterDef<P>; type Extra = providers.Extra; type FamilyDef<P extends providers.ProviderPort = providers.ProviderPort> = providers.FamilyDef<P>;
import { nodeHttp2, type Http2Request } from '../common/providers/vendors/apns';
import { fetchTransport, tcpTransport } from './transports';
const { ProviderCallError } = providers;
type HttpTransport = providers.HttpTransport; type StreamTransport = providers.StreamTransport; type Environment = providers.Environment; type Mode = providers.Mode; type ProviderPort = providers.ProviderPort;

type Env = Record<string, string | undefined>;
const on = (v: string | undefined) => ['1', 'true', 'on'].includes((v ?? '').trim().toLowerCase());
export const RANK: Record<Mode, number> = { simulated: 0, sandbox: 1, live: 2 };

/** Flags (environment variables, default OFF). PROVIDERS_<FAMILY>_ENABLED turns a family on for callers; PROVIDERS_FLIP_ENABLED allows the ops flip; PROVIDERS_ALLOW_PROD_FLIP allows it in prod. */
export const familyFlag = (family: string) => `PROVIDERS_${family.toUpperCase()}_ENABLED`;
export const familyEnabled = (family: string, env: Env = process.env) => on(env[familyFlag(family)]);
export const flipEnabled = (env: Env = process.env) => on(env.PROVIDERS_FLIP_ENABLED);
export const prodFlipAllowed = (env: Env = process.env) => on(env.PROVIDERS_ALLOW_PROD_FLIP);

export interface ResolveDeps { env?: Env; doc?: ChannelConfigDoc | null; secrets: SecretResolver; override?: Mode | null; transport?: HttpTransport; stream?: StreamTransport; http2?: Http2Request; now?: () => number; extra?: Extra }
export interface Resolved<P extends ProviderPort> { adapter: P; def: AdapterDef<P>; configuredMode: Mode; mode: Mode; environment: Environment; adapterId: string; entry?: ChannelEntry }

/** The mode a family really runs in: the document's mode, lowered (never raised) by an audited ops flip. */
export const effectiveMode = (configured: Mode, override?: Mode | null): Mode => (override && RANK[override] <= RANK[configured] ? override : configured);

/** Turns the per-environment document + secret references into a built adapter. A real mode never falls back to the fixture: a missing provider or an unresolved secret is an error (never simulate success). */
export async function resolveAdapter<P extends ProviderPort>(fam: FamilyDef<P>, d: ResolveDeps): Promise<Resolved<P>> {
  const env = d.env ?? process.env; const environment = (d.doc?.environment ?? runtimeChannelEnv(env as never)) as Environment;
  const entry = d.doc?.channels?.[fam.channel as AnyChannel]; const configuredMode: Mode = entry?.mode ?? 'simulated'; const mode = effectiveMode(configuredMode, d.override);
  const common = { transport: d.transport ?? fetchTransport, stream: d.stream ?? tcpTransport, http2: d.http2 ?? nodeHttp2, extra: d.extra ?? {}, now: d.now ?? Date.now, environment };
  if (mode === 'simulated') return { adapter: fam.fixture.build({ ...common, mode, values: {} }), def: fam.fixture, configuredMode, mode, environment, adapterId: fam.fixture.meta.id, entry };
  const id = orderOf(entry, fam.channel as AnyChannel)[0]; const def = id ? fam.vendors[id] : undefined; const spec = id ? providerSpec(fam.channel as AnyChannel, id) : undefined;
  if (!def || !spec) throw new ProviderCallError('NOT_CONFIGURED');
  const values: Record<string, string> = {};
  for (const fs of spec.fields) {
    const raw = entry?.providers?.[id]?.[fs.key]; if (raw === undefined || raw === '') continue;
    if (fs.secret) { try { values[fs.key] = await d.secrets.resolve(raw); } catch { throw new ProviderCallError('SECRET_UNRESOLVED'); } } else values[fs.key] = raw;
  }
  return { adapter: def.build({ ...common, mode, values }), def, configuredMode, mode, environment, adapterId: def.meta.id, entry };
}
