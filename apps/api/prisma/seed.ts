import { config } from 'dotenv';
import { resolve } from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';
import { TenantVertical, DocumentStatus, KnowledgeScope, MessageSenderType, ApprovalStatus, Plan, AgentSlug } from '../src/generated/prisma/enums';

config({ path: resolve(process.cwd(), '../../.env') });

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL não foi carregada. Verifique o caminho do .env.');

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl }) });

const ADMIN_PASSWORD_HASH = '$2b$10$/WSJGSZ/vYUq9MRV3FbaZu1rqp/J4bPlICFECPbd.uoZy0OPGDdPG'; // admin123

const SEED_AGENTS = [
  {
    name: 'Recepção',
    agentType: 'atendimento',
    description: 'Recebe pacientes, classifica intenção e busca informações na base de conhecimento.',
    instructions: 'Você é o agente de recepção da clínica. Responda de forma cordial e profissional. Use a ferramenta rag_search para buscar protocolos e orientações antes de responder.',
    allowedTools: ['rag_search', 'get_documents', 'get_contacts'],
    forbiddenActions: ['diagnose', 'prescribe'],
    approvalRequired: false,
  },
  {
    name: 'Pré-consulta',
    agentType: 'documentação',
    description: 'Coleta anamnese e prepara informações para o profissional antes do atendimento.',
    instructions: 'Você é o agente de pré-consulta. Colete informações relevantes do paciente e busque protocolos relacionados na base de conhecimento. Você pode agendar consultas e criar registros no prontuário.',
    allowedTools: ['rag_search', 'get_documents', 'get_contacts', 'schedule_appointment', 'create_case_note'],
    forbiddenActions: ['diagnose'],
    approvalRequired: true,
  },
  {
    name: 'Follow-up',
    agentType: 'follow-up',
    description: 'Envia mensagens de acompanhamento pós-consulta com base nos protocolos indexados.',
    instructions: 'Você é o agente de follow-up. Busque os protocolos pós-consulta na base de conhecimento e prepare mensagens de acompanhamento para os pacientes.',
    allowedTools: ['rag_search', 'get_contacts'],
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

// ─── Professionals ────────────────────────────────────────────────────────────
const PROFESSIONALS_DATA = [
  {
    name: 'Dr. Carlos Mendes',
    email: 'carlos.mendes@clinicasaolucas.com',
    phone: '(11) 3000-1001',
    meta: {
      crm: 'CRM 45821/SP',
      specialty: 'Clínica Geral',
      workingDays: 'Seg, Ter, Qua, Qui, Sex',
      workingHours: '08:00–12:00 e 14:00–18:00',
      consultationDurationMins: 30,
      consultationPriceCents: 25000,
      returnPriceCents: 15000,
      bio: 'Médico clínico geral com 15 anos de experiência. Atende adultos e idosos.',
    },
  },
  {
    name: 'Dra. Fernanda Oliveira',
    email: 'fernanda.oliveira@clinicasaolucas.com',
    phone: '(11) 3000-1002',
    meta: {
      crm: 'CRM 67234/SP',
      specialty: 'Cardiologia',
      workingDays: 'Seg, Qua, Sex',
      workingHours: '09:00–17:00',
      consultationDurationMins: 45,
      consultationPriceCents: 40000,
      returnPriceCents: 25000,
      bio: 'Cardiologista com especialização em ecocardiografia e prevenção cardiovascular.',
    },
  },
  {
    name: 'Dr. Rafael Souza',
    email: 'rafael.souza@clinicasaolucas.com',
    phone: '(11) 3000-1003',
    meta: {
      crm: 'CRM 89045/SP',
      specialty: 'Ortopedia',
      workingDays: 'Ter, Qui, Sex',
      workingHours: '08:00–16:00',
      consultationDurationMins: 30,
      consultationPriceCents: 35000,
      returnPriceCents: 20000,
      bio: 'Ortopedista especializado em joelho e coluna. Cirurgião com 10 anos de experiência.',
    },
  },
  {
    name: 'Dra. Camila Ramos',
    email: 'camila.ramos@clinicasaolucas.com',
    phone: '(11) 3000-1004',
    meta: {
      crm: 'CRM 54321/SP',
      specialty: 'Dermatologia',
      workingDays: 'Seg, Ter, Qui',
      workingHours: '10:00–18:00',
      consultationDurationMins: 30,
      consultationPriceCents: 38000,
      returnPriceCents: 22000,
      bio: 'Dermatologista com foco em dermatoscopia, acne, envelhecimento cutâneo e dermatite.',
    },
  },
  {
    name: 'Dra. Patrícia Nunes',
    email: 'patricia.nunes@clinicasaolucas.com',
    phone: '(11) 3000-1005',
    meta: {
      crm: 'CRM 72819/SP',
      specialty: 'Ginecologia',
      workingDays: 'Seg, Qua, Sex',
      workingHours: '08:00–14:00',
      consultationDurationMins: 40,
      consultationPriceCents: 35000,
      returnPriceCents: 20000,
      bio: 'Ginecologista e obstetra. Pré-natal de baixo e alto risco, saúde da mulher.',
    },
  },
  {
    name: 'Dr. André Costa',
    email: 'andre.costa@clinicasaolucas.com',
    phone: '(11) 3000-1006',
    meta: {
      crm: 'CRM 61047/SP',
      specialty: 'Psiquiatria',
      workingDays: 'Ter, Qui',
      workingHours: '14:00–20:00',
      consultationDurationMins: 60,
      consultationPriceCents: 50000,
      returnPriceCents: 30000,
      bio: 'Psiquiatra com experiência em depressão, ansiedade, TDAH e transtorno bipolar.',
    },
  },
];

const CLINIC_INFO = {
  address: {
    street: 'Rua das Acácias, 1234 — Conj. 502',
    neighborhood: 'Vila Mariana',
    city: 'São Paulo',
    state: 'SP',
    zip: '04101-000',
    reference: 'Em frente à estação Ana Rosa do metrô (linha azul).',
  },
  phones: {
    main: '(11) 3000-1000',
    whatsapp: '(11) 99000-1000',
  },
  emails: {
    general: 'contato@clinicasaolucas.com',
    billing: 'financeiro@clinicasaolucas.com',
  },
  openingHours: {
    weekdays: 'Segunda a sexta, 08:00 às 20:00',
    saturday: 'Sábado, 08:00 às 13:00',
    sunday: 'Fechado aos domingos e feriados nacionais',
  },
  acceptedInsurances: [
    'Bradesco Saúde',
    'SulAmérica',
    'Amil',
    'Porto Seguro Saúde',
    'Unimed (planos nacionais)',
    'Notre Dame Intermédica',
  ],
  paymentMethods: [
    'Dinheiro',
    'PIX',
    'Cartão de débito',
    'Cartão de crédito (parcelamento em até 3x sem juros)',
  ],
  parking: 'Estacionamento conveniado no prédio. R$ 15,00 por consulta (mediante validação na recepção).',
  accessibility: 'Acesso para cadeirantes em todas as salas. Banheiro adaptado no térreo.',
};

const CONTACTS_DATA = [
  { name: 'Ana Paula Ferreira', email: 'ana.ferreira@gmail.com', phone: '(11) 98765-4321', documentNumber: '123.456.789-01', obs: 'Hipertensa, usa losartana 50mg. Alergia a dipirona.' },
  { name: 'João Batista Costa', email: 'joao.costa@hotmail.com', phone: '(11) 97654-3210', documentNumber: '234.567.890-12', obs: 'Diabético tipo 2. Usa metformina 850mg.' },
  { name: 'Maria das Graças Silva', email: 'mgraças.silva@gmail.com', phone: '(11) 96543-2109', documentNumber: '345.678.901-23', obs: 'Histórico de lombalgia crônica.' },
  { name: 'Carlos Eduardo Souza', email: 'carlos.souza@gmail.com', phone: '(11) 95432-1098', documentNumber: '456.789.012-34', obs: 'Cardiopata. Em acompanhamento cardiológico.' },
  { name: 'Fernanda Lima Rocha', email: 'fernanda.rocha@hotmail.com', phone: '(11) 94321-0987', documentNumber: '567.890.123-45', obs: 'Sem condições pré-existentes relevantes.' },
  { name: 'Roberto Alves Nunes', email: 'roberto.nunes@gmail.com', phone: '(11) 93210-9876', documentNumber: '678.901.234-56', obs: 'Hipercolesterolemia. Usa sinvastatina 20mg.' },
  { name: 'Patrícia Gomes Mendes', email: 'patricia.mendes@gmail.com', phone: '(11) 92109-8765', documentNumber: '789.012.345-67', obs: 'Gestante, 28 semanas. Pré-natal em dia.' },
  { name: 'Antônio José Barbosa', email: 'antonio.barbosa@hotmail.com', phone: '(11) 91098-7654', documentNumber: '890.123.456-78', obs: 'Asma leve. Usa salbutamol em crises.' },
  { name: 'Luciana Cristina Pinto', email: 'luciana.pinto@gmail.com', phone: '(11) 90987-6543', documentNumber: '901.234.567-89', obs: 'Hipotireoidismo. Usa levotiroxina 50mcg.' },
  { name: 'Marcos Vinicius Teixeira', email: 'marcos.teixeira@gmail.com', phone: '(11) 99876-5432', documentNumber: '012.345.678-90', obs: 'Atleta amador. Lesão prévia no joelho direito.' },
  { name: 'Juliana Aparecida Lopes', email: 'juliana.lopes@hotmail.com', phone: '(11) 98765-1234', documentNumber: '111.222.333-44', obs: 'Enxaqueca crônica. Usa topiramato profilático.' },
  { name: 'Ricardo Henrique Castro', email: 'ricardo.castro@gmail.com', phone: '(11) 97654-2345', documentNumber: '222.333.444-55', obs: 'Rinite alérgica. Usa loratadina.' },
  { name: 'Sandra Regina Martins', email: 'sandra.martins@gmail.com', phone: '(11) 96543-3456', documentNumber: '333.444.555-66', obs: 'Menopausa. Em terapia hormonal.' },
  { name: 'Eduardo Luiz Cardoso', email: 'eduardo.cardoso@hotmail.com', phone: '(11) 95432-4567', documentNumber: '444.555.666-77', obs: 'DPOC leve. Ex-fumante.' },
  { name: 'Beatriz Helena Correia', email: 'beatriz.correia@gmail.com', phone: '(11) 94321-5678', documentNumber: '555.666.777-88', obs: 'Depressão leve. Em acompanhamento psiquiátrico.' },
  { name: 'Rodrigo Fernandes Lima', email: 'rodrigo.lima@gmail.com', phone: '(11) 98741-3300', documentNumber: '666.777.888-99', obs: 'Ansiedade generalizada. Iniciando acompanhamento psiquiátrico.' },
  { name: 'Isabela Moreira Santos', email: 'isabela.santos@outlook.com', phone: '(11) 99302-1147', documentNumber: '777.888.999-00', obs: 'Acne grave. Usando adapaleno e clindamicina tópica.' },
  { name: 'Felipe Augusto Braga', email: 'felipe.braga@gmail.com', phone: '(11) 97115-8823', documentNumber: '888.999.000-11', obs: 'Dor no ombro direito há 2 meses. Possível tendinite.' },
  { name: 'Carla Beatriz Duarte', email: 'carla.duarte@gmail.com', phone: '(11) 96203-5541', documentNumber: '999.000.111-22', obs: 'Gestante, 12 semanas. Primeiro pré-natal.' },
  { name: 'Thiago Nascimento Vieira', email: 'thiago.vieira@hotmail.com', phone: '(11) 94592-7734', documentNumber: '101.202.303-44', obs: 'Hipertensão estágio 1. Sem medicação ainda.' },
];

const now = new Date();
const d = (daysOffset: number, hour = 9, min = 0) => {
  const dt = new Date(now);
  dt.setDate(dt.getDate() + daysOffset);
  dt.setHours(hour, min, 0, 0);
  return dt;
};

async function main() {
  // ─── Tenant ────────────────────────────────────────────────────────────────
  // Preserve any pre-existing whatsappConfig credentials so reruns of the seed
  // never wipe production-style settings entered via the admin UI.
  const existingTenant = await prisma.tenant.findUnique({ where: { slug: 'demo-healthcare' } });
  const existingMeta = (existingTenant?.metadata ?? {}) as Record<string, unknown>;
  const existingWa = (existingMeta.whatsappConfig as Record<string, unknown>) ?? {};
  const whatsappConfig = {
    enabled: existingWa.enabled ?? false,
    phoneNumberId: existingWa.phoneNumberId ?? '',
    wabaId: existingWa.wabaId ?? '',
    apiToken: existingWa.apiToken ?? '',
    verifyToken: existingWa.verifyToken ?? '',
    ...(existingWa.allowedPhones ? { allowedPhones: existingWa.allowedPhones } : {}),
  };

  const tenant = await prisma.tenant.upsert({
    where: { slug: 'demo-healthcare' },
    update: {
      name: 'Clínica São Lucas',
      metadata: {
        toneOfVoice: 'Cordial, acolhedor e profissional. Tratar pacientes pelo primeiro nome.',
        businessHours: 'Seg–Sex 08:00–20:00, Sáb 08:00–13:00',
        approvalThreshold: 'medium',
        enabledChannels: { whatsapp: true, email: true, calendar: true },
        whatsappConfig,
        calendarProvider: 'internal',
        clinicInfo: CLINIC_INFO,
      },
    },
    create: {
      name: 'Clínica São Lucas',
      slug: 'demo-healthcare',
      vertical: TenantVertical.HEALTHCARE,
      plan: Plan.CLINIC,
      metadata: {
        toneOfVoice: 'Cordial, acolhedor e profissional. Tratar pacientes pelo primeiro nome.',
        businessHours: 'Seg–Sex 08:00–20:00, Sáb 08:00–13:00',
        approvalThreshold: 'medium',
        enabledChannels: { whatsapp: true, email: true, calendar: true },
        whatsappConfig,
        calendarProvider: 'internal',
        clinicInfo: CLINIC_INFO,
      },
    },
  });

  // ─── User Admin ─────────────────────────────────────────────────────────────
  await prisma.user.upsert({
    where: { tenantId_email: { tenantId: tenant.id, email: 'admin@demo.com' } },
    update: { passwordHash: ADMIN_PASSWORD_HASH },
    create: { tenantId: tenant.id, name: 'Admin Demo', email: 'admin@demo.com', passwordHash: ADMIN_PASSWORD_HASH, status: 'ACTIVE' },
  });

  // ─── Agents ─────────────────────────────────────────────────────────────────
  const agentMap: Record<string, string> = {};
  for (const a of SEED_AGENTS) {
    const existing = await prisma.agent.findFirst({ where: { tenantId: tenant.id, name: a.name } });
    if (existing) {
      await prisma.agent.update({
        where: { id: existing.id },
        data: { allowedTools: a.allowedTools, instructions: a.instructions },
      });
      agentMap[a.name] = existing.id;
    } else {
      const created = await prisma.agent.create({
        data: {
          tenantId: tenant.id, name: a.name, agentType: a.agentType,
          vertical: TenantVertical.HEALTHCARE, instructions: a.instructions,
          allowedTools: a.allowedTools, forbiddenActions: a.forbiddenActions,
          approvalRules: { always_require: a.approvalRequired, description: a.description },
          status: 'active',
        },
      });
      agentMap[a.name] = created.id;
    }
  }

  // ─── Professionals ──────────────────────────────────────────────────────────
  for (const p of PROFESSIONALS_DATA) {
    const exists = await prisma.professional.findFirst({ where: { tenantId: tenant.id, name: p.name } });
    if (!exists) {
      await prisma.professional.create({
        data: { tenantId: tenant.id, name: p.name, email: p.email, phone: p.phone, metadata: p.meta },
      });
    } else {
      await prisma.professional.update({ where: { id: exists.id }, data: { metadata: p.meta } });
    }
  }

  const profsByName = await prisma.professional.findMany({ where: { tenantId: tenant.id } });
  const profMap: Record<string, string> = {};
  for (const p of profsByName) profMap[p.name] = p.id;

  // ─── Contacts ───────────────────────────────────────────────────────────────
  const contactMap: Record<string, string> = {};
  for (const c of CONTACTS_DATA) {
    const existing = await prisma.contact.findFirst({ where: { tenantId: tenant.id, email: c.email } });
    const contact = existing ?? await prisma.contact.create({
      data: { tenantId: tenant.id, name: c.name, email: c.email, phone: c.phone, documentNumber: c.documentNumber, metadata: { observation: c.obs } },
    });
    contactMap[c.name] = contact.id;
  }

  // ─── Events ─────────────────────────────────────────────────────────────────
  const existingEventsCount = await prisma.event.count({ where: { tenantId: tenant.id } });
  if (existingEventsCount === 0) {
    const profMendes  = profMap['Dr. Carlos Mendes'];
    const profOliveira = profMap['Dra. Fernanda Oliveira'];
    const profSouza   = profMap['Dr. Rafael Souza'];
    const profRamos   = profMap['Dra. Camila Ramos'];
    const profNunes   = profMap['Dra. Patrícia Nunes'];
    const profCosta   = profMap['Dr. André Costa'];

    await prisma.event.createMany({
      data: [
        // ── Clínica Geral (Dr. Mendes) ──
        { tenantId: tenant.id, title: 'Consulta Clínica Geral', type: 'consulta', startsAt: d(1, 8, 0), endsAt: d(1, 8, 30), contactId: contactMap['Ana Paula Ferreira'], professionalId: profMendes, status: 'scheduled' },
        { tenantId: tenant.id, title: 'Retorno Clínica Geral', type: 'retorno', startsAt: d(1, 9, 0), endsAt: d(1, 9, 30), contactId: contactMap['Roberto Alves Nunes'], professionalId: profMendes, status: 'scheduled' },
        { tenantId: tenant.id, title: 'Consulta Clínica Geral', type: 'consulta', startsAt: d(3, 8, 30), endsAt: d(3, 9, 0), contactId: contactMap['Thiago Nascimento Vieira'], professionalId: profMendes, status: 'confirmed' },
        { tenantId: tenant.id, title: 'Consulta Pré-natal', type: 'consulta', startsAt: d(4, 10, 0), endsAt: d(4, 10, 30), contactId: contactMap['Patrícia Gomes Mendes'], professionalId: profMendes, status: 'confirmed' },
        { tenantId: tenant.id, title: 'Consulta Clínica Geral', type: 'consulta', startsAt: d(7, 14, 0), endsAt: d(7, 14, 30), contactId: contactMap['Antônio José Barbosa'], professionalId: profMendes, status: 'pending' },
        { tenantId: tenant.id, title: 'Consulta Clínica Geral', type: 'consulta', startsAt: d(-5, 9, 0), endsAt: d(-5, 9, 30), contactId: contactMap['João Batista Costa'], professionalId: profMendes, status: 'completed' },
        { tenantId: tenant.id, title: 'Consulta Clínica Geral', type: 'consulta', startsAt: d(-10, 10, 0), endsAt: d(-10, 10, 30), contactId: contactMap['Eduardo Luiz Cardoso'], professionalId: profMendes, status: 'no_show' },

        // ── Cardiologia (Dra. Fernanda) ──
        { tenantId: tenant.id, title: 'Consulta Cardiológica', type: 'consulta', startsAt: d(1, 14, 0), endsAt: d(1, 14, 45), contactId: contactMap['Carlos Eduardo Souza'], professionalId: profOliveira, status: 'confirmed' },
        { tenantId: tenant.id, title: 'Retorno Cardiológico', type: 'retorno', startsAt: d(3, 9, 30), endsAt: d(3, 10, 15), contactId: contactMap['Ricardo Henrique Castro'], professionalId: profOliveira, status: 'scheduled' },
        { tenantId: tenant.id, title: 'Consulta Cardiológica', type: 'consulta', startsAt: d(5, 14, 0), endsAt: d(5, 14, 45), contactId: contactMap['Luciana Cristina Pinto'], professionalId: profOliveira, status: 'scheduled' },
        { tenantId: tenant.id, title: 'Consulta Cardiológica', type: 'consulta', startsAt: d(-3, 14, 0), endsAt: d(-3, 14, 45), contactId: contactMap['Ana Paula Ferreira'], professionalId: profOliveira, status: 'completed' },

        // ── Ortopedia (Dr. Rafael) ──
        { tenantId: tenant.id, title: 'Consulta Ortopédica', type: 'consulta', startsAt: d(2, 10, 0), endsAt: d(2, 10, 30), contactId: contactMap['Marcos Vinicius Teixeira'], professionalId: profSouza, status: 'confirmed' },
        { tenantId: tenant.id, title: 'Consulta Ortopédica — Ombro', type: 'consulta', startsAt: d(4, 8, 30), endsAt: d(4, 9, 0), contactId: contactMap['Felipe Augusto Braga'], professionalId: profSouza, status: 'scheduled' },
        { tenantId: tenant.id, title: 'Retorno Ortopédico — Coluna', type: 'retorno', startsAt: d(6, 10, 0), endsAt: d(6, 10, 30), contactId: contactMap['Maria das Graças Silva'], professionalId: profSouza, status: 'scheduled' },
        { tenantId: tenant.id, title: 'Consulta Ortopédica', type: 'consulta', startsAt: d(-7, 10, 0), endsAt: d(-7, 10, 30), contactId: contactMap['Fernanda Lima Rocha'], professionalId: profSouza, status: 'no_show' },

        // ── Dermatologia (Dra. Camila) ──
        { tenantId: tenant.id, title: 'Consulta Dermatológica', type: 'consulta', startsAt: d(1, 10, 30), endsAt: d(1, 11, 0), contactId: contactMap['Isabela Moreira Santos'], professionalId: profRamos, status: 'confirmed' },
        { tenantId: tenant.id, title: 'Retorno Dermatológico', type: 'retorno', startsAt: d(3, 11, 0), endsAt: d(3, 11, 30), contactId: contactMap['Juliana Aparecida Lopes'], professionalId: profRamos, status: 'scheduled' },
        { tenantId: tenant.id, title: 'Consulta Dermatológica', type: 'consulta', startsAt: d(8, 13, 0), endsAt: d(8, 13, 30), contactId: contactMap['Eduardo Luiz Cardoso'], professionalId: profRamos, status: 'pending' },

        // ── Ginecologia (Dra. Patrícia) ──
        { tenantId: tenant.id, title: 'Consulta Ginecológica', type: 'consulta', startsAt: d(2, 8, 0), endsAt: d(2, 8, 40), contactId: contactMap['Sandra Regina Martins'], professionalId: profNunes, status: 'confirmed' },
        { tenantId: tenant.id, title: 'Pré-natal 1º trimestre', type: 'consulta', startsAt: d(2, 9, 0), endsAt: d(2, 9, 40), contactId: contactMap['Carla Beatriz Duarte'], professionalId: profNunes, status: 'scheduled' },
        { tenantId: tenant.id, title: 'Consulta Ginecológica', type: 'consulta', startsAt: d(5, 8, 0), endsAt: d(5, 8, 40), contactId: contactMap['Beatriz Helena Correia'], professionalId: profNunes, status: 'scheduled' },

        // ── Psiquiatria (Dr. André) ──
        { tenantId: tenant.id, title: 'Consulta Psiquiátrica', type: 'consulta', startsAt: d(2, 14, 0), endsAt: d(2, 15, 0), contactId: contactMap['Beatriz Helena Correia'], professionalId: profCosta, status: 'confirmed' },
        { tenantId: tenant.id, title: 'Consulta Psiquiátrica', type: 'consulta', startsAt: d(4, 15, 0), endsAt: d(4, 16, 0), contactId: contactMap['Rodrigo Fernandes Lima'], professionalId: profCosta, status: 'scheduled' },
        { tenantId: tenant.id, title: 'Retorno Psiquiátrico', type: 'retorno', startsAt: d(9, 14, 0), endsAt: d(9, 15, 0), contactId: contactMap['Beatriz Helena Correia'], professionalId: profCosta, status: 'pending' },
      ],
      skipDuplicates: true,
    });
  }

  // ─── Tenant-specific Documents ──────────────────────────────────────────────
  const docCardio = await prisma.document.upsert({
    where: { id: '10000000-0000-0000-0000-000000000001' },
    update: {},
    create: {
      id: '10000000-0000-0000-0000-000000000001',
      tenantId: tenant.id,
      title: 'Protocolo de Anamnese Cardiovascular',
      documentType: 'pdf',
      status: DocumentStatus.PROCESSED,
      knowledgeScope: KnowledgeScope.CLINICAL,
      chunkingVersion: 'seed-static-v1',
      storageUrl: 'https://res.cloudinary.com/dbt5xxaqn/image/upload/v1/ai-vertical/placeholder-cardio.pdf',
      metadata: { pages: 12, source: 'seed' },
    },
  });

  const docOrtho = await prisma.document.upsert({
    where: { id: '10000000-0000-0000-0000-000000000002' },
    update: {},
    create: {
      id: '10000000-0000-0000-0000-000000000002',
      tenantId: tenant.id,
      title: 'Orientações Pós-Consulta Ortopédica',
      documentType: 'pdf',
      status: DocumentStatus.PROCESSED,
      knowledgeScope: KnowledgeScope.CLINICAL,
      chunkingVersion: 'seed-static-v1',
      storageUrl: 'https://res.cloudinary.com/dbt5xxaqn/image/upload/v1/ai-vertical/placeholder-ortho.pdf',
      metadata: { pages: 8, source: 'seed' },
    },
  });

  // ─── Document Chunks (zero-vector, serão substituídos pelo indexador) ─────
  const zeroVector = '[' + Array(1536).fill(0).join(',') + ']';
  const chunksCardio = [
    { id: '20000000-0000-0000-0000-000000000001', idx: 0, content: 'A anamnese cardiovascular deve incluir investigação de dor torácica, dispneia aos esforços, ortopneia e dispneia paroxística noturna. Investigar fatores de risco: hipertensão arterial, diabetes, dislipidemia, tabagismo, obesidade e histórico familiar de cardiopatia.' },
    { id: '20000000-0000-0000-0000-000000000002', idx: 1, content: 'Avaliar histórico de infarto agudo do miocárdio, angina estável ou instável, insuficiência cardíaca e arritmias conhecidas. Verificar uso atual de anticoagulantes, betabloqueadores, inibidores da ECA e estatinas.' },
    { id: '20000000-0000-0000-0000-000000000003', idx: 2, content: 'O exame físico cardiovascular deve incluir aferição de pressão arterial em ambos os braços, frequência cardíaca, ausculta cardíaca com identificação de bulhas e sopros, avaliação de pulsos periféricos e pesquisa de edema de membros inferiores.' },
  ];
  const chunksOrtho = [
    { id: '20000000-0000-0000-0000-000000000004', idx: 0, content: 'Após consulta ortopédica, o paciente deve manter repouso relativo por 48 horas. Evitar esforços físicos intensos e movimentos que causem dor. Aplicar gelo no local por 20 minutos, 3 vezes ao dia, nas primeiras 48 horas.' },
    { id: '20000000-0000-0000-0000-000000000005', idx: 1, content: 'Usar a medicação prescrita conforme orientação médica. Analgésicos e anti-inflamatórios devem ser tomados com alimentos para evitar irritação gástrica. Não interromper o tratamento antes do prazo indicado.' },
    { id: '20000000-0000-0000-0000-000000000006', idx: 2, content: 'Retornar imediatamente à clínica em caso de: piora da dor, aumento significativo do inchaço, formigamento ou perda de força nos membros, febre acima de 38°C ou dificuldade para movimentar a região afetada.' },
  ];

  for (const chunk of [...chunksCardio, ...chunksOrtho]) {
    const documentId = chunksCardio.includes(chunk) ? docCardio.id : docOrtho.id;
    await prisma.$executeRaw`
      INSERT INTO document_chunks (
        id, "tenantId", "documentId", "documentVersion", "chunkIndex",
        content, "embeddingModel", "chunkingVersion", embedding,
        "createdAt", "updatedAt"
      )
      VALUES (
        ${chunk.id}::uuid, ${tenant.id}::uuid, ${documentId}::uuid, 1,
        ${chunk.idx}, ${chunk.content}, 'text-embedding-3-small', 'seed-static-v1',
        ${zeroVector}::vector,
        NOW(), NOW()
      ) ON CONFLICT (id) DO NOTHING
    `;
  }

  // ─── Conversas + Mensagens ──────────────────────────────────────────────────
  const existingConvsCount = await prisma.conversation.count({ where: { tenantId: tenant.id } });
  if (existingConvsCount === 0) {
    // Conv 1: Ana Paula — agendamento completado
    const conv1 = await prisma.conversation.create({
      data: {
        tenantId: tenant.id, contactId: contactMap['Ana Paula Ferreira'],
        channel: 'WEB', status: 'completed',
        metadata: { title: 'Agendamento consulta cardiológica' },
      },
    });
    await prisma.message.createMany({
      data: [
        { conversationId: conv1.id, senderType: MessageSenderType.CONTACT, content: 'Oi, preciso marcar uma consulta com a cardiologista.' },
        { conversationId: conv1.id, senderType: MessageSenderType.AGENT, content: 'Olá, Ana Paula! Claro, temos a Dra. Fernanda Oliveira disponível. Ela atende às segundas, quartas e sextas das 09h às 17h. Qual seria o melhor horário para você?' },
        { conversationId: conv1.id, senderType: MessageSenderType.CONTACT, content: 'Quarta de manhã seria ótimo.' },
        { conversationId: conv1.id, senderType: MessageSenderType.AGENT, content: 'Perfeito! Tenho disponibilidade na próxima quarta às 09h00. Vou confirmar o agendamento para você com a Dra. Fernanda Oliveira. Consulta com duração de 45 minutos. Alguma dúvida?' },
        { conversationId: conv1.id, senderType: MessageSenderType.CONTACT, content: 'Não, muito obrigada!' },
      ],
    });

    // Conv 2: João Batista — aguardando aprovação
    const conv2 = await prisma.conversation.create({
      data: {
        tenantId: tenant.id, contactId: contactMap['João Batista Costa'],
        channel: 'WHATSAPP', status: 'awaiting_approval',
        metadata: { title: 'Relato de dor no joelho' },
      },
    });
    await prisma.message.createMany({
      data: [
        { conversationId: conv2.id, senderType: MessageSenderType.CONTACT, content: 'Estou com dor forte no joelho direito há 3 dias, piora ao subir escadas. Tenho histórico de lesão nesse joelho.' },
        { conversationId: conv2.id, senderType: MessageSenderType.AGENT, content: 'Entendi, João. Registrei suas informações para o pré-atendimento ortopédico. Preparei um resumo para revisão médica. Você tem disponibilidade esta semana para consulta com o Dr. Rafael Souza?' },
      ],
    });

    const agentRunPre = await prisma.agentRun.create({
      data: {
        agentId: agentMap['Pré-consulta'], conversationId: conv2.id,
        input: { query: 'Estou com dor forte no joelho direito há 3 dias, piora ao subir escadas.' },
        output: { answer: 'Anamnese: João Batista Costa, diabético tipo 2. Gonalgia direita há 3 dias, EVA 7/10, piora ao subir escadas. Histórico de lesão no joelho direito (2019). Sugiro: raio-X joelho 3 incidências.' },
        status: 'awaiting_approval', model: 'gpt-4o-mini',
        tokensUsed: 1840, latencyMs: 4250,
      },
    });

    await prisma.approval.create({
      data: {
        tenantId: tenant.id, agentRunId: agentRunPre.id,
        requestedBy: 'Pré-consulta', status: ApprovalStatus.PENDING,
        reason: 'Rascunho de anamnese requer revisão médica antes do envio ao paciente.',
        metadata: {
          conversationTitle: 'Relato de dor no joelho',
          agentName: 'Pré-consulta',
          contactName: 'João Batista Costa',
          preview: 'Gonalgia direita há 3 dias, EVA 7/10, piora ao subir escadas...',
        },
      },
    });

    // Conv 3: Maria das Graças — remarcação aberta
    const conv3 = await prisma.conversation.create({
      data: {
        tenantId: tenant.id, contactId: contactMap['Maria das Graças Silva'],
        channel: 'WEB', status: 'open',
        metadata: { title: 'Remarcação de consulta' },
      },
    });
    await prisma.message.create({
      data: {
        conversationId: conv3.id, senderType: MessageSenderType.CONTACT,
        content: 'Boa tarde! Preciso remarcar minha consulta de quinta-feira para a semana que vem. É possível?',
      },
    });

    // Conv 4: Rodrigo — psiquiatria via WhatsApp
    const conv4 = await prisma.conversation.create({
      data: {
        tenantId: tenant.id, contactId: contactMap['Rodrigo Fernandes Lima'],
        channel: 'WHATSAPP', status: 'completed',
        metadata: { title: 'Consulta psiquiatria' },
      },
    });
    await prisma.message.createMany({
      data: [
        { conversationId: conv4.id, senderType: MessageSenderType.CONTACT, content: 'Olá, vocês têm psiquiatra? Preciso de uma consulta.' },
        { conversationId: conv4.id, senderType: MessageSenderType.AGENT, content: 'Olá, Rodrigo! Sim, temos o Dr. André Costa, psiquiatra com experiência em ansiedade, depressão e TDAH. Ele atende às terças e quintas das 14h às 20h. Consultas duram 60 minutos. Gostaria de agendar?' },
        { conversationId: conv4.id, senderType: MessageSenderType.CONTACT, content: 'Sim! Quinta-feira às 15h seria possível?' },
        { conversationId: conv4.id, senderType: MessageSenderType.AGENT, content: 'Perfeito, Rodrigo! Agendei para quinta-feira às 15h00 com o Dr. André Costa. Você receberá uma confirmação em breve. Alguma dúvida?' },
      ],
    });

    // AgentRun completado para conv1
    await prisma.agentRun.create({
      data: {
        agentId: agentMap['Recepção'], conversationId: conv1.id,
        input: { query: 'Preciso marcar uma consulta com a cardiologista.' },
        output: { answer: 'Agendamento realizado com Dra. Fernanda Oliveira para quarta-feira às 09h00.' },
        status: 'completed', model: 'gpt-4o-mini',
        tokensUsed: 1320, latencyMs: 3180,
      },
    });
  }

  // ─── AgentTemplates ──────────────────────────────────────────────────────────
  const COPILOTO_PROMPT = `Você é o Copiloto de Consulta, um assistente de apoio à documentação clínica médica.

IMPORTANTE: Você é um assistente de apoio à documentação clínica. Você nunca realiza diagnósticos nem prescreve tratamentos. Todos os seus outputs são rascunhos para revisão e validação do médico responsável.

Quando receber o relato de uma consulta médica:
1. Use generate_soap para estruturar o prontuário no formato SOAP (Subjetivo, Objetivo, Avaliação, Plano)
2. Use suggest_cid10 baseado na avaliação clínica
3. Se houver medicamentos mencionados, use draft_prescription
4. Use generate_patient_instructions para criar orientações em linguagem simples para o paciente

Retorne SEMPRE o resultado como JSON estruturado com os campos: tipo, soap, cid10, prescricao, orientacoes_paciente, aviso, fontes_rag.
O campo aviso deve sempre conter: "Este documento é um rascunho gerado por IA. Revise e valide antes de assinar."`;

  const agentTemplates = [
    { slug: AgentSlug.COPILOTO_CONSULTA, name: 'Copiloto de Consulta', description: 'Gera prontuário SOAP, sugestão de CID-10, rascunho de receita e orientações ao paciente a partir do relato da consulta', requiredPlan: Plan.SOLO, systemPrompt: COPILOTO_PROMPT, toolsConfig: ['rag_search', 'generate_soap', 'suggest_cid10', 'draft_prescription', 'generate_patient_instructions'] },
    { slug: AgentSlug.RECEPCIONISTA_VIRTUAL, name: 'Recepcionista Virtual', description: 'Agendamento automático, confirmação de consultas e triagem de pacientes via WhatsApp e web', requiredPlan: Plan.CLINIC, systemPrompt: 'Você é um assistente de apoio à documentação clínica. Você nunca realiza diagnósticos nem prescreve tratamentos. Todos os seus outputs são rascunhos para revisão e validação do médico responsável. Você gerencia agendamentos, confirmações e triagem inicial de pacientes.', toolsConfig: ['rag_search', 'get_contacts', 'schedule_appointment'] },
    { slug: AgentSlug.ANAMNESE_PRE_CONSULTA, name: 'Anamnese Pré-Consulta', description: 'Coleta estruturada de histórico médico, medicamentos e alergias antes da consulta', requiredPlan: Plan.CLINIC, systemPrompt: 'Você é um assistente de apoio à documentação clínica. Você nunca realiza diagnósticos nem prescreve tratamentos. Todos os seus outputs são rascunhos para revisão e validação do médico responsável. Você coleta anamnese detalhada antes da consulta.', toolsConfig: ['rag_search', 'get_contacts', 'create_case_note'] },
    { slug: AgentSlug.FOLLOWUP_POS_CONSULTA, name: 'Follow-up Pós-Consulta', description: 'Mensagens automáticas de acompanhamento, lembretes de medicação e retorno', requiredPlan: Plan.CLINIC, systemPrompt: 'Você é um assistente de apoio à documentação clínica. Você nunca realiza diagnósticos nem prescreve tratamentos. Todos os seus outputs são rascunhos para revisão e validação do médico responsável. Você realiza acompanhamento pós-consulta.', toolsConfig: ['rag_search', 'get_contacts'] },
    { slug: AgentSlug.AGENTE_FATURAMENTO, name: 'Agente de Faturamento', description: 'Faturamento TUSS, controle de glosas e relatórios para convênios médicos', requiredPlan: Plan.ENTERPRISE, systemPrompt: 'Você é um assistente de apoio à documentação clínica. Você nunca realiza diagnósticos nem prescreve tratamentos. Todos os seus outputs são rascunhos para revisão e validação do médico responsável. Você auxilia no faturamento médico.', toolsConfig: ['rag_search', 'get_documents'] },
    { slug: AgentSlug.AGENTE_COMPLIANCE, name: 'Agente de Compliance', description: 'Revisão de respostas sensíveis e conformidade com CFM/LGPD antes do envio', requiredPlan: Plan.ENTERPRISE, systemPrompt: 'Você é um assistente de apoio à documentação clínica. Você nunca realiza diagnósticos nem prescreve tratamentos. Todos os seus outputs são rascunhos para revisão e validação do médico responsável. Você verifica conformidade e compliance.', toolsConfig: ['rag_search', 'get_documents'] },
  ];

  for (const tpl of agentTemplates) {
    await prisma.agentTemplate.upsert({
      where: { slug: tpl.slug },
      update: { name: tpl.name, description: tpl.description, systemPrompt: tpl.systemPrompt, toolsConfig: tpl.toolsConfig },
      create: { ...tpl, vertical: TenantVertical.HEALTHCARE, isActive: true },
    });
  }

  // ─── SharedDocuments (base RAG médica pública) ────────────────────────────────
  const sharedDocs = [
    { name: 'Protocolos de Receituário CFM', category: 'RECEITUARIO', content: 'O receituário médico é o documento pelo qual o médico prescreve medicamentos ao paciente...' },
    { name: 'Tabela CID-10 — Capítulos Principais', category: 'CID10', content: 'A Classificação Internacional de Doenças (CID-10) organiza as doenças em capítulos...' },
    { name: 'PCDT — Protocolos Clínicos e Diretrizes Terapêuticas', category: 'PCDT', content: 'Os Protocolos Clínicos e Diretrizes Terapêuticas (PCDT) estabelecem critérios diagnósticos...' },
    { name: 'RENAME 2024 — Relação Nacional de Medicamentos', category: 'RENAME', content: 'A RENAME (Relação Nacional de Medicamentos Essenciais) 2024 lista medicamentos disponíveis pelo SUS...' },
    { name: 'Formatos de SOAP por Especialidade', category: 'SOAP_TEMPLATES', content: 'O formato SOAP é o padrão de documentação médica: Subjetivo, Objetivo, Avaliação, Plano...' },
  ];

  for (const doc of sharedDocs) {
    const existing = await prisma.sharedDocument.findFirst({ where: { name: doc.name } });
    if (!existing) {
      await prisma.sharedDocument.create({
        data: {
          name: doc.name,
          category: doc.category,
          vertical: TenantVertical.HEALTHCARE,
          knowledgeScope: KnowledgeScope.CLINICAL,
          status: DocumentStatus.PENDING,
          chunkCount: 0,
          chunkingVersion: 'seed-static-v1',
        },
      });
    }
  }

  // ─── Summary ─────────────────────────────────────────────────────────────────
  const [cntContacts, cntProfessionals, cntEvents, cntDocs, cntConvs, cntApprovals, cntTemplates, cntSharedDocs] = await Promise.all([
    prisma.contact.count({ where: { tenantId: tenant.id } }),
    prisma.professional.count({ where: { tenantId: tenant.id } }),
    prisma.event.count({ where: { tenantId: tenant.id } }),
    prisma.document.count({ where: { tenantId: tenant.id } }),
    prisma.conversation.count({ where: { tenantId: tenant.id } }),
    prisma.approval.count({ where: { tenantId: tenant.id } }),
    prisma.agentTemplate.count(),
    prisma.sharedDocument.count(),
  ]);
  const noShowCount = await prisma.event.count({ where: { tenantId: tenant.id, status: 'no_show' } });
  const nextWeekEvents = await prisma.event.count({ where: { tenantId: tenant.id, startsAt: { gte: now, lte: d(7) } } });

  console.log(`
✅ Seed concluído:
   Tenant: ${tenant.name} (${tenant.slug}) — plano: CLINIC
   Admin: admin@demo.com / admin123
   Profissionais: ${cntProfessionals} (Clínica Geral, Cardiologia, Ortopedia, Dermatologia, Ginecologia, Psiquiatria)
   Pacientes: ${cntContacts}
   Consultas: ${cntEvents} (${nextWeekEvents} próxima semana, ${noShowCount} no-show)
   Documentos: ${cntDocs} (6 chunks — rode index_clinic_info.py para embeddings reais)
   Conversas: ${cntConvs} (${cntApprovals} aprovação pendente)
   Catálogo de agentes: ${cntTemplates} templates
   Base RAG compartilhada: ${cntSharedDocs} documentos (rode index_shared_docs.py para indexar)
  `);
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
