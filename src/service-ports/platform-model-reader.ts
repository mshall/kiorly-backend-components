import { Injectable, type OnModuleInit } from '@nestjs/common';
import { isPortRemote, type Env } from './port-config';
import type { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';
import { runScopedPlatformRead } from './platform-zone-read-policy';

const SCOPED_DELEGATE: Readonly<Record<string, string>> = Object.freeze({ IdentityRelationship: 'identityRelationship' });

/** Owner-side raw Prisma findMany for a model with a scoped policy (used by the served `zoneRead` branch after policy checks, never by a caller directly). */
export function rawPlatformModelFindMany(prisma: PrismaService, model: string, args: Record<string, unknown>): Promise<unknown> {
  const delegate = Object.prototype.hasOwnProperty.call(SCOPED_DELEGATE, model) ? SCOPED_DELEGATE[model] : undefined;
  if (!delegate) return Promise.reject(new Error('no scoped platform model'));
  const d = (prisma as unknown as Record<string, { findMany: (a: unknown) => Promise<unknown> }>)[delegate];
  return d.findMany(args);
}

/** Policy-wrapped local reader for monolith / non-remote reads: applies the exact same scope and column policy as the served owner endpoint. */
export function createLocalScopedZoneReader(prisma: PrismaService): { findMany: (args?: unknown, scope?: unknown) => Promise<Record<string, unknown>[]> } {
  return {
    findMany: (args?: unknown, scope?: unknown) => runScopedPlatformRead((a) => rawPlatformModelFindMany(prisma, 'IdentityRelationship', a), 'IdentityRelationship', 'findMany', args, scope),
  };
}

/** Registers the policy-wrapped local reader ONLY when `owner-read-platform` is not remote (when remote, `OwnerClientsModule` supplies the wire reader). */
export function registerLocalPlatformScopedReaders(reads: ZoneReads, prisma: PrismaService, env: Env = process.env): void {
  if (!isPortRemote('owner-read-platform', env)) reads.provide('IdentityRelationship', createLocalScopedZoneReader(prisma) as never);
}

/** Opt-in module provider (added by a consumer module that imports PrismaModule): binds the local policy reader on start-up. */
@Injectable()
export class PlatformScopedLocalReadsAdapter implements OnModuleInit {
  constructor(private readonly reads: ZoneReads, private readonly prisma: PrismaService) {}
  onModuleInit(): void { registerLocalPlatformScopedReaders(this.reads, this.prisma); }
}
