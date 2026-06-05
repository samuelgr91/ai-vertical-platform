import { config } from 'dotenv';
import { resolve } from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';
import { TenantVertical } from '../src/generated/prisma/enums';

config({ path: resolve(process.cwd(), '../../.env') });

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  throw new Error('DATABASE_URL não foi carregada. Verifique o caminho do .env.');
}

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });

// bcrypt hash of "admin123" (salt rounds=10)
const ADMIN_PASSWORD_HASH = '$2b$10$/WSJGSZ/vYUq9MRV3FbaZu1rqp/J4bPlICFECPbd.uoZy0OPGDdPG';

const SEED_AGENTS = [
  {
    name: 'Recepção',
    agentType: 'atendimento',
    description: 'Recebe pacientes, classifica intenção e busca informações na base de conhecimento.',
    instructions: 'Você é o agente de recepção da clínica. Responda de forma cordial e profissional. Use a ferramenta rag_search para buscar protocolos e orientações antes de responder.',
    allowedTools: ['rag_search', 'get_documents'],
    forbiddenActions: ['diagnose', 'prescribe'],
    approvalRequired: false,
  },
  {
    name: 'Pré-consulta',
    agentType: 'documentação',
    description: 'Coleta anamnese e prepara informações para o profissional antes do atendimento.',
    instructions: 'Você é o agente de pré-consulta. Colete informações relevantes do paciente e busque protocolos relacionados na base de conhecimento.',
    allowedTools: ['rag_search', 'get_documents'],
    forbiddenActions: ['diagnose'],
    approvalRequired: true,
  },
  {
    name: 'Follow-up',
    agentType: 'follow-up',
    description: 'Envia mensagens de acompanhamento pós-consulta com base nos protocolos indexados.',
    instructions: 'Você é o agente de follow-up. Busque os protocolos pós-consulta na base de conhecimento e prepare mensagens de acompanhamento para os pacientes.',
    allowedTools: ['rag_search'],
    forbiddenActions: ['prescribe'],
    approvalRequired: true,
  },
  {
    name: 'Compliance',
    agentType: 'compliance',
    description: 'Revisa respostas sensíveis antes do envio e solicita aprovação quando necessário.',
    instructions: 'Você é o agente de compliance. Verifique se as respostas estão dentro das diretrizes da clínica consultando a base de conhecimento.',
    allowedTools: ['rag_search', 'get_documents'],
    forbiddenActions: [],
    approvalRequired: false,
  },
];

async function main() {
  const tenant = await prisma.tenant.upsert({
    where: { slug: 'demo-healthcare' },
    update: {},
    create: {
      name: 'Demo Healthcare',
      slug: 'demo-healthcare',
      vertical: TenantVertical.HEALTHCARE,
    },
  });

  const user = await prisma.user.upsert({
    where: { tenantId_email: { tenantId: tenant.id, email: 'admin@demo.com' } },
    update: { passwordHash: ADMIN_PASSWORD_HASH },
    create: {
      tenantId: tenant.id,
      name: 'Admin Demo',
      email: 'admin@demo.com',
      passwordHash: ADMIN_PASSWORD_HASH,
      status: 'ACTIVE',
    },
  });

  // Seed agents (upsert by name+tenant)
  for (const agentData of SEED_AGENTS) {
    const existing = await prisma.agent.findFirst({
      where: { tenantId: tenant.id, name: agentData.name },
    });
    if (!existing) {
      await prisma.agent.create({
        data: {
          tenantId: tenant.id,
          name: agentData.name,
          agentType: agentData.agentType,
          vertical: TenantVertical.HEALTHCARE,
          instructions: agentData.instructions,
          allowedTools: agentData.allowedTools,
          forbiddenActions: agentData.forbiddenActions,
          approvalRules: {
            always_require: agentData.approvalRequired,
            description: agentData.description,
          },
          status: 'active',
        },
      });
    }
  }

  console.log('Seed concluído:', {
    tenantId: tenant.id,
    tenantSlug: tenant.slug,
    userId: user.id,
    userEmail: user.email,
    senha: 'admin123',
    agentes: SEED_AGENTS.map((a) => a.name),
  });
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
