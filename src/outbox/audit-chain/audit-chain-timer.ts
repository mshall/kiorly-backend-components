import { Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import {
  AUDIT_CHAIN_COMMS, AUDIT_SEAL_MARGIN_MS, assertAuditChainId,
  type AuditChainId, type AuditChainOwnerLike, type AuditChainSealResult,
} from './audit-chain-contract';

/**
 * P12-30 owner-side seal timer (design sections 4.4 / 4.7 item 1, acceptance A10): the hourly seal moves off the producer path
 * (CommsService.tick no longer calls it) into the OWNER composition. A timer callback needs a catch to avoid an unhandled rejection, but the
 * failure must SURFACE: every rejected seal and every held seal (PENDING_DRAIN / DRAIN_UNAVAILABLE / CONFLICT) is logged at error level,
 * increments a counter and calls `onAlert` (metrics/alert hook). NOTHING_TO_SEAL is the normal quiet outcome. A failed or held seal delays an
 * anchor; it never drops, rewrites or deletes an audit row or a checkpoint; the next tick simply retries.
 */
export type AuditChainSealAlertKind = 'SEAL_FAILED' | 'SEAL_HELD';
export interface AuditChainSealAlert {
  kind: AuditChainSealAlertKind;
  chain: AuditChainId;
  /** For SEAL_HELD: the engine/gate reason; for SEAL_FAILED: the error message. */
  reason: string;
  at: string;
  error?: unknown;
}
export interface AuditChainSealTimerOptions {
  /** Chain to seal; default `comms` (the hourly chain that used to run inside CommsService.tick). */
  chain?: AuditChainId;
  /** Actor recorded on the seal row; default `system:comms`. */
  actor?: string;
  /** Tick interval; default 3_600_000 ms (hourly). */
  intervalMs?: number;
  /** Margin forwarded to the seal; default AUDIT_SEAL_MARGIN_MS. */
  marginMs?: number;
  /** Alert hook (metric / incident counter). Called on every failed or held tick; a throwing hook never stops the timer. */
  onAlert?: (alert: AuditChainSealAlert) => void;
  /** Log sink override (tests); default Nest Logger.error. */
  log?: (message: string, error?: unknown) => void;
  /** Clock injection for the seal; default () => new Date(). */
  now?: () => Date;
}

export const AUDIT_CHAIN_TIMER_INTERVAL_MS = 3_600_000;
export const AUDIT_CHAIN_TIMER_ACTOR = 'system:comms';

export class AuditChainSealTimer implements OnModuleInit, OnModuleDestroy {
  private readonly log: (message: string, error?: unknown) => void;
  private readonly intervalMs: number;
  private readonly chain: AuditChainId;
  private readonly actor: string;
  private readonly marginMs: number;
  private timer?: ReturnType<typeof setInterval>;
  private readonly logger = new Logger('audit-chain-seal');
  /** Rejected ticks (error thrown by the owner seal). Never swallowed without a counter + alert + error log. */
  failureCount = 0;
  /** Held ticks: the owner returned sealed:false for PENDING_DRAIN, DRAIN_UNAVAILABLE or CONFLICT. */
  heldCount = 0;

  constructor(private readonly owner: Pick<AuditChainOwnerLike, 'seal'>, private readonly opts: AuditChainSealTimerOptions = {}) {
    if (!owner || typeof owner.seal !== 'function') throw new TypeError('AuditChainSealTimer: an owner with seal() is required');
    this.chain = assertAuditChainId(opts.chain ?? AUDIT_CHAIN_COMMS);
    this.actor = opts.actor ?? AUDIT_CHAIN_TIMER_ACTOR;
    if (typeof this.actor !== 'string' || this.actor.trim() === '') throw new TypeError('AuditChainSealTimer: actor must be a non-empty string');
    const intervalMs = opts.intervalMs ?? AUDIT_CHAIN_TIMER_INTERVAL_MS;
    if (typeof intervalMs !== 'number' || !Number.isFinite(intervalMs) || intervalMs <= 0) throw new RangeError('AuditChainSealTimer: intervalMs must be a positive number');
    this.intervalMs = intervalMs;
    const marginMs = opts.marginMs ?? AUDIT_SEAL_MARGIN_MS;
    if (typeof marginMs !== 'number' || !Number.isFinite(marginMs) || marginMs < 0) throw new RangeError('AuditChainSealTimer: marginMs must be >= 0');
    this.marginMs = marginMs;
    this.log = opts.log ?? ((message, error) => this.logger.error(message, error instanceof Error ? error.stack : undefined));
  }

  onModuleInit(): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, this.intervalMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private raise(alert: AuditChainSealAlert): void {
    this.log(`audit chain seal ${alert.kind} (${alert.chain}): ${alert.reason}`, alert.error);
    try { this.opts.onAlert?.(alert); } catch (e) { this.log(`audit chain seal alert hook failed (${alert.chain})`, e); }
  }

  /** One tick: seal the configured chain. Never rejects (a timer must not produce an unhandled rejection); failures are counted, logged and alerted. */
  async tick(now?: Date): Promise<AuditChainSealResult | null> {
    const at = now ?? (this.opts.now ?? (() => new Date()))();
    try {
      const r = await this.owner.seal({ chain: this.chain, actor: this.actor, marginMs: this.marginMs, now: () => at });
      if (!r.sealed && r.reason !== 'NOTHING_TO_SEAL') {
        this.heldCount++;
        this.raise({ kind: 'SEAL_HELD', chain: this.chain, reason: r.reason, at: at.toISOString() });
      }
      return r;
    } catch (error) {
      this.failureCount++;
      const reason = error instanceof Error ? error.message : String(error);
      this.raise({ kind: 'SEAL_FAILED', chain: this.chain, reason, at: at.toISOString(), error });
      return null;
    }
  }
}
