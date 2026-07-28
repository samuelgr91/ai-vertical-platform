import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';
import { config } from 'dotenv';
import { resolve } from 'node:path';

config({
  path: resolve(process.cwd(), '../../.env'),
});

// Resolved lazily (inside the constructor) so that merely importing a service
// that depends on PrismaService — e.g. a unit test that swaps in a mock —
// never crashes on a missing DATABASE_URL. Real app startup still fails fast:
// Nest instantiates PrismaService while building the module graph.
function buildAdapter(): PrismaPg {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error(
      'DATABASE_URL não foi carregada. Verifique o caminho do .env.',
    );
  }
  return new PrismaPg({ connectionString: databaseUrl });
}

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  constructor() {
    super({ adapter: buildAdapter() });
  }

  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
