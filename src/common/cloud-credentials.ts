import { readFileSync } from 'node:fs';

type Env = Record<string, string | undefined>;
/**
 * Workload credentials for the secret stores, chosen by the deployment (host wiring, not payment or channel code): AWS from static env keys (local) or the ECS container credentials
 * endpoint; Huawei from the IAM token or its file (CCE workload agency). Never logged. Payment code receives these as functions and never reads cloud variables itself (scenario J).
 */
export function awsWorkloadCredentials(env: Env = process.env, fetchImpl: typeof fetch = fetch) {
  return async () => {
    if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) return { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY, sessionToken: env.AWS_SESSION_TOKEN };
    const rel = env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI; if (!rel) throw new Error('no AWS credentials available');
    const j = (await (await fetchImpl(`http://169.254.170.2${rel}`)).json()) as { AccessKeyId: string; SecretAccessKey: string; Token?: string };
    return { accessKeyId: String(j.AccessKeyId), secretAccessKey: String(j.SecretAccessKey), sessionToken: j.Token ? String(j.Token) : undefined };
  };
}
export function huaweiWorkloadToken(env: Env = process.env) {
  return async () => env.HUAWEI_IAM_TOKEN || (env.HUAWEI_IAM_TOKEN_FILE ? readFileSync(env.HUAWEI_IAM_TOKEN_FILE, 'utf8').trim() : '');
}
/** Credentials for whichever store SECRET_STORE binds (only that one). */
export function boundStoreCredentials(env: Env = process.env) {
  return { ...(env.SECRET_STORE === 'aws-sm' ? { awsCredentials: awsWorkloadCredentials(env) } : {}), ...(env.SECRET_STORE === 'huawei-csms' ? { huaweiToken: huaweiWorkloadToken(env) } : {}) };
}
