# Matriz de testes

Os números abaixo devem ser atualizados somente após a validação final da
branch. O CI usa serviços reais para o que não pode ser provado por mock.

| Camada      | Comando                                                                                            | Dependências                  | Provedores reais                     |
| ----------- | -------------------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------------ |
| Instalação  | `pnpm install --frozen-lockfile`                                                                   | Node 22, pnpm 10.15           | nenhum                               |
| Prisma      | `pnpm --filter api prisma:validate && pnpm --filter api prisma:generate`                           | `DATABASE_URL` sintática      | nenhum                               |
| API         | `pnpm --filter api build && pnpm --filter api lint && pnpm --filter api test`                      | Node                          | nenhum                               |
| Web         | `pnpm --filter web typecheck && pnpm --filter web lint && pnpm --filter web build`                 | Node                          | nenhum                               |
| AI          | `python -m pytest -q`                                                                              | Python 3.11                   | OpenAI/Core falsos                   |
| Grafo       | `python -c "from app.services.verticals.healthcare.agent.graph import build_graph; build_graph()"` | Python                        | nenhum                               |
| Integração  | `pnpm --filter api test:integration`                                                               | PostgreSQL + Redis reais      | LLM/Meta/Google falsos               |
| pgvector    | `python -m pytest -q integration/test_rag_pgvector.py`                                             | PostgreSQL real               | embeddings falsos                    |
| Avaliação   | `python -m app.evaluation.cli gate`                                                                | fixture revisado              | nenhum                               |
| RAG gate    | `python -m app.rag_evaluation.cli`                                                                 | fixture sintético             | nenhum                               |
| Carga smoke | `pnpm test:load-smoke`                                                                             | API em execução               | nenhum                               |
| Stack       | `pnpm verify:stack`                                                                                | API, worker, AI; web opcional | nenhum                               |
| E2E live    | scripts em `apps/ai-service/tests`                                                                 | stack + chave OpenAI          | OpenAI real; Meta/Google controlados |

## Garantias de integração

- CAS, tombstone e idempotência persistente;
- token/TTL/renovação/liberação segura do lock Redis;
- enqueue, retry, recovery, FIFO e múltiplos workers;
- webhook assinado/limitado;
- outbox Calendar, crash/replay e reconciliação;
- reagendamento atômico e compensação;
- analytics/timeline tenant-scoped em PostgreSQL e fila BullMQ real.

Nenhum teste pode usar `skip`, `only` ou enfraquecer assertions. E2E com modelo
real é reportado separadamente porque custo/variância não devem contaminar o
gate determinístico.

## Evidência local do Ponto 14 — 30/07/2026

| Verificação                         | Resultado                                                       |
| ----------------------------------- | --------------------------------------------------------------- |
| Instalação congelada                | passou                                                          |
| Auditoria de dependências           | 0 vulnerabilidades conhecidas                                   |
| Prisma                              | schema válido; client 7.9.1 gerado; 16 migrations sem pendência |
| API                                 | build passou; lint com 0 erros                                  |
| Web                                 | type-check, lint com 0 erros e build de produção passaram       |
| Jest                                | 42 suítes; 369/369 testes                                       |
| pytest                              | 207/207 testes                                                  |
| PostgreSQL + Redis                  | 7 suítes; 86/86 testes de integração                            |
| Calendar contra flake de relógio    | 3 rodadas; 12/12 em cada rodada                                 |
| pgvector real                       | 1/1 teste                                                       |
| pending-action / reservas / handoff | 8/8, 4/4 e 4/4                                                  |
| LangGraph                           | compilou                                                        |
| Gate de avaliação                   | passou; 37 casos de teste + 35 de calibração                    |
| Gate RAG                            | passou; 9 casos de teste, sem leakage                           |
| Carga smoke                         | 200 requisições, concorrência 20, 0 falhas, p95 62 ms           |
| Stack separada                      | Core API, worker e AI Service prontos                           |
| E2E com modelo real                 | 45/45 cenários                                                  |

Os avisos de lint remanescentes (tipagem insegura histórica no backend e
organização de exports para Fast Refresh no frontend) não são erros e não
desabilitam regras. A redução dessa dívida deve ser feita em mudança própria,
com revisão do comportamento.
