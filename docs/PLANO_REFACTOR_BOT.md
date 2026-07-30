# Plano de Refactor — Bot de Clínica (em pausa)

> Plano detalhado para executar depois da landing page. Cobre 11 problemas
> arquiteturais identificados, organizados em 6 fases, ~13–20h de trabalho.
> Survey do estado atual feito em 2026-06-27 (commit fe57f12).

---

## Status atual confirmado pelo survey

### O que já existe (não precisa criar)

- **`Event.metadata` (Json)** — pode armazenar `googleHold`, `googleHoldExpiresAt`, `googleEventId`, `googleLink` sem schema change.
- **`createGoogleEvent` / `updateGoogleEvent` / `deleteGoogleEvent` / `getGoogleEvent`** em [calendar.service.ts](../apps/api/src/calendar/calendar.service.ts) — `getGoogleEvent` inclusive já devolve `null` para cancelled/404, exatamente o que `confirmReservation` precisa pra detectar HOLD removido manualmente.
- **`Conversation.needsHandoff` + `handoffReason`** já persistidos no schema.
- **`shouldMirrorToGoogle(tenantId, professionalId?)`** centraliza a decisão.
- **`reserve()` cria status='reserved' com `reservedUntil`** (TTL 5min) — falta só espelhar no GCal.

### O que **NÃO** existe (preciso criar/verificar)

- **Partial unique index `(tenantId, professionalId, startsAt) WHERE status IN ('reserved','scheduled')`** — código + specs assumem existência, mas não aparece em [schema.prisma](../apps/api/prisma/schema.prisma). Provavelmente é migration SQL bruta. **Verificar antes** de qualquer mudança em `reserve()`.
- **`createGoogleHold` / `updateGoogleHoldToConfirmedEvent` / `deleteGoogleHold`** — não existem como métodos dedicados; serão wrappers semânticos sobre os métodos genéricos existentes.
- **Tabela `agent_pending_actions`** — hoje o estado vive em `_pending_store: dict` em [service.py:43](../apps/ai-service/app/services/verticals/healthcare/agent/service.py).
- **Handoff em `medical_advice`** — [nodes.py:82-85](../apps/ai-service/app/services/verticals/healthcare/agent/nodes.py) só recusa, não marca `needs_handoff`.
- **Cron de cleanup de reservas expiradas** — só limpa "on-demand" antes de novo reserve.
- **Endpoint `GET /conversations?needsHandoff=true`** — verificar se já filtra ou adicionar.

---

## Fases (ordem aprovada pelo usuário)

| #      | Escopo                                                                          | Risco    | Tempo       | Commits |
| ------ | ------------------------------------------------------------------------------- | -------- | ----------- | ------- |
| **1A** | GCal HOLD lifecycle (reserve + confirm + release + expire + cron + strict mode) | ⚠️ ALTO  | 4–6h        | 4       |
| **1B** | Pending store persistente (tabela `agent_pending_actions` + asyncpg repo)       | 🟡 MÉDIO | 2–3h        | 2       |
| **2A** | `medical_advice` marca handoff                                                  | 🟢 BAIXO | 30min       | 1       |
| **2B** | Endpoint handoff filter + bot respeita sticky handoff                           | 🟢 BAIXO | 1–2h        | 1       |
| **2C** | Rename `search_similar_hybrid` ou implementar hybrid real                       | 🟢/🟡    | 30min ou 4h | 1       |
| **2D** | Logs estruturados + TECH_DEBT.md atualizado                                     | 🟢 BAIXO | 1–2h        | 1       |

---

## Fase 1A — GCal HOLD lifecycle (detalhado em sub-commits)

### 1A.1 — Fundação: índice + helpers GCal

**Antes de mexer em `reserve()`.**

- Verificar se existe o partial unique index. Se não:
  ```sql
  CREATE UNIQUE INDEX event_active_slot_unique
    ON "Event" ("tenantId", "professionalId", "startsAt")
    WHERE status IN ('reserved', 'scheduled');
  ```
  via migration Prisma (`prisma migrate dev --name event_active_slot_unique`).
