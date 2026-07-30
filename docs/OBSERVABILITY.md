# Observabilidade operacional — Ponto 9

Esta camada acompanha uma execução do webhook ao FastAPI sem transformar
conteúdo de conversa em telemetria. Ela é compartilhada por todas as
verticais; códigos e métricas podem carregar apenas o nome limitado da
vertical, nunca regras clínicas.

## Identificadores

| Campo            | Origem                                                             | Estabilidade                                 |
| ---------------- | ------------------------------------------------------------------ | -------------------------------------------- |
| `correlationId`  | aceito de `x-correlation-id` válido ou gerado no primeiro ingresso | permanece em todos os hops da execução       |
| `traceId`        | `traceparent` W3C válido ou 128 bits aleatórios                    | permanece no trace; cada hop cria outro span |
| `requestId`      | `Message.id` no processamento do agente                            | permanece em retries e reinícios             |
| `messageId`      | linha autoritativa de `Message`                                    | identifica a entrada processada              |
| `conversationId` | conversa relida do PostgreSQL                                      | não é confiado a partir do job isoladamente  |
| `jobId`          | ID estável BullMQ derivado de `Message.id`                         | permanece em retries do mesmo job            |

O webhook persiste `correlationId` e `traceId` junto da mensagem de entrada.
Isso permite ao worker reconstruir o contexto depois de uma espera na fila ou
de um reinício. O contexto assíncrono de cada execução é isolado por
`AsyncLocalStorage` no NestJS e `ContextVar` no FastAPI.

Headers propagados entre serviços:

```text
x-correlation-id
x-request-id
x-message-id
x-conversation-id
x-job-id
traceparent
```

Headers recebidos são validados e limitados. Valores malformados ou traces
W3C com IDs zerados são descartados e substituídos.

## Logs estruturados e privacidade

Logs novos são objetos JSON com campos operacionais:

```json
{
  "timestamp": "2026-07-29T23:00:00.000Z",
  "level": "info",
  "service": "agent-worker",
  "eventCode": "worker.attempt.completed",
  "stage": "worker",
  "outcome": "success",
  "correlationId": "…",
  "traceId": "…",
  "requestId": "…",
  "durationMs": 842
}
```

Metadados opcionais usam uma allowlist pequena. São proibidos em logs,
métricas e `AgentObservabilityEvent`:

- texto de mensagens, sintomas ou informação clínica;
- prompts, respostas e histórico;
- payload do webhook ou de ferramentas;
- telefone, e-mail, nome e documentos;
- tokens, cookies, autorização, chaves e senhas;
- IDs como labels Prometheus.

Erros são representados por `errorCode` e `stage`, não por payloads ou
mensagens de exceção de fornecedores. A trilha operacional não substitui
registros legais/clínicos e não deve ser usada para armazená-los.

## Trilha durável

A migration do Ponto 9 cria `agent_observability_events`. Ela guarda somente:

- IDs de correlação e referências relacionais;
- `eventCode`, `stage`, `outcome` e `errorCode`;
- duração;
- nome da vertical;
- atributos operacionais sanitizados;
- timestamp.

Exemplos de eventos:

```text
webhook.message.persisted
webhook.delivery.duplicate
queue.enqueue.completed
queue.enqueue.failed
worker.attempt.started
worker.attempt.replayed
worker.attempt.completed
worker.attempt.failed
agent.run.started
agent.run.completed
agent.lock_lost
agent.lock_unavailable
agent_state.mutation.completed
agent_state.mutation.replayed
agent_state.mutation.rejected
```

Eventos de mutação do estado registram operação, versão esperada, versão
resultante e replay, sem copiar `context` ou `pendingAction`.

Retenção padrão:

```text
OBSERVABILITY_EVENT_RETENTION_DAYS=30
OBSERVABILITY_RETENTION_INTERVAL_MS=3600000
```

Uma rotina idempotente remove apenas eventos anteriores ao horizonte. Excluir
o tenant remove seus eventos por cascade; excluir apenas conversa ou mensagem
preserva o evento operacional e torna a referência correspondente nula.
Métricas Prometheus ficam sob a política de retenção do servidor Prometheus
(15 dias no perfil local).

## Endpoints

| Processo   | Liveness            | Readiness            | Métricas        |
| ---------- | ------------------- | -------------------- | --------------- |
| Core API   | `/api/health/live`  | `/api/health/ready`  | `/api/metrics`  |
| Worker     | `:9464/health/live` | `:9464/health/ready` | `:9464/metrics` |
| AI Service | `:8000/health/live` | `:8000/health/ready` | `:8000/metrics` |

Liveness informa apenas que o processo atende. Readiness é fail-closed:

- Core API: PostgreSQL, Redis, BullMQ e AI Service;
- worker: PostgreSQL, Redis e consumidor BullMQ ativo;
- AI Service: PostgreSQL e configuração obrigatória da OpenAI.

Uma dependência indisponível gera HTTP `503`, sem endereço interno,
credencial ou detalhe da exceção na resposta.

## Métricas

As séries principais distinguem sucesso, replay, retry, falha e handoff:

```text
ai_vertical_http_requests_total
ai_vertical_queue_enqueues_total
ai_vertical_queue_jobs
ai_vertical_agent_jobs_total
ai_vertical_agent_job_duration_seconds
ai_vertical_agent_retries_total
ai_vertical_conversation_locks_total
ai_vertical_conversation_lock_wait_seconds
ai_vertical_ai_requests_total
ai_vertical_ai_request_duration_seconds
ai_vertical_agent_handoffs_total
ai_vertical_agent_state_mutations_total
ai_vertical_dependency_ready
ai_vertical_observability_write_failures_total
```

O FastAPI expõe séries equivalentes com o prefixo
`ai_vertical_ai_`. Labels são códigos limitados (`outcome`, `error_code`,
`vertical`, `operation`, `reason`) e nunca usam tenant, conversa ou mensagem.

## Prometheus, Grafana e alertas locais

Com Core API e worker em execução no host e o AI Service no Compose:

```bash
docker compose --profile observability up -d prometheus grafana
```

- Prometheus: `http://localhost:9090`
- Grafana: `http://localhost:3001`
- dashboard provisionado: **AI Vertical Platform — Operations**

O perfil é opcional e não inicia automaticamente. O dashboard cobre
readiness, resultados e latência do worker/AI, backlog, locks e handoffs.
As regras em `ops/observability/alerts.yml` alertam para:

- dependência essencial indisponível;
- target sem scrape;
- taxa elevada de falhas;
- backlog persistente;
- perda/falha de lock;
- falha ao gravar a trilha operacional.

O ambiente local não inclui roteamento de notificações. Em produção, ligue o
Prometheus ao Alertmanager ou ao sistema adotado pela operação.

## Investigação por correlação

1. Copie `x-correlation-id` da resposta, do Inbox ou do log.
2. No frontend, abra **Operações** e filtre a timeline pelo ID exato.
3. Se necessário, consulte logs de Core API, worker e AI Service pelo mesmo ID.
4. A API autenticada equivalente é
   `GET /api/operations/events?from=...&to=...&correlationId=...`.
5. Localize a primeira combinação `stage + errorCode` com falha/retry.
6. Verifique métricas da dependência e do lock no mesmo período.
7. Use o mecanismo explícito de reprocessamento do Ponto 5 somente depois de
   confirmar que não existe execução ativa.

Não inclua texto da conversa ao abrir incidentes. Use IDs e códigos.

## Limites deliberados

Os Pontos 9 e 14 propagam contexto W3C, oferecem métricas, trilha própria e
uma visão de operador tenant-scoped, mas não
instala um coletor OpenTelemetry nem exporta spans para um fornecedor. Isso
evita criar dependência comercial e mantém a instrumentação compatível com
uma adoção posterior. SLOs formais, logs centralizados, Alertmanager gerenciado
e política organizacional de arquivamento permanecem decisões de operação.
