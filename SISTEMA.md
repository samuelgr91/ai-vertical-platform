# AI Vertical Platform — Documentação do Sistema

## O que é

Plataforma SaaS multi-tenant de agentes de IA especializados por nicho de mercado (verticais). O objetivo é permitir que clínicas, escritórios, contabilidades e outras empresas usem agentes de IA treinados na sua própria base de documentos para automatizar atendimento, triagem, follow-up e geração de documentos — com supervisão humana integrada no fluxo.

O primeiro nicho implementado é **healthcare** (clínicas médicas). A plataforma foi construída para escalar para outros nichos sem alterar o código-base, apenas via configuração.

---

## Arquitetura geral

```
┌─────────────────────────────────────────────────────────────┐
│                        USUÁRIO (Browser)                     │
│                  React 19 + TanStack Router                  │
│                      localhost:5173                          │
└───────────────────────────┬─────────────────────────────────┘
                            │ HTTP / REST
                            ▼
┌─────────────────────────────────────────────────────────────┐
│                    CORE API (NestJS 11)                      │
│              TypeScript · Prisma · JWT Auth                  │
│                      localhost:3000                          │
│                                                             │
│  TenantsModule   AgentsModule   ConversationsModule          │
│  UsersModule     DocumentsModule  ApprovalsModule            │
│  ContactsModule  EventsModule   NotificationsModule          │
│  WebhooksModule  MailModule     StorageModule                │
│  ReportsModule   DashboardModule  SearchModule               │
└────────────┬──────────────────────────┬────────────────────┘
             │ HTTP (120s timeout)       │ Prisma ORM
             ▼                          ▼
┌─────────────────────┐    ┌──────────────────────────────────┐
│   AI SERVICE        │    │         PostgreSQL 16             │
│   Python · FastAPI  │    │    com extensão pgvector          │
│   localhost:8000    │    │         localhost:5433            │
│                     │    │                                   │
│  /rag/index         │    │  Todos os modelos de negócio      │
│  /rag/query         │    │  + document_chunks (vetores)      │
│  /agents/run        │    └──────────────────────────────────┘
│                     │
│  LangGraph ReAct    │    ┌──────────────────────────────────┐
│  LangChain OpenAI   │    │           Redis 7                 │
│  pgvector search    │    │         localhost:6379            │
└──────────┬──────────┘    └──────────────────────────────────┘
           │ HTTPS
           ▼
┌─────────────────────┐    ┌──────────────────────────────────┐
│     OpenAI API      │    │       Cloudinary (Storage)        │
│  gpt-4o-mini        │    │   Documentos, uploads, arquivos   │
│  text-embedding-    │    │         25 GB gratuito            │
│  3-small            │    └──────────────────────────────────┘
└─────────────────────┘
```

---

## Tecnologias

### Frontend — `apps/web`

| Tecnologia | Versão | Uso |
|---|---|---|
| React | 19.2 | UI |
| Vite | 7.3 | Build/dev server |
| TanStack Router | 1.168 | Roteamento file-based |
| TanStack Query | 5.83 | Cache e fetching |
| TailwindCSS | 4.2 | Estilos |
| Radix UI | latest | Componentes headless |
| Recharts | latest | Gráficos do dashboard |
| Lucide React | 0.575 | Ícones |
| React Hook Form + Zod | 7.x / 3.x | Formulários e validação |
| TypeScript | 5.8 | Tipagem |

### Backend API — `apps/api`

| Tecnologia | Versão | Uso |
|---|---|---|
| NestJS | 11.0 | Framework HTTP |
| TypeScript | 5.7 | Linguagem |
| Prisma | 7.8 | ORM + migrations |
| PostgreSQL | 16 + pgvector | Banco de dados principal |
| JWT + Passport | 11.x | Autenticação |
| Cloudinary | 2.10 | Storage de arquivos (cloud) |
| Nodemailer | 8.x | E-mail (SMTP/Gmail) |
| AWS S3 SDK | 3.x | Alternativa de storage (R2) |
| Swagger | 11.x | Documentação da API (`/api/docs`) |

### AI Service — `apps/ai-service`