- Adicionar em [calendar.service.ts](../apps/api/src/calendar/calendar.service.ts):
  - `createGoogleHold(tenantId, ev, professionalId?, holdExpiresAt)` → reusa `createGoogleEvent` com título `[RESERVA TEMPORÁRIA] Consulta`, description `Reserva temporária criada pelo bot. Expira em <holdExpiresAt>.`.
  - `updateGoogleHoldToConfirmed(tenantId, googleEventId, ev, professionalId?)` → reusa `updateGoogleEvent` com título/descrição normais.
  - `deleteGoogleHold(tenantId, googleEventId, professionalId?)` → alias semântico de `deleteGoogleEvent`.
- Specs para cada wrapper.

### 1A.2 — `reserve()` cria HOLD + rollback

Comportamento novo:

1. Valida `startsAt`, expediente, expira reservas antigas no mesmo slot.
2. **Se `shouldMirrorToGoogle(tenantId, professionalId) === true`**: tenta criar HOLD no GCal **antes** do insert no banco (ou após, com rollback).
3. Insert no banco com `status='reserved'`, `reservedUntil`, `metadata.googleHold=true`, `metadata.googleHoldExpiresAt`, `metadata.googleEventId`, `metadata.googleLink`, `metadata.createdBy="bot_reservation"`.
4. Se GCal falhar (após DB já gravado), `delete` na linha + lança erro 503/409.
5. Se GCal=fonte de verdade e não conseguiu criar HOLD, **não confirmar reserva**.

Specs novos (events.service.spec.ts):

- Cria evento DB `reserved` + HOLD GCal + metadata.
- Falha GCal → DB rollback, sem slot bloqueado.
- 2 reserves concorrentes → 1 vence (partial index).

### 1A.3 — `confirmReservation()` revalida + update in-place

Comportamento novo:

1. Busca reserva, valida tenant, status, TTL.
2. Se GCal habilitado:
   - Pega `metadata.googleEventId` do HOLD.
   - Se não existe → inconsistência: cancela reserva, retorna conflito.
   - `getGoogleEvent(googleEventId)`:
     - Retornou `null` (deletado manualmente) → cancela reserva, retorna conflito.
     - Mudou de horário (`startsAt` diferente do reservado) → cancela, retorna conflito.
     - Cancelled → cancela, retorna conflito.
   - (opcional) freebusy novamente pra checar outro conflito além do próprio HOLD.
   - Se OK: `updateGoogleHoldToConfirmed(googleEventId, ev)` — **não cria novo evento**.
3. Só depois: DB `status='scheduled'`, `reservedUntil=null`, `metadata.googleHold=false`.
4. Se update GCal falhar: mantém `reserved` se TTL válido, senão cancela com erro claro.

Specs:

- HOLD válido → confirmação atualiza HOLD, DB vira scheduled.
- HOLD deletado no GCal → conflito, DB cancelado.
- HOLD movido no GCal → conflito, DB cancelado.

### 1A.4 — `releaseReservation` + `expireStaleReservations` + strict mode + cron

- `releaseReservation()`: se `metadata.googleHold===true` e tem `googleEventId`, deleta no GCal. Falha → loga + marca `metadata.googleHoldDeleteFailed=true`.
- `expireStaleReservations()`: troca o `updateMany` por loop que busca + cancela cada uma + deleta HOLD respectivo no GCal.
- `getAvailableSlots()`: se `shouldMirrorToGoogle=true` e GCal falhou, retorna erro/empty + log — **não cai pra DB-only**.
- `reserve` / `confirm` também não usam DB-only quando GCal=fonte.
- Cron `@nestjs/schedule` a cada 1–2min chamando `expireAllStaleReservations()`. Arquivo novo: [reservations-cleanup.service.ts](../apps/api/src/events/reservations-cleanup.service.ts).

Specs:

- Release → DB cancelado + HOLD deletado.
- Expiração → DB cancelado + HOLD deletado.
- GCal obrigatório indisponível → bloqueia confirmação (não usa DB-only).

---

## Fase 1B — Pending store persistente

### Migration Prisma

```prisma
model AgentPendingAction {
  id             String   @id @default(uuid())
  tenantId       String
  contactId      String
  conversationId String?
  actionType     String   // schedule | reschedule | cancel
  payload        Json
  expiresAt      DateTime
  createdAt      DateTime @default(now())
  updatedAt      DateTime @updatedAt

  @@unique([tenantId, contactId])
  @@index([expiresAt])
}
```

### ai-service repository

Arquivo novo: [pending_store.py](../apps/ai-service/app/services/verticals/healthcare/agent/pending_store.py)

API async (asyncpg, mesma pool do RAG):

- `get_pending_action(tenant_id, contact_id) -> PendingAction | None` — apaga + retorna None se expirou.
- `set_pending_action(tenant_id, contact_id, conversation_id, action, ttl_seconds)` — upsert por (tenant_id, contact_id).
- `clear_pending_action(tenant_id, contact_id)`.
- `clear_expired_pending_actions()` — chamado periodicamente.

### Refactor service.py

- Remove `_pending_store: dict`.
- `run_receptionist()` carrega via `get_pending_action`, persiste via `set_pending_action`, limpa via `clear_pending_action`.
- TTL = TTL da reserva (5min) quando `pending_action.kind=='schedule'`.

### Tests

- Pending action persiste fora do dict (simular nova instância de store).
- Pending action expirada não é usada e é apagada.
- Fluxo "sim" e "não" continua funcionando.

---

## Fase 2A — medical_advice handoff (trivial)

```python
# nodes.py safety_node — adicionar:
if risk == "medical_advice":
    return {
        "reply": R.medical_advice_refusal(),
        "needs_handoff": True,
        "handoff_reason": "medical_advice",
        "trace": _trace(state, "safety:medical_advice"),
    }
```

Specs:

- urgency marca handoff (já existe).
- medical_advice marca handoff (novo).
- dúvida administrativa não marca handoff.

---

## Fase 2B — Handoff endpoint + sticky

- Verificar [conversations.service.ts](../apps/api/src/conversations/conversations.service.ts): se já tem filter `?needsHandoff=true`. Se não, adicionar.
- Regra no agente: se `conversation.needsHandoff=true` ao entrar, responder com orientação pra recepção (ou não responder), não tentar resolver automaticamente.

---

## Fase 2C — RAG naming/hybrid

**Opção A (recomendada, rápida):** renomear `search_similar_hybrid` → `search_with_shared_base` (ou similar). Documentar em [TECH_DEBT.md](../TECH_DEBT.md) plano pra hybrid real.

**Opção B (4h):** implementar hybrid real:

- `tsvector` + `plainto_tsquery` + `ts_rank` em `document_chunks`.
- Score final: `0.75 * vector_score + 0.25 * keyword_score`.
- Filtro `tenantId` mantido.
- Testes comparando recall vs. atual.

---

## Fase 2D — Observability + tech debt

Logs estruturados (JSON via Nest Logger ou pino) nos pontos:

- webhook recebeu / deduplicou.
- chamada ai-service in/out.
- intent classificada.
- reserva criada / HOLD criado / confirmação / HOLD atualizado.
- reserva expirada / HOLD removido / conflito detectado / handoff marcado.

Campos: `tenantId`, `conversationId`, `contactId`, `eventId`, `professionalId`, `googleEventId`, `handoffReason`, `traceId` (gerado no webhook, propagado via header pro ai-service).

Atualizar:

- [ARQUITETURA.md](../ARQUITETURA.md) com novo fluxo de HOLD.
- [TECH_DEBT.md](../TECH_DEBT.md) marcando issues fechadas e abrindo as deferidas (fila Redis/BullMQ, hybrid real se opção A escolhida em 2C).

---

## Critérios de aceite (do brief original)

1. Pré-reserva bloqueia banco + GCal quando GCal habilitado.
2. Médico não ocupa "sem perceber" — HOLD aparece no Calendar dele.
3. Confirmação atualiza HOLD existente, não cria evento novo.
4. HOLD removido/movido/cancelado manualmente → confirmação falha de forma segura.
5. Reserva expirada/recusada → HOLD removido do GCal.
6. Estado pendente do agente persistido em Postgres.
7. `medical_advice` marca handoff.
8. Testes principais passam.
9. Fluxo antigo (create/list/cancel básico) continua funcionando.
10. `ARQUITETURA.md`, `TECH_DEBT.md`, `apps/ai-service/README.md` atualizados.

---

## Regras invioláveis

- LLM nunca decide agendar sozinho.
- Confirmação valida banco + GCal.
- HOLD existe na pré-reserva, não só na confirmação.
- Sem reservas órfãs no banco.
- Sem HOLDs órfãos no GCal.
- Estado de confirmação nunca só em memória Python.
- Multi-tenant respeitado em toda query.
- RAG isolado por tenant.
- Handoff não é resposta livre do LLM.
- Erro de GCal não é escondido quando ele é fonte de verdade.
