import { readFileSync } from 'node:fs';
import { Logger } from '@nestjs/common';
import { awsWorkloadCredentials, huaweiWorkloadToken } from '../common/cloud-credentials';
import { hydrateChannelConfig, validateChannelConfig, ChannelConfigError, type ChannelConfigDoc, type HydrateResult } from './channel-config';
import { setCommsSettings } from './comms-settings';
import { AwsSecretsManagerBackend, EnvSecretBackend, HuaweiCsmsBackend, SecretResolver, type SecretBackend } from './secret-ref';

type Env = Record<string, string | undefined>;


/** Backends the deployment makes available: env always; AWS Secrets Manager when AWS_REGION is set; Huawei CSMS when HUAWEI_CSMS_ENDPOINT and a project id (HUAWEI_PROJECT_ID or HUAWEI_CSMS_PROJECT_ID) are set (token from the workload agency, common/cloud-credentials). No CSMS host is guessed: without the endpoint the store is absent and `huawei-csms:` references fail closed (NO_BACKEND). */
export function defaultSecretResolver(env: Env = process.env, fetchImpl: typeof fetch = fetch): SecretResolver {
  const b: SecretBackend[] = [new EnvSecretBackend(env)];
  if (env.AWS_REGION) b.push(new AwsSecretsManagerBackend({ region: env.AWS_REGION, credentials: awsWorkloadCredentials(env, fetchImpl), fetchImpl }));
  const huaweiProject = env.HUAWEI_PROJECT_ID ?? env.HUAWEI_CSMS_PROJECT_ID;
  if (env.HUAWEI_CSMS_ENDPOINT && huaweiProject) b.push(new HuaweiCsmsBackend({ endpoint: env.HUAWEI_CSMS_ENDPOINT, projectId: huaweiProject, region: env.HUAWEI_REGION, fetchImpl, token: huaweiWorkloadToken(env), previousStage: env.HUAWEI_CSMS_PREVIOUS_STAGE }));
  return new SecretResolver(b);
}

export function loadChannelConfigDoc(env: Env = process.env): unknown | undefined {
  const file = (env.CHANNEL_CONFIG_FILE ?? '').trim(); const json = (env.CHANNEL_CONFIG_JSON ?? '').trim();
  if (!file && !json) return undefined;
  try { return JSON.parse(json || readFileSync(file, 'utf8')); } catch { throw new ChannelConfigError([`${json ? 'CHANNEL_CONFIG_JSON' : 'CHANNEL_CONFIG_FILE'} is not readable JSON`]); }
}

export interface BootOutcome { applied: boolean; modes: Record<string, string>; warnings: string[]; set: string[]; messagingConfigPatch: HydrateResult['messagingConfigPatch'] }

/**
 * Boot gate (called from main.ts before the provider startup check). No document configured = nothing changes (the process env contract applies, as before).
 * With a document: validate (throws ChannelConfigError, paths only), resolve every secret reference (throws when one does not resolve), then write the resulting variables
 * into the environment the existing adapters and the provider startup check read. The document is authoritative for the channels it lists.
 */
export async function bootChannelConfig(env: Env = process.env, resolver: SecretResolver = defaultSecretResolver(env), log = new Logger('channel-config')): Promise<BootOutcome> {
  const doc = loadChannelConfigDoc(env);
  if (doc === undefined) {
    if (env.NODE_ENV === 'production') log.warn('NODE_ENV=production without CHANNEL_CONFIG_FILE / CHANNEL_CONFIG_JSON: channels follow the raw environment variables only (no per-environment schema, no secret references).');
    return { applied: false, modes: {}, warnings: [], set: [], messagingConfigPatch: {} };
  }
  const rep = validateChannelConfig(doc, env);
  if (rep.problems.length) throw new ChannelConfigError(rep.problems);
  const h = await hydrateChannelConfig(doc as ChannelConfigDoc, resolver);
  if (h.unresolved.length) throw new ChannelConfigError(h.unresolved.map((u) => `secret reference did not resolve: ${u}`));
  for (const [k, v] of Object.entries(h.env)) env[k] = v;
  setCommsSettings(doc as ChannelConfigDoc); // hub extras: provider order per purpose and the rate card
  for (const w of rep.warnings) log.warn(w);
  log.log(`channel modes (${(doc as ChannelConfigDoc).environment}): ${Object.entries(h.modes).map(([c, m]) => `${c}=${m}`).join(' ')}`);
  return { applied: true, modes: h.modes as Record<string, string>, warnings: rep.warnings, set: Object.keys(h.env), messagingConfigPatch: h.messagingConfigPatch };
}