| Tecnologia | Versão | Uso |
|---|---|---|
| Python | 3.11+ | Linguagem |
| FastAPI | 0.115 | Framework HTTP async |
| LangGraph | 0.3.5 | Orquestrador dos agentes (ReAct) |
| LangChain OpenAI | 0.3.18 | Integração com GPT |
| OpenAI SDK | ≥1.68 | Embeddings + Chat |
| asyncpg | 0.30 | Conexão async ao PostgreSQL |
| pgvector | 0.3.6 | Busca por similaridade vetorial |
| tiktoken | 0.8 | Tokenização para chunking |
| pypdf | 5.1 | Extração de texto de PDFs |
| python-docx | 1.1.2 | Extração de texto de .docx |

### Infraestrutura

| Serviço | Imagem | Uso |
|---|---|---|
| PostgreSQL | pgvector/pgvector:pg16 | Banco + vetores |
| Redis | redis:7 | Cache/filas (reservado) |
| Docker Compose | — | Orquestração local |

---

## Banco de dados — modelos principais

```
Tenant (empresa/clínica)
  ├── User (membros da equipe)
  ├── Role / Permission (controle de acesso)
  ├── Contact (pacientes, clientes)
  ├── Professional (médicos, advogados)
  ├── CaseRecord (prontuários, processos)
  ├── Event (agenda, consultas)
  ├── Document (arquivos indexados)
  │     └── DocumentChunk (chunks com vetor 1536-dim)
  ├── Conversation (atendimentos WEB/WHATSAPP/EMAIL)
  │     └── Message (mensagens trocadas)
  ├── Agent (configuração dos agentes IA)
  │     └── AgentRun (histórico de execuções)
  │           └── ToolCall (ferramentas chamadas)
  ├── Approval (aprovações humanas pendentes)
  ├── Notification (alertas em tempo real)
  └── AuditLog (auditoria de ações)
```

**Verticais suportadas:** `GENERIC`, `HEALTHCARE`, `LEGAL`, `ACCOUNTING`, `REAL_ESTATE`, `EDUCATION`, `LOGISTICS`

---

## Pipeline RAG (Retrieval-Augmented Generation)

O RAG é o que permite que o agente responda com base nos documentos da clínica/empresa.

```
1. UPLOAD
   PDF / DOCX / TXT enviado pelo admin
           ↓
2. EXTRAÇÃO DE TEXTO
   pypdf (PDF) · python-docx (Word) · UTF-8 (texto)
           ↓
3. CHUNKING
   512 tokens por chunk · 64 tokens de overlap
   (um PDF de 200 páginas gera ~500 chunks)
           ↓
4. EMBEDDINGS
   OpenAI text-embedding-3-small
   1536 dimensões por chunk
   Custo: ~$0.02 por 1 milhão de tokens
           ↓
5. ARMAZENAMENTO
   Tabela document_chunks no PostgreSQL (pgvector)
   Indexado por tenant_id
           ↓
QUANDO O AGENTE RESPONDE:
   Query do usuário → embedding → cosine similarity
   → top-4 chunks mais relevantes → contexto para o LLM
   → GPT-4o-mini gera resposta fundamentada no documento
   → retorna resposta + fontes usadas
```

---

## Agentes de IA — como funcionam

O orquestrador é **LangGraph** com o padrão **ReAct** (Reasoning + Acting):

```
Input do usuário
      ↓
LLM raciocina: "Preciso buscar no documento"
      ↓
Chama ferramenta: rag_search("protocolo pós-operatório")
      ↓
Ferramenta executa: embed → pgvector → top-4 chunks
      ↓
LLM lê chunks e raciocina novamente
      ↓
Se precisa de mais info → chama ferramenta de novo
      ↓
LLM formula resposta final
      ↓
Se requires_approval → cria Approval → notifica admin
Se não → status completed → notificação de conclusão
```

### Ferramentas disponíveis hoje

| Ferramenta | O que faz |
|---|---|
| `rag_search(query)` | Busca semântica nos documentos indexados do tenant |
| `get_documents()` | Lista documentos disponíveis na base |

### Agentes pré-configurados (healthcare)

| Agente | Função | Requer aprovação |
|---|---|---|
| Recepção | Atendimento inicial, dúvidas gerais | Não |
| Pré-consulta | Coleta de anamnese, preparo de protocolo | Sim |
| Follow-up | Mensagens pós-consulta baseadas em protocolo | Sim |
| Compliance | Revisão de respostas contra diretrizes | Não |

---

## Fluxo de aprovação humana

Agentes configurados com `approvalRequired: true` nunca enviam a resposta diretamente. O fluxo é:

