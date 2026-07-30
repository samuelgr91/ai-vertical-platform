# Runbook de operação

## Diagnóstico inicial

1. Verifique liveness dos três processos.
2. Verifique readiness; ela falha fechada se uma dependência essencial cair.
3. Abra **Operações** no frontend e copie o `correlationId`.
4. Filtre a timeline pelo ID; use apenas códigos e IDs em tickets.
5. Consulte Prometheus/Grafana para tendência, não conteúdo de conversa.

| Processo | Liveness                | Readiness                | Métricas            |
| -------- | ----------------------- | ------------------------ | ------------------- |
| API      | `:3000/api/health/live` | `:3000/api/health/ready` | `:3000/api/metrics` |
| Worker   | `:9464/health/live`     | `:9464/health/ready`     | `:9464/metrics`     |
| AI       | `:8000/health/live`     | `:8000/health/ready`     | `:8000/metrics`     |

## Redis ou fila indisponível

- O webhook retorna erro temporário; não executa o agente como fallback.
- Confirme Redis e depois `queue` no readiness.
- Não apague jobs manualmente.
- A redelivery da Meta reutiliza `Message.externalId`, `Message.id` e `jobId`.
- A rotina de recuperação converge mensagens `PENDING_ENQUEUE` ou
  `ENQUEUE_FAILED`.

## Job falhou

1. Consulte o painel de processamento no Inbox.
2. Confirme `processingStatus=FAILED` e o código final.
3. Verifique se alguma entrega está `SENDING`/`AMBIGUOUS`.
4. Só use **Reprocessar** se a causa cessou e o backend permitir.
5. Registre um motivo sem conteúdo clínico.

O orçamento de tentativas, backoff e handoff já é durável. Não altere o status
diretamente no banco.

## Lock perdido

O resultado do proprietário antigo é descartado. A mutação recebe
`CONVERSATION_LOCK_LOST`, o job falha e a conversa recebe handoff seguro. Não
reaproveite o token e não force uma escrita com a versão atual.

## Calendar atrasado ou em conflito

- `PENDING`/`RETRY_PENDING`: confirme worker e outbox; não edite o Google para
  “adiantar”.
- `FAILED`: verifique configuração/revogação e o código sanitizado.
- `CONFLICT`: a ocupação PostgreSQL continua válida. Use a reconciliação
  explícita na Agenda; nunca libere o slot apenas porque o evento remoto sumiu.
- O worker usa lease e IDs determinísticos; reiniciar é seguro.

## Reagendamento abandonado

O original permanece agendado. A reserva substituta expira e é liberada pelo
worker. Se o painel mostrar uma tentativa `PENDING` já expirada, verifique
readiness do worker e o scheduler; não cancele a consulta original.

## Reinício controlado

1. Pare novo tráfego quando possível.
2. Envie `SIGTERM` ao worker e aguarde o encerramento do job ativo.
3. Pare API e AI Service.
4. Inicie PostgreSQL/Redis, AI, API e worker nessa ordem.
5. Execute `pnpm verify:stack`.
6. Confirme jobs, outbox e reschedules no painel.

API, worker e AI Service possuem fechamento gracioso. Lock não liberado
expira pelo TTL; CAS no PostgreSQL ainda impede escrita obsoleta.

## Recuperação de banco

Siga [DATA_PROTECTION.md](DATA_PROTECTION.md). Restauração deve ocorrer em
ambiente isolado, com versão de schema compatível, antes de qualquer promoção.

## Escalonamento

Abra incidente quando houver: readiness persistente não pronta, backlog em
crescimento, lock perdido recorrente, entrega ambígua, conflito Calendar ou
falha de backup. Inclua horário, ambiente, commit, `correlationId`, `traceId`,
stage e error code. Nunca inclua texto clínico, telefone, prompt ou segredo.
