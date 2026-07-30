# Fase 4 — Banco de dados, Prisma e schema multi-tenant

## Objetivo

Conectar o Core API NestJS ao PostgreSQL usando Prisma ORM e criar o schema inicial multi-tenant da plataforma.

## Tecnologias

- PostgreSQL
- Prisma ORM
- Prisma Client
- NestJS
- Docker Compose

## Entregáveis

- Prisma instalado
- schema.prisma criado
- migration inicial criada
- PrismaService configurado
- PrismaModule global criado
- endpoint GET /api/db/status
- seed inicial com tenant demo
- endpoint GET /api/tenants

## Modelos criados

- Tenant
- User
- Role
- Permission
- UserRole
- RolePermission
- Contact
- Professional
- CaseRecord
- Event
- Document
- DocumentChunk
- Conversation
- Message
- Agent
- AgentRun
- ToolCall
- Approval
- AuditLog

## Critério de conclusão

A fase estará concluída quando:

1. `pnpm prisma migrate dev` executar sem erro.
2. `pnpm prisma studio` mostrar as tabelas.
3. `GET /api/db/status` retornar `database: connected`.
4. `pnpm prisma db seed` criar o tenant demo.
5. `GET /api/tenants` listar o tenant demo.
