import { randomUUID } from 'node:crypto';
import { isPortRemote } from './port-config';

/** Narrow owner port for the 4 Marketplace group 4/5 admin probes. Pure leaf: node:crypto and port-config only. */
export const PAY_ADMIN_OWNER_PORT_NAME = 'pay-admin-owner' as const;
export const PAY_ADMIN_OWNER_OPS = { payWebhookInboxList: false, payWebhookInboxDrain: true, pspSettingsView: false, marketplaceCommissionRules: false } as const;
export type PayAdminOwnerOp = keyof typeof PAY_ADMIN_OWNER_OPS;
export const PAY_ADMIN_OWNER_ERROR = { BAD_INPUT: 'PAY_ADMIN_OWNER_BAD_INPUT', UNAVAILABLE: 'PAY_ADMIN_OWNER_UNAVAILABLE', NOT_LOCAL: 'PAY_ADMIN_OWNER_NOT_LOCAL' } as const;
export const PAY_ADMIN_OWNER_DOWN_REASON = 'PAY_ADMIN_OWNER_DOWN';
export const PAY_ADMIN_OWNER_CLIENT = Symbol('PAY_ADMIN_OWNER_CLIENT');
export const PAY_ADMIN_OWNER_ENV = Symbol('PAY_ADMIN_OWNER_ENV');
export const PAY_ADMIN_INBOX_STATES = ['RECEIVED', 'PROCESSING', 'PROCESSED', 'IGNORED', 'FAILED', 'DEAD'] as const;
export const PAY_ADMIN_INBOX_META_KEYS = [
  'id', 'psp', 'eventId', 'eventType', 'paymentRef', 'state', 'result', 'attempts',
  'failureClass', 'lastError', 'replays', 'lastReplayBy', 'lastReplayAt', 'receivedAt', 'processedAt', 'nextAttemptAt',
] as const;

type Env = Record<string, string | undefined>;
export type PayAdminDrainResult = { processed: number; failed: number; dead: number };
export type PayAdminPspViewResult = Array<{ psp: string; settings: Record<string, unknown>; problems: string[] }>;
export type PayAdminRulesResult = { market: string; editorPath: string; note: string; rules: Array<Record<string, unknown>> };
export type PayAdminMappedError = { status: number; code: string; reason?: string; retryable?: boolean; uncertain?: boolean; retrySameKey?: boolean };
export type PayAdminLocalCallbacks = Partial<Record<PayAdminOwnerOp, (input?: any) => Promise<unknown>>>;

export interface PayAdminOwnerClientLike {
  payWebhookInboxList(input?: Record<string, unknown>): Promise<Array<Record<string, unknown>>>;
  payWebhookInboxDrain(input?: Record<string, unknown>, idempotencyKey?: string): Promise<PayAdminDrainResult>;
  pspSettingsView(market?: string): Promise<PayAdminPspViewResult>;
  marketplaceCommissionRules(market?: string): Promise<PayAdminRulesResult>;
}

/** Typed plain error with own status/code so pure leaves never import Nest or PortError. Messages are fixed and never echo input. */
export class PayAdminOwnerError extends Error {
  readonly status: number;
  readonly code: string;
  uncertain?: boolean;
  retrySameKey?: boolean;
  constructor(status: number, code: string, message: string, extra?: { uncertain?: boolean }) {
    super(message);
    this.name = 'PayAdminOwnerError';
    this.status = status;
    this.code = code;
    if (extra?.uncertain) { this.uncertain = true; this.retrySameKey = true; }
  }
}

const badInput = () => new PayAdminOwnerError(400, PAY_ADMIN_OWNER_ERROR.BAD_INPUT, 'invalid pay admin owner input');
const unavailableError = () => new PayAdminOwnerError(503, PAY_ADMIN_OWNER_ERROR.UNAVAILABLE, 'pay admin owner unavailable');
const notLocalError = () => new PayAdminOwnerError(503, PAY_ADMIN_OWNER_ERROR.NOT_LOCAL, 'this process does not own the tables locally');
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isPlainObject = (v: unknown): v is Record<string, unknown> => isRecord(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const nonNegInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

export function isPayAdminOwnerOp(op: string): op is PayAdminOwnerOp {
  return Object.prototype.hasOwnProperty.call(PAY_ADMIN_OWNER_OPS, op);
}

/** Strict REMOTE flag: explicit true/false wins (even over global http); typo throws; unset delegates to isPortRemote. */
export function payAdminOwnerRemoteMode(env: Env = process.env): boolean {
  const v = (env.SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE ?? '').trim().toLowerCase();
  if (v === 'true') return true;
  if (v === 'false') return false;
  if (v !== '') throw new Error('SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE must be true or false');
  return isPortRemote(PAY_ADMIN_OWNER_PORT_NAME, env);
}

/** In-service 30s inbox timer runs locally only (never on a remote-mode caller). */
export function payAdminTimerEnabled(env: Env = process.env): boolean {
  return !payAdminOwnerRemoteMode(env);
}

/** Boot guard: strict flags, REMOTE and SERVE mutually exclusive, non-empty SERVE caller allow-list. */
export function assertPayAdminOwnerBootEnv(env: Env = process.env): void {
  const remote = payAdminOwnerRemoteMode(env);
  const sv = (env.SEPARATION_PORT_PAY_ADMIN_OWNER_SERVE ?? '').trim().toLowerCase();
  if (sv !== '' && sv !== 'true' && sv !== 'false') throw new Error('SEPARATION_PORT_PAY_ADMIN_OWNER_SERVE must be true or false');
  const serve = sv === 'true';
  if (remote && serve) throw new Error('SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE and SEPARATION_PORT_PAY_ADMIN_OWNER_SERVE cannot both be true');
  if (serve) {
    const raw = env.SEPARATION_PORT_ALLOWED_CALLERS ?? '';
    const parts = raw.split(',').map((s) => s.trim());
    if (!raw.trim() || parts.some((p) => !p)) throw new Error('SEPARATION_PORT_PAY_ADMIN_OWNER_SERVE=true needs a non-empty SEPARATION_PORT_ALLOWED_CALLERS list');
  }
}

const onlyKeys = (obj: Record<string, unknown>, allowed: readonly string[]) => {
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) throw badInput();
};

