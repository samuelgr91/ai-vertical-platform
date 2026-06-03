# AI Vertical Platform

Plataforma de IA vertical multi-tenant com frontend criado no Lovable e arquitetura própria para backend, IA, RAG, agentes e auditoria.

## Estrutura

- `apps/web`: frontend React/TypeScript exportado do Lovable
- `apps/api`: backend principal em NestJS
- `apps/ai-service`: serviço de IA em FastAPI
- `apps/worker`: workers assíncronos
- `packages/database`: schema e migrations
- `vertical-packs`: configurações por nicho

## Rodar frontend

```bash
pnpm install
pnpm dev:web