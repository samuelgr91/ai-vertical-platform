import { config } from 'dotenv';
import { resolve } from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../src/generated/prisma/client';
import { TenantVertical, DocumentStatus, MessageSenderType, ApprovalStatus, Plan, AgentSlug } from '../src/generated/prisma/enums';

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
  const tenant = await prisma.tenant.upsert({
    where: { slug: 'demo-healthcare' },
    update: { name: 'Clínica São Lucas' },
    create: { name: 'Clínica São Lucas', slug: 'demo-healthcare', vertical: TenantVertical.HEALTHCARE },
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
      // Update allowedTools to include new tools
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
  for (const [pName, pEmail, pPhone, pMeta] of [
    ['Dr. Carlos Mendes', 'carlos.mendes@clinica.com', '(11) 3000-1001', { crm: 'CRM 45821/SP', specialty: 'Clínico Geral' }],
    ['Dra. Fernanda Oliveira', 'fernanda.oliveira@clinica.com', '(11) 3000-1002', { crm: 'CRM 67234/SP', specialty: 'Cardiologista' }],
    ['Dr. Rafael Souza', 'rafael.souza@clinica.com', '(11) 3000-1003', { crm: 'CRM 89045/SP', specialty: 'Ortopedista' }],
  ] as const) {
    const exists = await prisma.professional.findFirst({ where: { tenantId: tenant.id, name: pName } });
    if (!exists) {
      await prisma.professional.create({ data: { tenantId: tenant.id, name: pName, email: pEmail, phone: pPhone, metadata: pMeta } });
    }
  }

  // Re-fetch professionals if upsert used dummy IDs
  const [profMendes, profOliveira, profSouza] = await Promise.all([
    prisma.professional.findFirst({ where: { tenantId: tenant.id, name: 'Dr. Carlos Mendes' } }),
    prisma.professional.findFirst({ where: { tenantId: tenant.id, name: 'Dra. Fernanda Oliveira' } }),
    prisma.professional.findFirst({ where: { tenantId: tenant.id, name: 'Dr. Rafael Souza' } }),
  ]);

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
  if (existingEventsCount === 0 && profMendes && profOliveira && profSouza) {
    await prisma.event.createMany({
      data: [
        // Próxima semana — scheduled
        { tenantId: tenant.id, title: 'Consulta Clínica Geral', type: 'consulta', startsAt: d(1, 9, 0), endsAt: d(1, 9, 30), contactId: contactMap['Ana Paula Ferreira'], professionalId: profMendes.id, status: 'scheduled' },
        { tenantId: tenant.id, title: 'Consulta Cardiológica', type: 'consulta', startsAt: d(1, 14, 0), endsAt: d(1, 14, 45), contactId: contactMap['Carlos Eduardo Souza'], professionalId: profOliveira.id, status: 'scheduled' },
        { tenantId: tenant.id, title: 'Consulta Ortopedia', type: 'consulta', startsAt: d(2, 10, 0), endsAt: d(2, 10, 30), contactId: contactMap['Marcos Vinicius Teixeira'], professionalId: profSouza.id, status: 'scheduled' },
        { tenantId: tenant.id, title: 'Retorno Clínica Geral', type: 'retorno', startsAt: d(3, 9, 30), endsAt: d(3, 10, 0), contactId: contactMap['Roberto Alves Nunes'], professionalId: profMendes.id, status: 'scheduled' },
        { tenantId: tenant.id, title: 'Pré-natal', type: 'consulta', startsAt: d(4, 11, 0), endsAt: d(4, 11, 30), contactId: contactMap['Patrícia Gomes Mendes'], professionalId: profMendes.id, status: 'scheduled' },
        // Confirmadas
        { tenantId: tenant.id, title: 'Consulta Cardiológica', type: 'consulta', startsAt: d(2, 14, 30), endsAt: d(2, 15, 15), contactId: contactMap['Ricardo Henrique Castro'], professionalId: profOliveira.id, status: 'confirmed' },
        { tenantId: tenant.id, title: 'Consulta Ortopedia', type: 'consulta', startsAt: d(5, 9, 0), endsAt: d(5, 9, 30), contactId: contactMap['Eduardo Luiz Cardoso'], professionalId: profSouza.id, status: 'confirmed' },
        { tenantId: tenant.id, title: 'Retorno Cardiológico', type: 'retorno', startsAt: d(6, 15, 0), endsAt: d(6, 15, 45), contactId: contactMap['Juliana Aparecida Lopes'], professionalId: profOliveira.id, status: 'confirmed' },
        // Pendentes
        { tenantId: tenant.id, title: 'Consulta Clínica Geral', type: 'consulta', startsAt: d(7, 10, 30), endsAt: d(7, 11, 0), contactId: contactMap['Sandra Regina Martins'], professionalId: profMendes.id, status: 'pending' },
        { tenantId: tenant.id, title: 'Consulta Ortopedia', type: 'consulta', startsAt: d(7, 16, 0), endsAt: d(7, 16, 30), contactId: contactMap['Fernanda Lima Rocha'], professionalId: profSouza.id, status: 'pending' },
        // No-show (passado)
        { tenantId: tenant.id, title: 'Consulta Clínica Geral', type: 'consulta', startsAt: d(-7, 10, 0), endsAt: d(-7, 10, 30), contactId: contactMap['Antônio José Barbosa'], professionalId: profMendes.id, status: 'no_show' },
        { tenantId: tenant.id, title: 'Retorno Ortopedia', type: 'retorno', startsAt: d(-3, 14, 0), endsAt: d(-3, 14, 30), contactId: contactMap['Beatriz Helena Correia'], professionalId: profSouza.id, status: 'no_show' },
      ],
      skipDuplicates: true,
    });
  }

  // ─── Documents ──────────────────────────────────────────────────────────────
  const docCardio = await prisma.document.upsert({
    where: { id: '10000000-0000-0000-0000-000000000001' },
    update: {},
    create: {
      id: '10000000-0000-0000-0000-000000000001',
      tenantId: tenant.id,
      title: 'Protocolo de Anamnese Cardiovascular',
      documentType: 'pdf',
      status: DocumentStatus.PROCESSED,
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
      storageUrl: 'https://res.cloudinary.com/dbt5xxaqn/image/upload/v1/ai-vertical/placeholder-ortho.pdf',
      metadata: { pages: 8, source: 'seed' },
    },
  });

  // ─── Document Chunks (raw SQL para suporte a vector) ─────────────────────────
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

  for (const chunk of chunksCardio) {
    await prisma.$executeRaw`
      INSERT INTO document_chunks (id, "tenantId", "documentId", "chunkIndex", content, embedding, "createdAt", "updatedAt")
      VALUES (
        ${chunk.id}::uuid, ${tenant.id}::uuid, ${docCardio.id}::uuid,
        ${chunk.idx}, ${chunk.content},
        ${zeroVector}::vector,
        NOW(), NOW()
      ) ON CONFLICT (id) DO NOTHING
    `;
  }
  for (const chunk of chunksOrtho) {
    await prisma.$executeRaw`
      INSERT INTO document_chunks (id, "tenantId", "documentId", "chunkIndex", content, embedding, "createdAt", "updatedAt")
      VALUES (
        ${chunk.id}::uuid, ${tenant.id}::uuid, ${docOrtho.id}::uuid,
        ${chunk.idx}, ${chunk.content},
        ${zeroVector}::vector,
        NOW(), NOW()
      ) ON CONFLICT (id) DO NOTHING
    `;
  }

  // ─── Conversas + Mensagens ──────────────────────────────────────────────────
  const existingConvsCount = await prisma.conversation.count({ where: { tenantId: tenant.id } });
  if (existingConvsCount === 0) {
    // Conv 1: Ana Paula — completed
    const conv1 = await prisma.conversation.create({
      data: {
        tenantId: tenant.id, contactId: contactMap['Ana Paula Ferreira'],
        channel: 'WEB', status: 'completed',
        metadata: { title: 'Dúvidas sobre consulta cardiológica' },
      },
    });
    await prisma.message.createMany({
      data: [
        { conversationId: conv1.id, senderType: MessageSenderType.CONTACT, content: 'Olá, queria saber como devo me preparar para a consulta cardiológica amanhã.' },
        { conversationId: conv1.id, senderType: MessageSenderType.AGENT, content: 'Olá, Ana Paula! Para sua consulta cardiológica de amanhã, recomendo estar em jejum de 4 horas antes, trazer exames anteriores (ECG, ecocardiograma, exames de sangue recentes) e a lista de medicamentos em uso. Evite cafeína no dia da consulta. Chegue 15 minutos antes para aferição da pressão arterial em repouso.', metadata: { agent: 'Recepção', sources: [{ documentId: docCardio.id, title: 'Protocolo de Anamnese Cardiovascular' }] } },
        { conversationId: conv1.id, senderType: MessageSenderType.CONTACT, content: 'Perfeito, muito obrigada!' },
      ],
    });

    // Conv 2: João Batista — awaiting_approval
    const conv2 = await prisma.conversation.create({
      data: {
        tenantId: tenant.id, contactId: contactMap['João Batista Costa'],
        channel: 'WEB', status: 'awaiting_approval',
        metadata: { title: 'Relato de dor no joelho' },
      },
    });
    await prisma.message.createMany({
      data: [
        { conversationId: conv2.id, senderType: MessageSenderType.CONTACT, content: 'Estou com dor forte no joelho direito há 3 dias, piora ao subir escadas. Tenho histórico de lesão nesse joelho.' },
        { conversationId: conv2.id, senderType: MessageSenderType.AGENT, content: 'Entendi, João. Coletei suas informações para o pré-atendimento ortopédico. Estou preparando um rascunho de anamnese com base nos seus sintomas e histórico para revisão médica antes de encaminhar.', metadata: { agent: 'Pré-consulta' } },
      ],
    });

    // AgentRun para conv2 (awaiting_approval)
    const agentRunPre = await prisma.agentRun.create({
      data: {
        agentId: agentMap['Pré-consulta'], conversationId: conv2.id,
        input: { query: 'Estou com dor forte no joelho direito há 3 dias, piora ao subir escadas.' },
        output: { answer: 'Anamnese coletada: Paciente João Batista Costa, 45 anos, diabético tipo 2. Queixa principal: gonalgia direita há 3 dias, EVA 7/10, piora ao subir escadas e em agachamento. Histórico de lesão prévia no joelho direito (2019). Sugiro: raio-X do joelho direito em 3 incidências, avaliação de meniscos e ligamentos.' },
        status: 'awaiting_approval', model: 'gpt-4o-mini',
        tokensUsed: 1840, latencyMs: 4250,
      },
    });
    await prisma.toolCall.create({
      data: {
        agentRunId: agentRunPre.id, toolName: 'rag_search',
        input: { query: 'protocolo avaliação ortopédica joelho dor' },
        output: { result: 'Orientações Pós-Consulta Ortopédica: chunk 0 — avaliação inicial...' },
        status: 'success',
      },
    });

    // Approval linked to conv2
    await prisma.approval.create({
      data: {
        tenantId: tenant.id, agentRunId: agentRunPre.id,
        requestedBy: 'Pré-consulta', status: ApprovalStatus.PENDING,
        reason: 'Rascunho de anamnese requer revisão médica antes do envio ao paciente.',
        metadata: {
          conversationTitle: 'Relato de dor no joelho',
          agentName: 'Pré-consulta',
          contactName: 'João Batista Costa',
          preview: 'Anamnese coletada: Paciente João Batista Costa, 45 anos, diabético tipo 2. Queixa principal: gonalgia direita há 3 dias, EVA 7/10, piora ao subir escadas...',
        },
      },
    });

    // Conv 3: Maria das Graças — open, sem resposta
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

    // AgentRun completed para conv1
    const agentRunRec = await prisma.agentRun.create({
      data: {
        agentId: agentMap['Recepção'], conversationId: conv1.id,
        input: { query: 'Como devo me preparar para a consulta cardiológica amanhã?' },
        output: { answer: 'Para sua consulta cardiológica de amanhã, recomendo estar em jejum de 4 horas antes, trazer exames anteriores e a lista de medicamentos.' },
        status: 'completed', model: 'gpt-4o-mini',
        tokensUsed: 1320, latencyMs: 3180,
      },
    });
    await prisma.toolCall.createMany({
      data: [
        { agentRunId: agentRunRec.id, toolName: 'rag_search', input: { query: 'preparo consulta cardiológica' }, output: { result: 'Protocolo de Anamnese Cardiovascular: chunk 0...' }, status: 'success' },
        { agentRunId: agentRunRec.id, toolName: 'rag_search', input: { query: 'jejum exames cardiológicos' }, output: { result: 'Protocolo de Anamnese Cardiovascular: chunk 1...' }, status: 'success' },
      ],
    });
  }

  // ─── AgentTemplates (catálogo de produto) ────────────────────────────────────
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
    { name: 'Protocolos de Receituário CFM', category: 'RECEITUARIO', content: 'O receituário médico é o documento pelo qual o médico prescreve medicamentos ao paciente. O Conselho Federal de Medicina (CFM) estabelece normas para receituários simples, especiais (para psicotrópicos e antibióticos de uso restrito), de alto custo e manipulados. O receituário simples é utilizado para medicamentos comuns. O receituário especial em duas vias (cor azul) é obrigatório para substâncias sujeitas a controle especial (psicotrópicos, benzodiazepínicos). A Portaria SVS/MS 344/98 regulamenta os medicamentos sujeitos a controle especial. Todo receituário deve conter: identificação do médico (nome, CRM, endereço), identificação do paciente, data, nome do medicamento, concentração, forma farmacêutica, posologia, quantidade e assinatura.' },
    { name: 'Tabela CID-10 — Capítulos Principais', category: 'CID10', content: 'A Classificação Internacional de Doenças (CID-10) organiza as doenças em capítulos. Capítulo I (A00-B99): Doenças infecciosas e parasitárias. Capítulo II (C00-D48): Neoplasias. Capítulo III (D50-D89): Doenças do sangue. Capítulo IV (E00-E90): Doenças endócrinas, nutricionais e metabólicas — inclui diabetes mellitus (E10-E14), hipotireoidismo (E03), hipercolesterolemia (E78). Capítulo V (F00-F99): Transtornos mentais — inclui depressão (F32-F33), ansiedade (F41), transtorno bipolar (F31). Capítulo VI (G00-G99): Doenças do sistema nervoso. Capítulo VII (H00-H59): Doenças do olho. Capítulo IX (I00-I99): Doenças do aparelho circulatório — inclui hipertensão arterial (I10), insuficiência cardíaca (I50), infarto (I21). Capítulo X (J00-J99): Doenças do aparelho respiratório — inclui asma (J45), DPOC (J44), pneumonia (J18). Capítulo XI (K00-K93): Doenças do aparelho digestivo. Capítulo XIII (M00-M99): Doenças do sistema osteomuscular — inclui lombalgia (M54.5), artrose (M15-M19). Capítulo XIV (N00-N99): Doenças do aparelho geniturinário. Capítulo XV (O00-O99): Gravidez, parto e puerpério.' },
    { name: 'PCDT — Protocolos Clínicos e Diretrizes Terapêuticas', category: 'PCDT', content: 'Os Protocolos Clínicos e Diretrizes Terapêuticas (PCDT) são documentos que estabelecem critérios para o diagnóstico de doenças e tratamentos preconizados pelo Ministério da Saúde do Brasil. Principais PCDT em uso: Hipertensão Arterial Sistêmica — primeira linha: IECA ou BRA + diurético tiazídico + bloqueador de canal de cálcio. Meta pressórica < 140/90 mmHg. Diabetes Mellitus tipo 2 — primeira linha: metformina + mudanças no estilo de vida. Hipotireoidismo — levotiroxina sódica, dose ajustada pelo TSH. Asma — classificação em intermitente, persistente leve, moderada e grave. Tratamento com broncodilatador de curta ação (salbutamol) e corticoide inalatório. Depressão — ISRS como primeira linha (sertralina, fluoxetina, escitalopram). Mínimo 6 meses de tratamento após remissão. Hipercolesterolemia — estatinas (sinvastatina, atorvastatina) como primeira escolha, com meta de LDL conforme risco cardiovascular.' },
    { name: 'RENAME 2024 — Relação Nacional de Medicamentos', category: 'RENAME', content: 'A RENAME (Relação Nacional de Medicamentos Essenciais) 2024 lista os medicamentos disponíveis pelo SUS. Antibióticos essenciais: amoxicilina 250mg/5ml e 500mg cápsulas, amoxicilina + clavulanato, azitromicina 500mg, ciprofloxacino 500mg, metronidazol 250mg e 400mg. Anti-hipertensivos: enalapril 5mg e 10mg, losartana potássica 50mg, anlodipino 5mg e 10mg, hidroclorotiazida 25mg. Antidiabéticos: metformina 500mg e 850mg, glibenclamida 5mg, insulina NPH e Regular. Analgésicos/Anti-inflamatórios: ibuprofeno 300mg e 600mg, paracetamol 500mg, dipirona 500mg, ácido acetilsalicílico 100mg e 500mg. Antiasmáticos: salbutamol 100mcg inalador, budesonida 200mcg, formoterol+budesonida. Antidepressivos/Ansiolíticos: sertralina 50mg e 100mg, fluoxetina 20mg, amitriptilina 25mg, diazepam 5mg e 10mg (controle especial). Estatinas: sinvastatina 20mg e 40mg, atorvastatina 10mg, 20mg e 40mg.' },
    { name: 'Formatos de SOAP por Especialidade', category: 'SOAP_TEMPLATES', content: 'O formato SOAP é o padrão de documentação médica. S — Subjetivo: queixa principal do paciente, história da doença atual, revisão de sistemas, histórico médico, medicamentos em uso, alergias, histórico familiar e social. O — Objetivo: sinais vitais (PA, FC, FR, temperatura, SpO2, peso, altura, IMC), exame físico detalhado por sistemas, resultados de exames laboratoriais e de imagem recentes. A — Avaliação/Assessment: hipóteses diagnósticas principais e diferenciais, evolução de condições crônicas, raciocínio clínico. P — Plano: medicamentos prescritos com dose e posologia, exames solicitados, encaminhamentos, orientações ao paciente, retorno. Cardiologia SOAP: Subjetivo inclui dor torácica (caráter, irradiação, fatores de piora/melhora), dispneia, palpitações, síncope. Objetivo inclui ausculta cardíaca, pulsos periféricos, edema. Ortopedia SOAP: Subjetivo inclui dor musculoesquelética (EVA), limitação funcional. Objetivo inclui amplitude de movimento, testes especiais ortopédicos. Psiquiatria SOAP: Subjetivo inclui humor, sono, apetite, ideação suicida. Objetivo inclui exame do estado mental.' },
  ];

  for (const doc of sharedDocs) {
    const existing = await prisma.sharedDocument.findFirst({ where: { name: doc.name } });
    if (!existing) {
      await prisma.sharedDocument.create({
        data: { name: doc.name, category: doc.category, vertical: TenantVertical.HEALTHCARE, status: DocumentStatus.PENDING, chunkCount: 0 },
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
   Tenant: ${tenant.name} (${tenant.slug}) — plano: SOLO
   Admin: admin@demo.com / admin123
   Profissionais: ${cntProfessionals}
   Pacientes: ${cntContacts}
   Consultas: ${cntEvents} (${nextWeekEvents} próxima semana, ${noShowCount} no-show)
   Documentos indexados: ${cntDocs} (6 chunks)
   Conversas: ${cntConvs} (${cntApprovals} aprovação pendente)
   Catálogo de agentes: ${cntTemplates} templates
   Base RAG compartilhada: ${cntSharedDocs} documentos (aguardando indexação)
  `);
}

main()
  .catch((e) => { console.error(e); process.exit(1); })
  .finally(() => prisma.$disconnect());
