import { providers } from '@kiorly/engines';

const apns = providers.apns;
export type ApnsConfig = import('@kiorly/engines').providers.apns.ApnsConfig;
export type ApnsMessage = import('@kiorly/engines').providers.apns.ApnsMessage;
export type ApnsOutcome = import('@kiorly/engines').providers.apns.ApnsOutcome;
export type Http2Response = import('@kiorly/engines').providers.apns.Http2Response;
export type Http2Request = import('@kiorly/engines').providers.apns.Http2Request;
export const isApnsToken = apns.isApnsToken;
export const APNS_HOSTS = apns.APNS_HOSTS;
export const normalizeP8 = apns.normalizeP8;
export const apnsProblems = apns.apnsProblems;
export const apnsConfigFromEnv = apns.apnsConfigFromEnv;
export const apnsJwt = apns.apnsJwt;
export const apnsPayload = apns.apnsPayload;
export const ApnsSender = apns.ApnsSender;

/** The real HTTP/2 client (node:http2 is I/O, so it lives here and not in @kiorly/engines). */
export const nodeHttp2: Http2Request = async (o) => {
  const http2 = await import('node:http2');
  return new Promise<Http2Response>((resolve, reject) => {
    const client = http2.connect(`https://${o.host}`);
    const timer = setTimeout(() => { client.destroy(); reject(new Error('timeout')); }, o.timeoutMs);
    client.on('error', (e) => { clearTimeout(timer); reject(e); });
    const req = client.request({ ':method': 'POST', ':path': o.path, ...o.headers });
    let status = 0; const headers: Record<string, string> = {}; const chunks: Buffer[] = [];
    req.on('response', (h) => { status = Number(h[':status']); for (const [k, v] of Object.entries(h)) if (!k.startsWith(':')) headers[k] = String(v); });
    req.on('data', (c) => chunks.push(Buffer.from(c)));
    req.on('end', () => { clearTimeout(timer); client.close(); resolve({ status, headers, body: Buffer.concat(chunks).toString('utf8') }); });
    req.on('error', (e) => { clearTimeout(timer); client.destroy(); reject(e); });
    req.end(o.body);
  });
};
