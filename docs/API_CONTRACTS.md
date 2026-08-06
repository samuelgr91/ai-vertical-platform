# Contratos operacionais

Todos os caminhos abaixo são relativos a `/api`. Rotas de operador exigem JWT;
rotas Core API ↔ AI Service exigem `X-Internal-Token`. Erros de domínio usam
`code` estável e mensagem segura.

## Webhook e job

```text
POST /webhooks/whatsapp/:tenantSlug
Message.externalId  = deduplicação da entrega Meta
Message.id          = request_id interno estável
jobId               = inbound-message-<Message.id>
payload BullMQ      = { messageId, conversationId, tenantId, seq, reprocessGeneration? }
```

O payload não contém texto, histórico, prompt ou credencial. Sucesso HTTP só é
retornado depois da confirmação do enqueue. Falha de Redis retorna `503` e uma
redelivery reutiliza a mesma `Message`.

## Estado conversacional

Toda mutação recebe:

```json
{
  "expectedVersion": 7,
  "idempotencyKey": "<request_id>:<mutação-lógica>",
  "lockToken": "<token-de-posse>"
}
```

Ausência de linha equivale à versão lógica `0`; criação gera `1`. Limpezas
mantêm tombstone e incrementam a versão, evitando ABA. Replay idêntico devolve
o snapshot persistido sem incrementar.

| Código                          | HTTP | Significado                            |
| ------------------------------- | ---: | -------------------------------------- |
| `INVALID_STATE`                 |  400 | envelope viola invariantes             |
| `CONVERSATION_NOT_FOUND`        |  404 | conversa não existe no tenant          |
| `STATE_VERSION_CONFLICT`        |  409 | CAS perdeu para outra mutação          |
| `IDEMPOTENCY_KEY_REUSED`        |  409 | mesma chave, operação/hash diferente   |
| `CONVERSATION_LOCK_LOST`        |  423 | token não é mais proprietário          |
| `PRECONDITION_REQUIRED`         |  428 | versão/chave/token obrigatório ausente |
| `CONVERSATION_LOCK_UNAVAILABLE` |  503 | Redis/lock indisponível                |

Conflito nunca autoriza retry cego com `currentVersion`: o cliente relê o
estado e interrompe a decisão atual.

## Processamento e reprocessamento

| Rota                                                    | Contrato                                  |
| ------------------------------------------------------- | ----------------------------------------- |
| `GET /conversations/:id/messages/:messageId/processing` | status, tentativas e entregas sanitizadas |
| `POST /conversations/:id/messages/:messageId/reprocess` | requer `reason` (3–200 caracteres)        |

Somente `FAILED` pode ser reprocessado. Entrega `SENDING` ou `AMBIGUOUS` é
recusada para impedir duplicidade.

## Agenda e reagendamento

| Rota                                                    | Efeito                                       |
| ------------------------------------------------------- | -------------------------------------------- |
| `GET /events?reconcile=true`                            | reconciliação explícita e leitura atualizada |
| `POST /events/:id/reschedule-reservations`              | reserva novo horário                         |
| `POST /events/:id/reschedule-reservations/:rid/confirm` | troca atômica                                |
| `POST /events/:id/reschedule-reservations/:rid/release` | libera apenas o novo horário                 |

O contrato de reagendamento inclui versões do evento original e da reserva,
`conversationId`, `lockToken` e `idempotencyKey`. A UI não inventa esses IDs.
Para agenda conectada, create/update/cancel/confirm só retornam sucesso depois
de a mutação correspondente ser confirmada no Google e persistida localmente.
`GET /events?reconcile=true` executa sync incremental antes da resposta; eventos
pessoais retornam com `source=google_external`, `readOnly=true` e `blocking`.
Exclusões/movimentos manuais aparecem em `calendarNotices`.

## Operações e analytics

| Rota                                 | Resultado                                                                       |
| ------------------------------------ | ------------------------------------------------------------------------------- |
| `GET /operations/overview?from=&to=` | readiness, BullMQ, processamento, entregas, saúde/sync Google, mutações, avisos, reagendamentos e incidentes |
| `GET /operations/events?...`         | timeline operacional sanitizada e paginada                                      |
| `GET /reports/summary?from=&to=`     | indicadores de produto/uso                                                      |
| `GET /reports/ai-usage?from=&to=`    | uso agregado por agente                                                         |

O intervalo de Operações é limitado a 90 dias e sempre usa o tenant do JWT.
`/operations/events` aceita `stage`, `outcome`, `eventCode`,
`correlationId`, `page` e `pageSize` (máximo 100). Nenhuma resposta inclui
mensagem, prompt, telefone, nome do paciente, token ou payload de provedor.

## Correlação

Os serviços propagam:

```text
x-correlation-id
x-request-id
x-message-id
x-conversation-id
x-job-id
traceparent
```

Valores externos são validados e limitados. `request_id` de uma execução de
WhatsApp é sempre o `Message.id`, inclusive após retry/reinício.
