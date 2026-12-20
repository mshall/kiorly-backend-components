import { notFound } from '../common/errors';
import type { AuthUser } from '../common/auth';
import { Prisma } from '@kiorly/prisma-client';
import type { PrismaService, Tx } from '../prisma/prisma.service';
import type { EntityType } from './identity.types';

export type Db = Tx | PrismaService;

/** The columns every canonical record shares, whichever table it lives in. */
export interface CanonicalRow {
  id: string;
  status: string;
  market: string;
  mergedIntoId: string | null;
  createdBy: string;
  updatedAt: Date;
  [field: string]: unknown;
}

interface Delegate {
  findUnique(a: { where: { id: string } }): Promise<CanonicalRow | null>;
  findMany(a: Record<string, unknown>): Promise<CanonicalRow[]>;
  update(a: { where: { id: string }; data: Record<string, unknown> }): Promise<CanonicalRow>;
}

export function table(db: Db, t: EntityType): Delegate {
  const d = { PRACTITIONER: db.registryPractitioner, ORGANIZATION: db.masterOrganization, FACILITY: db.registryFacility, BRANCH: db.registryBranch, WORKFORCE: db.workforceIdentity }[t];
  return d as unknown as Delegate;
}

export async function load(db: Db, t: EntityType, id: string): Promise<CanonicalRow> {
  const row = await table(db, t).findUnique({ where: { id } });
  if (!row) throw notFound('IDENTITY_NOT_FOUND', 'Identity record not found');
  return row;
}

/** Audit and outbox are written in the caller's transaction: an identity change that cannot be recorded does not happen. */
export async function record(db: Db, u: AuthUser, action: string, entityType: string, id: string, detail: Record<string, unknown> = {}, event?: string) {
  await db.auditLog.create({ data: { actor: u.sub, action: `identity.${action}`, resource: entityType, resourceId: id, metadata: detail as Prisma.InputJsonValue } });
  if (event) await db.outboxEvent.create({ data: { type: event, aggregateType: entityType, aggregateId: id, payload: { entityType, id } } });
}