/** Closed input contract. Undefined-valued own keys (including unknown keys) are dropped first without mutating the caller object. */
export function assertPayAdminOwnerInput(op: string, input?: unknown): Record<string, unknown> {
  if (!isPayAdminOwnerOp(op)) throw badInput();
  if (input !== undefined && !isRecord(input)) throw badInput();
  const copy: Record<string, unknown> = { ...(input as Record<string, unknown> | undefined) };
  for (const k of Object.keys(copy)) if (copy[k] === undefined) delete copy[k];
  switch (op) {
    case 'payWebhookInboxList': {
      onlyKeys(copy, ['state', 'take']);
      if (copy.state !== undefined && (typeof copy.state !== 'string' || !(PAY_ADMIN_INBOX_STATES as readonly string[]).includes(copy.state))) throw badInput();
      if (copy.take !== undefined && (typeof copy.take !== 'number' || !Number.isInteger(copy.take) || copy.take < 1 || copy.take > 500)) throw badInput();
      const out: Record<string, unknown> = {};
      if (copy.state !== undefined) out.state = copy.state;
      if (copy.take !== undefined) out.take = copy.take;
      return out;
    }
    case 'payWebhookInboxDrain': {
      onlyKeys(copy, ['limit']);
      const limit = copy.limit === undefined ? 50 : copy.limit;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 200) throw badInput();
      return { limit };
    }
    case 'pspSettingsView': {
      onlyKeys(copy, ['market']);
      const market = copy.market === undefined ? 'EG' : copy.market;
      if (typeof market !== 'string' || !/^[A-Za-z]{2}$/.test(market)) throw badInput();
      return { market: market.toUpperCase() };
    }
    case 'marketplaceCommissionRules': {
      onlyKeys(copy, ['market']);
      const market = copy.market === undefined ? 'EG' : copy.market;
      if (typeof market !== 'string' || market.length < 1 || market.length > 64) throw badInput();
      return { market };
    }
  }
}

export function assertPayAdminDrainKey(key: unknown): string {
  if (typeof key !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,119}$/.test(key)) throw badInput();
  return key;
}

export function newPayAdminDrainKey(nonce?: string): string {
  return assertPayAdminDrainKey(`pay-admin-drain:${nonce ?? randomUUID()}`);
}

/** Only own 400 BAD_INPUT passes; every other failure is a fixed 503 PAY_ADMIN_OWNER_UNAVAILABLE with fixed reason. */
export function mapPayAdminRemoteError(err: unknown): PayAdminMappedError {
  const e = (err && typeof err === 'object' ? err : {}) as { status?: unknown; code?: unknown; uncertain?: unknown };
  if (e.status === 400 && e.code === PAY_ADMIN_OWNER_ERROR.BAD_INPUT) return { status: 400, code: PAY_ADMIN_OWNER_ERROR.BAD_INPUT };
  const code = typeof e.code === 'string' ? e.code : '';
  const out: PayAdminMappedError = { status: 503, code: PAY_ADMIN_OWNER_ERROR.UNAVAILABLE, reason: PAY_ADMIN_OWNER_DOWN_REASON, retryable: true };
  if (e.uncertain === true || code === 'PORT_TIMEOUT' || code === 'PORT_IN_FLIGHT' || code === 'REQUEST_IN_FLIGHT') { out.uncertain = true; out.retrySameKey = true; }
  return out;
}

