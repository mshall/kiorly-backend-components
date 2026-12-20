import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { adapterFromUrl } from '../client-factory';
import { PrismaService } from '../prisma.service';
import { DATABASE_NAMES, DataSplitConfig, resolveDataSplit } from './data-split-config';
import { DatabaseName, MODEL_DATABASE } from '../../service-profile/consumer-inputs';

/** Structural view of a per-database Prisma client: delegates are looked up by name, so code that is not yet ported keeps compiling. */
export interface SplitClient {
  $connect(): Promise<void>;
  $disconnect(): Promise<void>;
  $transaction<T>(fn: (tx: any) => Promise<T>, options?: unknown): Promise<T>;
  [delegate: string]: any;
}
export type DbClient = PrismaService | SplitClient;

/**
 * Per-database Prisma clients behind the existing PrismaService seam.
 *  - SINGLE mode (default, DATA_SPLIT_ENABLED not true): marketplace, provider and platform ARE the PrismaService instance. No extra pool, no behaviour change.
 *  - SPLIT mode: three clients generated from prisma/split/<db>/schema.prisma (npm run prisma:generate:all), each with its own pool and database.
 * Typed access to one database in new code: `import type { PrismaClient } from '../prisma/generated-split/<db>/client'`.
 */
@Injectable()
export class DataClients implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('data-clients');
  readonly config: DataSplitConfig;
  private readonly clients: Record<DatabaseName, DbClient>;
  private readonly owned: SplitClient[] = [];

  constructor(private readonly main: PrismaService, config?: DataSplitConfig, loader: (db: DatabaseName, url: string) => SplitClient = loadSplitClient) {
    this.config = config ?? resolveDataSplit();
    for (const w of this.config.warnings) this.log.warn(w);
    const mk = (db: DatabaseName): DbClient => {
      if (!this.config.enabled || !this.config.distinct) return this.main; // one database: the monolith client serves all three names
      const c = loader(db, this.config.urls[db]);
      this.owned.push(c);
      return c;
    };
    this.clients = { MARKETPLACE: mk('MARKETPLACE'), PROVIDER: mk('PROVIDER'), PLATFORM: mk('PLATFORM') };
    if (this.mode === 'SPLIT') this.log.log('data split ON: three database clients');
  }

  get mode(): 'SINGLE' | 'SPLIT' { return this.config.enabled && this.config.distinct ? 'SPLIT' : 'SINGLE'; }
  get marketplace(): DbClient { return this.clients.MARKETPLACE; }
  get provider(): DbClient { return this.clients.PROVIDER; }
  get platform(): DbClient { return this.clients.PLATFORM; }

  client(db: DatabaseName): DbClient {
    const c = this.clients[db];
    if (!c) throw new Error(`unknown database ${db}`);
    return c;
  }

  /** Client of the database that owns a model. Replicated kernel tables (OutboxEvent, InboxEvent, ReplicaRecord, KvState) exist in every database: name the database. */
  forModel(model: string): DbClient {
    const db = MODEL_DATABASE[model];
    if (!db) throw new Error(`model ${model} is not in the table-database map`);
    if (db === 'ALL') throw new Error(`model ${model} is a replicated kernel table: use client(<database>) so the right copy is used`);
    return this.clients[db];
  }

  /** One transaction on ONE database. There is no cross-database transaction: write the other side through the outbox (CrossDbEvents). */
  transactionOn<T>(db: DatabaseName, fn: (tx: any) => Promise<T>): Promise<T> {
    return (this.client(db) as SplitClient).$transaction(fn);
  }

  async onModuleInit() {
    // PrismaService connects itself; the split clients are ours.
    await Promise.all(this.owned.map((c) => c.$connect()));
  }
  async onModuleDestroy() {
    await Promise.all(this.owned.map((c) => c.$disconnect()));
  }
}

function loadSplitClient(db: DatabaseName, url: string): SplitClient {
  let mod: { PrismaClient: new (o: unknown) => SplitClient };
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mod = require(`../generated-split/${db.toLowerCase()}/client`);
  } catch (e) {
    throw new Error(`data split: the ${db} client is not generated (run: npm run prisma:generate:all -w apps/api): ${(e as Error).message}`);
  }
  return new mod.PrismaClient({ adapter: adapterFromUrl(url) });
}

export { DATABASE_NAMES };
