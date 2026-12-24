import { createHash } from 'node:crypto';
import type { BlobFetch } from './s3-blob-store';

/**
 * In-memory S3 REST stand-in for the blob store unit tests. Unlike `fake-s3.testutil.ts` it models what the adapter relies on:
 * payload-hash verification (`x-amz-content-sha256`), `x-amz-checksum-sha256`, `If-None-Match: *`, user metadata, SSE echo,
 * multipart (initiate, parts, complete, abort) with a concurrency probe, and scripted faults. Real servers are covered by
 * `s3-blob-store.s3-server.spec.ts`.
 */
export interface FakeBlobS3Options { bucket?: string; echoSse?: boolean; partDelayMs?: number }
export interface FakeFault { match: (m: string, key: string, q: URLSearchParams) => boolean; status: number; code?: string; times: number }

export function fakeBlobS3(opts: FakeBlobS3Options = {}) {
  const bucket = opts.bucket ?? 'kiorly-blobs-test';
  const objects = new Map<string, { data: Buffer; headers: Record<string, string> }>();
  const uploads = new Map<string, { key: string; headers: Record<string, string>; parts: Map<number, Buffer> }>();
  const calls: Array<{ method: string; key: string; query: string; headers: Record<string, string>; bodyLen: number }> = [];
  const faults: FakeFault[] = [];
  const state = { down: false, inflightParts: 0, maxInflightParts: 0, tamperGet: false, echoSse: opts.echoSse !== false };
  let seq = 0;
  const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
  const xml = (status: number, body: string, headers: Record<string, string> = {}) => new Response(status === 204 ? null : body, { status, headers: { 'content-type': 'application/xml', ...headers } }) as unknown as Awaited<ReturnType<BlobFetch>>;
  const err = (status: number, code: string) => xml(status, `<Error><Code>${code}</Code><RequestId>req-1</RequestId></Error>`);

  const fetchFn: BlobFetch = async (url, init) => {
    if (state.down) throw Object.assign(new Error('connect ECONNREFUSED'), { name: 'TypeError' });
    const u = new URL(url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const h: Record<string, string> = {};
    for (const [k, v] of Object.entries(init?.headers ?? {})) h[k.toLowerCase()] = String(v);
    let path = decodeURIComponent(u.pathname);
    if (u.hostname.startsWith(`${bucket}.`)) path = path.replace(/^\//, '');
    else if (path.startsWith(`/${bucket}/`)) path = path.slice(bucket.length + 2);
    else return err(404, 'NoSuchBucket');
    const key = path;
    const body = init?.body === undefined ? Buffer.alloc(0) : Buffer.from(init.body as Buffer);
    calls.push({ method, key, query: u.search, headers: h, bodyLen: body.length });
    if (!(h.authorization ?? '').startsWith('AWS4-HMAC-SHA256 Credential=')) return err(403, 'AccessDenied');
    const declared = h['x-amz-content-sha256'];
    if (body.length > 0 && declared && declared !== 'UNSIGNED-PAYLOAD' && declared !== sha(body)) return err(400, 'XAmzContentSHA256Mismatch');
    if (h['x-amz-checksum-sha256'] && h['x-amz-checksum-sha256'] !== Buffer.from(sha(body), 'hex').toString('base64')) return err(400, 'BadDigest');
    const fault = faults.find((f) => f.times > 0 && f.match(method, key, u.searchParams));
    if (fault) { fault.times -= 1; return err(fault.status, fault.code ?? 'InternalError'); }

    const sseHeaders = (src: Record<string, string>) => {
      if (!state.echoSse) return {} as Record<string, string>;
      const out: Record<string, string> = {};
      if (src['x-amz-server-side-encryption']) out['x-amz-server-side-encryption'] = src['x-amz-server-side-encryption'];
      if (src['x-amz-server-side-encryption-aws-kms-key-id']) out['x-amz-server-side-encryption-aws-kms-key-id'] = `arn:aws:kms:eu-central-1:000000000000:key/${src['x-amz-server-side-encryption-aws-kms-key-id']}`;
      return out;
    };
    const keep = (src: Record<string, string>) => {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(src)) if (k === 'content-type' || k.startsWith('x-amz-meta-') || k.startsWith('x-amz-server-side-encryption')) out[k] = v;
      return out;
    };

    if (method === 'POST' && u.searchParams.has('uploads')) {
      const id = `up-${++seq}`;
      uploads.set(id, { key, headers: keep(h), parts: new Map() });
      return xml(200, `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`, sseHeaders(h));
    }
    if (method === 'PUT' && u.searchParams.has('uploadId')) {
      const up = uploads.get(u.searchParams.get('uploadId')!);
      if (!up || up.key !== key) return err(404, 'NoSuchUpload');
      state.inflightParts += 1; state.maxInflightParts = Math.max(state.maxInflightParts, state.inflightParts);
      try {
        if (opts.partDelayMs) await new Promise((r) => setTimeout(r, opts.partDelayMs));
        up.parts.set(Number(u.searchParams.get('partNumber')), body);
      } finally { state.inflightParts -= 1; }
      return xml(200, '', { etag: `"${sha(body).slice(0, 32)}"` });
    }
    if (method === 'POST' && u.searchParams.has('uploadId')) {
      const up = uploads.get(u.searchParams.get('uploadId')!);
      if (!up || up.key !== key) return err(404, 'NoSuchUpload');
      if (h['if-none-match'] === '*' && objects.has(key)) return err(412, 'PreconditionFailed');
      const order = [...body.toString().matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) => Number(m[1]));
      if (order.some((n, i) => i > 0 && n <= order[i - 1]!) || order.some((n) => !up.parts.has(n))) return err(400, 'InvalidPart');
      const data = Buffer.concat(order.map((n) => up.parts.get(n)!));
      objects.set(key, { data, headers: up.headers });
      uploads.delete(u.searchParams.get('uploadId')!);
      return xml(200, '<CompleteMultipartUploadResult><ETag>"x-1"</ETag></CompleteMultipartUploadResult>', sseHeaders(up.headers));
    }
    if (method === 'DELETE' && u.searchParams.has('uploadId')) {
      uploads.delete(u.searchParams.get('uploadId')!);
      return xml(204, '');
    }
    if (method === 'PUT') {
      if (h['if-none-match'] === '*' && objects.has(key)) return err(412, 'PreconditionFailed');
      objects.set(key, { data: body, headers: keep(h) });
      return xml(200, '', { etag: `"${sha(body).slice(0, 32)}"`, ...sseHeaders(h) });
    }
    if (method === 'GET' || method === 'HEAD') {
      const o = objects.get(key);
      if (!o) return method === 'HEAD' ? (new Response(null, { status: 404 }) as unknown as Awaited<ReturnType<BlobFetch>>) : err(404, 'NoSuchKey');
      const data = state.tamperGet && method === 'GET' ? Buffer.from(o.data.map((b, i) => (i === 0 ? b ^ 1 : b))) : o.data;
      const hdr: Record<string, string> = { 'content-length': String(o.data.length), etag: `"${sha(o.data).slice(0, 32)}"`, 'last-modified': 'Thu, 24 Dec 2026 10:00:00 GMT', ...o.headers };
      if (!state.echoSse) { delete hdr['x-amz-server-side-encryption']; delete hdr['x-amz-server-side-encryption-aws-kms-key-id']; }
      return new Response(method === 'HEAD' ? null : (data as unknown as BodyInit), { status: 200, headers: hdr }) as unknown as Awaited<ReturnType<BlobFetch>>;
    }
    if (method === 'DELETE') { objects.delete(key); return xml(204, ''); }
    return err(405, 'MethodNotAllowed');
  };
  return { fetchFn, objects, uploads, calls, faults, state, bucket };
}
