import { createConnection } from 'node:net';
import { providers } from '@kiorly/engines';
import { outboundFetch } from '../common/outbound-http';

const { ProviderCallError } = providers;
type HttpTransport = providers.HttpTransport; type StreamTransport = providers.StreamTransport;

/** The host's real transports (I/O): outbound fetch with the SSRF guard, and a raw TCP socket. The engine only knows the HttpTransport / StreamTransport interfaces. */
export const fetchTransport: HttpTransport = async (r) => {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), r.timeoutMs);
  try {
    const res = await outboundFetch(r.url, { method: r.method, headers: r.headers, body: r.bodyBytes ? new Uint8Array(r.bodyBytes) : r.body, signal: ctl.signal });
    const headers: Record<string, string> = {}; res.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
    return { status: res.status, headers, body: await res.text() };
  } catch (e) {
    throw new ProviderCallError((e as Error).name === 'AbortError' ? 'TIMEOUT' : 'NETWORK', true);
  } finally { clearTimeout(t); }
};

export const tcpTransport: StreamTransport = (r) => new Promise((resolve, reject) => {
  const chunks: Buffer[] = []; let done = false;
  const fail = (code: 'TIMEOUT' | 'NETWORK') => { if (!done) { done = true; sock.destroy(); reject(new ProviderCallError(code, true)); } };
  const sock = createConnection({ host: r.host, port: r.port }, () => sock.write(r.payload));
  sock.setTimeout(r.timeoutMs, () => fail('TIMEOUT'));
  sock.on('data', (d) => { chunks.push(Buffer.from(d)); const all = Buffer.concat(chunks); if (r.isComplete?.(all) && !done) { done = true; sock.end(); resolve(all); } });
  sock.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
  sock.on('error', () => fail('NETWORK'));
});

