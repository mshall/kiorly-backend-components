import { PassportSdkError, isRetryable, retryDelayMs, type SdkErrorBody } from './errors';
import { OPERATIONS, OPERATION_IDS, type OperationId } from './operations';
import { iteratePages, type Page } from './pagination';
import { CONTRACT_VERSION } from './version';

export interface TransportRequest { method: 'GET' | 'POST'; path: string; headers: Record<string, string>; body?: unknown; query?: Record<string, unknown>; op: OperationId }
export interface TransportResponse { status: number; headers?: Record<string, string>; body: unknown }
export type Transport = (r: TransportRequest) => Promise<TransportResponse>;
export interface ClientOptions { transport: Transport; sleep?: (ms: number) => Promise<void>; rand?: () => number; newKey?: () => string; maxAttempts?: number; onRetry?: (e: { op: OperationId; attempt: number; code: string; delayMs: number }) => void }
export type CallInput = Record<string, unknown>;
export interface CallOptions { idempotencyKey?: string }

/**
 * Backend / mobile / web client. Visibility of operations in a UI is a convenience only; the server decides. The same key is reused across
 * retries of one logical call, so a retry after a timeout can never create a second record.
 */
export class PassportSdkClient {
  readonly ops: Record<OperationId, (input: CallInput, o?: CallOptions) => Promise<Record<string, unknown>>>;
  constructor(private readonly o: ClientOptions) {
    this.ops = Object.fromEntries(OPERATION_IDS.map((id) => [id, (input: CallInput, opt?: CallOptions) => this.call(id, input, opt)])) as PassportSdkClient['ops'];
  }
  async call(op: OperationId, input: CallInput, opt: CallOptions = {}): Promise<Record<string, unknown>> {
    const def = OPERATIONS[op];
    const headers: Record<string, string> = { 'x-kiorly-contract': CONTRACT_VERSION };
    if (def.idempotency === 'required') headers['idempotency-key'] = opt.idempotencyKey ?? (this.o.newKey ?? defaultKey)();
    const max = this.o.maxAttempts ?? 5;
    for (let attempt = 1; ; attempt++) {
      let res: TransportResponse;
      try { res = await this.o.transport({ method: def.method, path: def.path, headers, body: def.method === 'POST' ? input : undefined, query: def.method === 'GET' ? input : undefined, op }); }
      catch { res = { status: 503, body: new PassportSdkError('PRODUCT_UNAVAILABLE').toBody() }; }
      if (res.status >= 200 && res.status < 300) return res.body as Record<string, unknown>;
      const err = PassportSdkError.fromBody(res.body as SdkErrorBody);
      const ra = res.headers?.['retry-after'] ? Number(res.headers['retry-after']) * 1000 : undefined;
      const delay = isRetryable(err) && attempt < max ? retryDelayMs(err, attempt, this.o.rand, ra) : null;
      if (delay === null) throw err;
      this.o.onRetry?.({ op, attempt, code: err.code, delayMs: delay });
      await (this.o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))))(delay);
    }
  }
  /** Iterate every page of a paginated operation (lookupPatient). */
  lookupAll(input: CallInput): AsyncGenerator<Record<string, unknown>> {
    return iteratePages<Record<string, unknown>>(async (cursor) => (await this.call('lookupPatient', { ...input, ...(cursor ? { cursor } : {}) })) as unknown as Page<Record<string, unknown>>);
  }
}
const defaultKey = (): string => `idem_${globalThis.crypto.randomUUID().replace(/-/g, '')}`;
