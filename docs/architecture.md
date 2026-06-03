# AI Vertical Platform — Arquitetura

## Objetivo

Criar uma plataforma base de IA vertical multi-tenant, reutilizável para diferentes nichos.

O primeiro vertical será Healthcare, mas o core deve servir futuramente para Legal, Accounting, Real Estate e Education.

## Estrutura

- apps/web: frontend vindo do Lovable
- apps/api: Core API em NestJS
- apps/ai-service: serviço de IA em FastAPI
- apps/worker: jobs assíncronos
- packages/database: schema e migrations
- packages/shared-types: tipos compartilhados
- vertical-packs: configurações específicas por nicho

## Princípios

1. Frontend não contém regra de negócio crítica.
2. Frontend não chama IA diretamente.
3. Backend controla autenticação, permissões e auditoria.
4. AI Service executa RAG, agentes e embeddings.
5. Dados devem ser isolados por tenant.
6. Medicina é um vertical pack, não o core do sistema.