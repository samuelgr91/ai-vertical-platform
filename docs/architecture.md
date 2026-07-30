# Arquitetura atual

Esta página descreve o repositório real no fim do Ponto 14. O PostgreSQL é a
fonte de verdade; Redis coordena locks, ordenação e jobs, mas não substitui a
consistência transacional.

```mermaid
flowchart LR
  Meta["WhatsApp / Meta"] -->|"webhook assinado"| API["Core API · NestJS"]
  Web["Painel · React"] -->|"JWT / REST"| API
  API --> PG[("PostgreSQL + pgvector")]
  API -->|"enqueue confirmado"| Redis[("Redis / BullMQ")]
  Worker["Worker NestJS separado"] -->|"consome jobs"| Redis
  Worker -->|"recarrega estado e persiste"| PG
  Worker -->|"lock por conversa"| Redis
  Worker -->|"HTTP autenticado + request_id"| AI["AI Service · FastAPI / LangGraph"]
  AI -->|"CAS + idempotência"| API
  AI --> OpenAI["OpenAI"]
  Worker -->|"outbox idempotente"| Google["Google Calendar"]
  Worker -->|"ledger de entrega"| Meta
  API --> Metrics["Prometheus / Grafana"]
  Worker --> Metrics
  AI --> Metrics
```

## Processos executáveis

| Processo   | Entrada                   | Responsabilidade                                                  |
| ---------- | ------------------------- | ----------------------------------------------------------------- |
| Web        | `apps/web`                | UI de operação; não contém regra crítica nem chama IA diretamente |
| Core API   | `apps/api/src/main.ts`    | HTTP, autenticação, domínio, Prisma, produtor BullMQ              |
| Worker     | `apps/api/src/worker.ts`  | consumidor BullMQ, recuperação, outbox Calendar e expirações      |
| AI Service | `apps/ai-service/main.py` | política segura, classificador tipado, LangGraph e RAG            |

O worker usa o mesmo projeto NestJS da API, mas é um processo e um módulo de
bootstrap diferentes. Réplicas HTTP não registram consumidores por acidente.

## Fluxo de uma mensagem

1. O webhook valida tamanho, HMAC e limite Redis.
2. `Message.externalId` deduplica a entrega da Meta.
3. A mensagem é persistida antes do enqueue.
4. BullMQ recebe um `jobId` estável derivado de `Message.id`.
5. O worker relê tenant, contato, conversa e mensagem no PostgreSQL.
6. A ordem por conversa e o lock Redis impedem sobreposição.
7. O FastAPI recebe `request_id = Message.id` e o token de posse do lock.
8. Toda mutação do estado usa CAS (`expectedVersion`) e idempotência
   persistente.
9. A resposta é persistida uma vez e cada chunk de saída usa um ledger.
10. O job termina somente depois do resultado durável.

## Consistência de agenda

Eventos e ocupação de horários pertencem ao PostgreSQL. O Google Calendar é um
espelho convergente alimentado por outbox transacional. O reagendamento mantém
a consulta original enquanto reserva o novo horário e só troca ambos numa
transação de confirmação.

## Isolamento

- toda consulta de negócio recebe `tenantId` autenticado;
- eventos de pacientes também validam o `contactId` da conversa;
- jobs carregam IDs mínimos, mas o worker não confia neles sem reler o banco;
- RAG filtra tenant, escopo, versão atual, validade e domínio de fonte;
- métricas não usam tenant/mensagem como label;
- a timeline operacional é tenant-scoped e não copia conteúdo clínico.

## Estrutura real

| Caminho             | Conteúdo                                                         |
| ------------------- | ---------------------------------------------------------------- |
| `apps/api`          | Core API e worker NestJS, schema/migrations Prisma e testes Jest |
| `apps/ai-service`   | FastAPI, LangGraph, avaliação, RAG e testes pytest               |
| `apps/web`          | React, Vite, TanStack Router e painel operacional                |
| `vertical-packs`    | configuração versionada das verticais                            |
| `ops/observability` | Prometheus, regras de alerta e dashboards Grafana                |
| `docs`              | contratos, runbooks, segurança e matriz de validação             |

Não existem `apps/worker`, `packages/database` ou `packages/shared-types`
executáveis neste repositório; referências antigas a esses caminhos eram
documentação obsoleta.
