import type { FetchFn } from './object-store.port';

/**
 * In-memory S3 REST stand-in for unit tests: one bucket map shared by every store built on it, so two stores model two API replicas.
 * Rejects unsigned requests and can be switched to fail (outage) to prove fail-closed behaviour.
 */
export function fakeS3(opts: { bucket?: string } = {}) {
  const objects = new Map<string, Buffer>();
  const calls: Array<{ method: string; key: string | null }> = [];
  const state = { down: false };
  const bucket = opts.bucket ?? 'kx-test-uploads';
  const res = (status: number, body: Buffer | string = '') => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
    return {
      status, ok: status >= 200 && status < 300,
      text: async () => buf.toString('utf8'),
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer,
      headers: { get: () => null },
    };
  };
  const fetchFn: FetchFn = async (url, init) => {
    if (state.down) throw Object.assign(new Error('connect ECONNREFUSED'), { name: 'TypeError' });
    const u = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const auth = init?.headers?.Authorization ?? '';
    if (!auth.startsWith('AWS4-HMAC-SHA256 Credential=')) return res(403, '<Error><Code>AccessDenied</Code></Error>');
    let path = decodeURIComponent(u.pathname);
    if (u.hostname.startsWith(`${bucket}.`)) path = path.replace(/^\//, '');
    else if (path.startsWith(`/${bucket}`)) path = path.slice(bucket.length + 2);
    else return res(404, '<Error><Code>NoSuchBucket</Code></Error>');
    const key = path || null;
    calls.push({ method, key });
    if (!key && method === 'GET' && u.searchParams.get('list-type') === '2') {
      const prefix = u.searchParams.get('prefix') ?? '';
      const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      return res(200, `<ListBucketResult><IsTruncated>false</IsTruncated>${keys.map((k) => `<Contents><Key>${k.replace(/&/g, '&amp;')}</Key></Contents>`).join('')}</ListBucketResult>`);
    }
    if (!key) return res(400);
    if (method === 'PUT') { objects.set(key, Buffer.from(init?.body ?? '')); return res(200); }
    if (method === 'GET') return objects.has(key) ? res(200, objects.get(key)!) : res(404, '<Error><Code>NoSuchKey</Code></Error>');
    if (method === 'HEAD') return res(objects.has(key) ? 200 : 404);
    if (method === 'DELETE') { objects.delete(key); return res(204); }
    return res(405);
  };
  return { fetchFn, objects, calls, state, bucket };
}
