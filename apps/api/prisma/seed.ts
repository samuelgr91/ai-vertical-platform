import { config } from 'dotenv';
import { resolve } from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';
import { TenantVertical } from '../src/generated/prisma/enums';

config({
  path: resolve(process.cwd(), '../../.env'),
});

const databaseUrl = process.env.DATABASE_URL;

if (!databaseUrl) {
  throw new Error('DATABASE_URL não foi carregada. Verifique o caminho do .env.');
}

const adapter = new PrismaPg({
  connectionString: databaseUrl,
});

const prisma = new PrismaClient({
  adapter,
});

async function main() {
  const tenant = await prisma.tenant.upsert({
    where: { slug: 'demo-healthcare' },
    update: {},
    create: {
      name: 'Demo Healthcare',
      slug: 'demo-healthcare',
      vertical: TenantVertical.HEALTHCARE,
      users: {
        create: {
          name: 'Admin Demo',
          email: 'admin@demo.com',
          status: 'ACTIVE',
        },
      },
    },
    include: {
      users: true,
    },
  });

  console.log('Seed created:', {
    tenantId: tenant.id,
    tenantName: tenant.name,
    userEmail: tenant.users[0]?.email,
  });
}

main()
  .catch((error) => {
    console.error(error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });