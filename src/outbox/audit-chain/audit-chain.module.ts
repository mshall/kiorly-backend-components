import { Module, type DynamicModule } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import type { AuditDrainProducer } from './audit-chain-drain';
import { AuditChainOwner, type AuditChainOwnerOptions } from './audit-chain-owner';
import { AuditChainSealTimer, type AuditChainSealTimerOptions } from './audit-chain-timer';
import type { AuditChainDb } from './audit-chain-store';
import { AUDIT_CHAIN_COMMS, type AuditChainOwnerLike } from './audit-chain-contract';

/**
 * P12-30 owner chain composition (P12-30-A module; the owner-side binding of P12-30-B).
 *
 * `AuditChainOwnerModule.forRoot({ producers, commsTimer? })` is @Global and binds, over the PLAIN owner PrismaService (never the outbox-extended
 * producer client), the single AuditChainOwner for both chains:
 *  - token AUDIT_CHAIN_OWNER: the AuditChainOwner (seal / verify / latest) that AuditIntegrityService and CommsAdminService/CommsAuditChain inject;
 *  - token AUDIT_CHAIN_READER: the narrow `auditChain.latest({ chain })` read op the legal dashboard card uses;
 *  - optional AuditChainSealTimer (when `commsTimer` is set): the hourly owner-side `comms` seal with an alert hook (no warn-only catch).
 * Bind it ONLY in the owner composition. Without it, AuditIntegrityService / CommsAuditChain construct a fail-closed local owner with an EMPTY producer
 * registry: verify/latest still read the local database, but seal returns DRAIN_UNAVAILABLE (no checkpoint, no seal row). A seal without its drain gate
 * is therefore not possible in a producer composition.
 */
export const AUDIT_CHAIN_OWNER = 'KIORLY_AUDIT_CHAIN_OWNER';
export const AUDIT_CHAIN_READER = 'KIORLY_AUDIT_CHAIN_READER';

export interface AuditChainCommsTimerOptions extends AuditChainSealTimerOptions {
  /** Fixed to `comms` by the module; a value here is ignored. */
  chain?: undefined;
}

export interface AuditChainOwnerModuleOptions extends AuditChainOwnerOptions {
  /**
   * Every registered audit producer's drain state. Required: pass the real producers, or [] to fail closed (every seal is DRAIN_UNAVAILABLE).
   * A factory receives the owner PrismaService so a producer that shares the owner database can register `auditDrainProducer(name, prisma)`.
   */
  producers: readonly AuditDrainProducer[] | ((prisma: PrismaService) => readonly AuditDrainProducer[]);
  /** Per-producer timeout for the drain state query (default 3000 ms). */
  drainTimeoutMs?: number;
  /** When present (and not false) the module also registers the hourly owner-side comms seal timer. */
  commsTimer?: false | AuditChainCommsTimerOptions;
}

@Module({})
export class AuditChainOwnerModule {
  static forRoot(opts: AuditChainOwnerModuleOptions): DynamicModule {
    if (!opts || typeof opts !== 'object') throw new Error('AuditChainOwnerModule.forRoot: options are required');
    if (opts.producers === undefined || opts.producers === null || (typeof opts.producers !== 'function' && !Array.isArray(opts.producers))) {
      throw new Error('AuditChainOwnerModule.forRoot: producers is required (an array of AuditDrainProducer, a factory, or [] to fail closed)');
    }
    const producers = opts.producers;
    const timer = opts.commsTimer === false || opts.commsTimer === undefined ? null : opts.commsTimer;
    const providers: any[] = [
      {
        provide: AUDIT_CHAIN_OWNER,
        useFactory: (prisma: PrismaService): AuditChainOwnerLike => {
          const list = typeof producers === 'function' ? producers(prisma) : producers;
          if (!Array.isArray(list)) throw new Error('AuditChainOwnerModule.forRoot: the producers factory must return an array');
          return new AuditChainOwner(prisma as unknown as AuditChainDb, list, { drainTimeoutMs: opts.drainTimeoutMs, marginMs: opts.marginMs, now: opts.now });
        },
        inject: [PrismaService],
      },
      { provide: AUDIT_CHAIN_READER, useExisting: AUDIT_CHAIN_OWNER },
    ];
    if (timer) {
      providers.push({
        provide: AuditChainSealTimer,
        useFactory: (owner: AuditChainOwnerLike) => new AuditChainSealTimer(owner, {
          chain: AUDIT_CHAIN_COMMS, actor: timer.actor, intervalMs: timer.intervalMs, marginMs: timer.marginMs,
          onAlert: timer.onAlert, log: timer.log, now: timer.now,
        }),
        inject: [AUDIT_CHAIN_OWNER],
      });
    }
    return {
      module: AuditChainOwnerModule,
      global: true,
      providers,
      exports: [AUDIT_CHAIN_OWNER, AUDIT_CHAIN_READER, ...(timer ? [AuditChainSealTimer] : [])],
    };
  }
}
