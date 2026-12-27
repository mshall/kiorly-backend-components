import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Prisma, PrismaClient } from '@kiorly/prisma-client';
import { adapterFromUrl } from './client-factory';
import { markPrismaServiceConstructed } from './prisma-construction';

export { DEFAULT_DB_URL } from './client-factory';
export type Tx = Prisma.TransactionClient;

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  constructor() {
    super({ adapter: adapterFromUrl() });
    markPrismaServiceConstructed();
  }
  async onModuleInit() {
    await this.$connect();
  }
  async onModuleDestroy() {
    await this.$disconnect();
  }
}