```
Agente gera resposta
        ↓
Status: awaiting_approval
        ↓
Approval criada no banco (PENDING)
        ↓
Notificação aparece no sino do admin
        ↓
Admin lê resposta em /approvals
        ↓
Aprova → resposta liberada / Rejeita → descartada
```

---

## Páginas do sistema

| Página | Rota | Função |
|---|---|---|
| Dashboard | `/` | KPIs: casos, agentes, tokens, receita |
| Inbox | `/inbox` | CRM de conversas (WEB, WhatsApp, e-mail) |
| Contatos | `/contacts` | Gestão de pacientes/clientes |
| Casos | `/cases` | Prontuários, processos, registros |
| Agenda | `/events` | Calendário de eventos e consultas |
| Documentos | `/documents` | Upload e status de indexação RAG |
| Base de conhecimento | `/knowledge` | Busca semântica nos documentos |
| Chat com IA | `/chat` | Chat direto com o pipeline RAG |
| Agentes | `/agents` | Criar/editar agentes, disparar execuções, ver histórico |
| Aprovações | `/approvals` | Fila de respostas aguardando revisão humana |
| Relatórios | `/reports` | Uso de IA, tokens, exportação CSV |
| Config. tenant | `/settings/tenant` | Nome, tom de voz, canais, WhatsApp API |
| Config. vertical | `/settings/vertical` | Pack de agentes do nicho |
| Equipe | `/settings/team` | Convidar membros, definir papéis |

---

## Autenticação e multi-tenancy

- JWT global — todas as rotas exigem token exceto `/auth/login` e webhooks
- Cada usuário pertence a um tenant
- Todas as queries no banco filtram por `tenantId` — isolamento total entre empresas
- Convite de membros via e-mail com senha temporária (SMTP/Gmail)

---

## Integrações externas

| Serviço | Status | Uso |
|---|---|---|
| OpenAI | Configurado | Chat (gpt-4o-mini) + Embeddings (text-embedding-3-small) |
| Cloudinary | Configurado | Storage de documentos e uploads |
| Gmail SMTP | Configurado | E-mail de convite de equipe |
| WhatsApp Business API | Pendente config. | Receber/enviar mensagens via Meta |

---

## Como rodar localmente

```bash
# 1. Subir infraestrutura (PostgreSQL + Redis)
docker compose up -d postgres redis

# 2. Instalar dependências
pnpm install

# 3. Rodar migrations e seed
cd apps/api
npx prisma migrate dev
npx prisma db seed

# 4. Subir API NestJS (porta 3000)
pnpm dev   # na raiz, ou:
cd apps/api && pnpm start:dev

# 5. Subir AI Service (porta 8000)
cd apps/ai-service
pip install -r requirements.txt
uvicorn main:app --port 8000 --reload

# 6. Subir frontend (porta 5173)
cd apps/web && pnpm dev
```

**Variáveis por processo:**

- `apps/api/.env`: banco, Redis, Core↔AI e configuração comum do worker;
- `apps/api/.env.api`: JWT, assinatura do webhook, storage e SMTP;
- `apps/ai-service/.env`: OpenAI, modelos, banco e URL do Core;
- `apps/web/.env`: somente valores públicos `VITE_*`.

Consulte `docs/ENVIRONMENT.md` para precedência e propriedade de cada
credencial. Segredos reais nunca devem ser versionados.

---

## O que falta implementar

| Funcionalidade | Complexidade | Impacto |
|---|---|---|
| WhatsApp: enviar resposta de volta | Média | Alto — fecha o loop do chatbot |
| Histórico de conversa no agente | Baixa | Alto — agente lembra contexto anterior |
| Streaming de resposta (SSE) | Média | Médio — UX mais fluida |
| Novas ferramentas (agendar, enviar e-mail) | Média | Alto — agente faz ações reais |
| Outros nichos (legal, contabilidade) | Baixa | Alto — expansão do produto |
| Busca web (Tavily) | Baixa | Médio — agente acessa info externa |

---

## Custos estimados (produção pequena)

| Serviço | Uso estimado | Custo |
|---|---|---|
| OpenAI GPT-4o-mini | 100 runs/dia × 2k tokens | ~$1/mês |
| OpenAI Embeddings | 1.000 documentos indexados | ~$0.05 único |
| Cloudinary | Até 25 GB | Gratuito |
| Gmail SMTP | Até 500 e-mails/dia | Gratuito |
| PostgreSQL + Redis | Docker local / VPS | $0 local / ~$10/mês VPS |