const isoDate = (v: unknown): string => {
  if (v instanceof Date) { if (Number.isNaN(v.getTime())) throw unavailableError(); return v.toISOString(); }
  if (typeof v === 'string') { const t = Date.parse(v); if (Number.isNaN(t)) throw unavailableError(); return new Date(t).toISOString(); }
  throw unavailableError();
};
const isoOrNull = (v: unknown): string | null => (v === null || v === undefined ? null : isoDate(v));

/** Pure JSON-safe normalizer: Dates become ISO strings, undefined object keys dropped, non-JSON values refused with 503. */
function jsonSafe(v: unknown): unknown {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') { if (!Number.isFinite(v)) throw unavailableError(); return v; }
  if (v instanceof Date) return isoDate(v);
  if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : jsonSafe(x)));
  if (isPlainObject(v)) {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v)) if (v[k] !== undefined) out[k] = jsonSafe(v[k]);
    return out;
  }
  throw unavailableError();
}

export function assertPayAdminOwnerResult(op: 'payWebhookInboxList', value: unknown): Array<Record<string, unknown>>;
export function assertPayAdminOwnerResult(op: 'payWebhookInboxDrain', value: unknown): PayAdminDrainResult;
export function assertPayAdminOwnerResult(op: 'pspSettingsView', value: unknown): PayAdminPspViewResult;
export function assertPayAdminOwnerResult(op: 'marketplaceCommissionRules', value: unknown): PayAdminRulesResult;
export function assertPayAdminOwnerResult(op: string, value: unknown): unknown;
export function assertPayAdminOwnerResult(op: string, value: unknown): unknown {
  switch (op) {
    case 'payWebhookInboxList': {
      if (!Array.isArray(value)) throw unavailableError();
      return value.map((row) => {
        if (!isRecord(row) || typeof row.id !== 'string' || !row.id || !nonNegInt(row.attempts)) throw unavailableError();
        return {
          id: row.id, psp: row.psp, eventId: row.eventId, eventType: row.eventType, paymentRef: row.paymentRef, state: row.state, result: row.result,
          attempts: row.attempts, failureClass: row.failureClass, lastError: row.lastError, replays: row.replays, lastReplayBy: row.lastReplayBy,
          lastReplayAt: isoOrNull(row.lastReplayAt), receivedAt: isoDate(row.receivedAt), processedAt: isoOrNull(row.processedAt), nextAttemptAt: isoOrNull(row.nextAttemptAt),
        };
      });
    }
    case 'payWebhookInboxDrain': {
      if (!isRecord(value) || !nonNegInt(value.processed) || !nonNegInt(value.failed) || !nonNegInt(value.dead)) throw unavailableError();
      return { processed: value.processed, failed: value.failed, dead: value.dead };
    }
    case 'pspSettingsView': {
      if (!Array.isArray(value)) throw unavailableError();
      return value.map((row) => {
        if (!isRecord(row) || typeof row.psp !== 'string' || !row.psp || !isPlainObject(row.settings) || !Array.isArray(row.problems) || !row.problems.every((p) => typeof p === 'string')) throw unavailableError();
        const settings = jsonSafe(row.settings);
        if (!isRecord(settings)) throw unavailableError();
        return { psp: row.psp, settings, problems: [...(row.problems as string[])] };
      });
    }
    case 'marketplaceCommissionRules': {
      if (!isRecord(value) || typeof value.market !== 'string' || typeof value.editorPath !== 'string' || typeof value.note !== 'string' || !Array.isArray(value.rules)) throw unavailableError();
      const rules: Array<Record<string, unknown>> = value.rules.map((r) => {
        if (!isPlainObject(r) || !Array.isArray(r.history) || !r.history.every((h) => isPlainObject(h))) throw unavailableError();
        const cloned = jsonSafe(r);
        if (!isRecord(cloned)) throw unavailableError();
        return cloned;
      });
      return { market: value.market, editorPath: value.editorPath, note: value.note, rules };
    }
    default:
      throw unavailableError();
  }
}

/** Pure owner-side handler factory: mode guard first (NOT_LOCAL in REMOTE, UNAVAILABLE on bad flag), input/key validation, local callback, result projection. */
export function createPayAdminOwnerPortHandler(
  op: string,
  local: PayAdminLocalCallbacks,
  env: Env = process.env,
): (input?: unknown, ctx?: { idempotencyKey?: string }) => Promise<unknown> {
  return async (input?: unknown, ctx?: { idempotencyKey?: string }) => {
    let remote = false;
    try { remote = payAdminOwnerRemoteMode(env); } catch { throw unavailableError(); }
    if (remote) throw notLocalError();
    if (!isPayAdminOwnerOp(op)) throw badInput();
    const v = assertPayAdminOwnerInput(op, input);
    if (op === 'payWebhookInboxDrain') assertPayAdminDrainKey(ctx?.idempotencyKey);
    const cb = local[op];
    if (typeof cb !== 'function') throw unavailableError();
    const raw = await cb(v);
    return assertPayAdminOwnerResult(op, raw);
  };
}
