# Arquitetura do Sistema — Recepcionista WhatsApp (Vertical Healthcare)

Documento técnico do fluxo end-to-end de uma mensagem do paciente, desde o WhatsApp até a resposta do agente, com referências de arquivo:linha para navegação.

---

## 1. Stack e papéis

| Componente | Tecnologia | Função |
|---|---|---|
| **API** | NestJS + Prisma (Postgres) | Webhook do WhatsApp, persistência, eventos, integração Google Calendar |
| **ai-service** | FastAPI + LangGraph + LangChain | Classificação de intenção, máquina de estados, RAG |
| **Web** | Vite + React | Painel admin (tenants, profissionais, documentos RAG) |
| **DB** | Postgres + pgvector | Multi-tenant, embeddings 1536-dim |
| **Cache/Fila** | Redis | Sessão e idempotência |
| **LLM** | OpenAI gpt-4o-mini + text-embedding-3-small | Classificador + embeddings RAG |
| **Canal** | Meta WhatsApp Cloud API v19.0 | Entrada e saída de mensagens |
| **Agenda** | Google Calendar API (OAuth por profissional) | Espelho + fonte da verdade da agenda |

---

## 2. Fluxo end-to-end de uma mensagem

```
Paciente WhatsApp
   │ (texto ou áudio)
   ▼
Meta Cloud API ──► POST /webhooks/whatsapp/:tenantSlug
   │
   ▼
[apps/api/src/webhooks/webhooks.service.ts]
   1. Dedup via Message.externalId (unique index)
   2. find-or-create Contact (com tratamento BR 9-dígito)
   3. find-or-create Conversation (channel=WHATSAPP, status=open)
   4. Áudio? → STT (GPT-4o-audio p/ EDUCATION, Whisper p/ outras)
   5. Salva Message (sender=CUSTOMER)
   6. Monta histórico das últimas 10 mensagens
   7. Roteia por vertical: HEALTHCARE → POST ai-service /recepcionista/run
   │
   ▼
[apps/ai-service/app/routers/recepcionista.py]
   run_receptionist(message, contact_id, tenant_id, history, api_key)
   │
   ▼
[apps/ai-service/app/services/verticals/healthcare/agent/service.py]
   ─ carrega pending_action do _pending_store[contact_id]
   ─ invoca grafo LangGraph compilado
   │
   ▼
[graph.py] ─ máquina de estados (ver §4)
   │
   ▼ Result { reply, needs_handoff, handoff_reason, tool_calls }
   │
   ▼
[webhooks.service.ts]
   8. Salva Message (sender=AGENT, content=reply)
   9. Persiste needsHandoff (sticky) + handoffReason em Conversation
   10. POST Graph API /messages → WhatsApp
   │
   ▼
Paciente recebe resposta
```

**Idempotência:** [webhooks.service.ts:62](apps/api/src/webhooks/webhooks.service.ts#L62-L71) faz check de `Message.externalId` (índice único). Garante que se a Meta reentregar o mesmo evento, o agente é chamado uma única vez.

---

## 3. Armazenamento

| Tabela | Chave | Conteúdo |
|---|---|---|
| `Tenant` | slug | clínica (multi-tenant). Possui `metadata.whatsappConfig` (verifyToken, phoneNumberId, accessToken) |
| `Contact` | tenantId+phone | paciente identificado pelo telefone E.164 |
| `Conversation` | id | uma por contato+canal; carrega `needsHandoff` + `handoffReason` |
| `Message` | id, **externalId unique** | dedup via externalId; campos sender, content, attachments |
| `Professional` | tenantId+id | médico. Possui `googleCalendarTokens`, `googleCalendarId` |
| `Event` | id | agenda. `status` ∈ {reserved, scheduled, cancelled}. Possui `reservedUntil`, `googleEventId`, `metadata` |
| `DocumentChunk` | embedding | RAG. `[CLÍNICA]` por tenant + `[BASE]` compartilhado por vertical |

**Garantias de banco:**
- `Message.externalId` UNIQUE → idempotência do webhook
- `Event` índice parcial UNIQUE em `(tenantId, professionalId, startsAt) WHERE status<>'cancelled'` → corrida de reserva produz exatamente um vencedor

---

## 4. Estrutura do grafo (LangGraph)

Definido em [graph.py:72-162](apps/ai-service/app/services/verticals/healthcare/agent/graph.py#L72-L162).

```
pre_safety ─┬─► bloqueio determinístico ─► safety ─► END
            └─► classify ─► reconciliação de risco ─► safety
                                                      ├─► risco bloqueado ─► END
                                                      └─► ROUTER_PROXY ─► _route_by_intent
                          │
                          ├─► greeting / out_of_scope / unknown ─► END
                          ├─► clinic_info ─► (RAG) ─► END
                          ├─► list_doctors ─► END
                          ├─► list_my_appointments ─► render_my ─► END
                          ├─► availability_query ─► resolve_doctor ─► availability ─► render ─► END
                          ├─► schedule ─► resolve_doctor ─► propose_schedule (PRÉ-RESERVA) ─► END
                          ├─► reschedule ─► fetch_appts ─► propose_reschedule ─► END
                          ├─► cancel ─► fetch_appts ─► propose_cancel ─► END
                          └─► confirm / decline ─► confirm_or_decline
                                                       ├─► (sim) ─► apply_pending ─► END
                                                       └─► (não/ambíguo) ─► END

qualquer saída ─► validador pós-geração ─► persistência/envio
```

### Padrão arquitetural: **LLM-as-router / code-as-renderer**

- Emergência evidente, pedido de dose/prescrição/diagnóstico e prompt injection
  são resolvidos antes do classificador em
  [`medical_safety.py`](apps/ai-service/app/services/verticals/healthcare/agent/medical_safety.py).
- Quando permitido, o classificador produz apenas JSON estruturado. O RAG pode
  gerar texto administrativo, mas a saída passa por um validador determinístico
  antes de persistência ou envio.
- O LLM **nunca** decide ações, escolhe médico ou define a política médica.
- Cada nó é uma função Python determinística que:
  - chama APIs internas (api/events, RAG)
  - aplica regras de negócio
  - delega a composição da resposta para funções `renderer.*` (templates Python)

**Por quê:** elimina alucinação do LLM em respostas com dados (horários, nomes de médicos, datas). O modelo só faz o que sabe fazer bem: entender linguagem natural e extrair intenção.

---

## 5. Nó por nó — funções chamadas

### 5.1 `pre_safety_node` e `classify_node` ([nodes.py](apps/ai-service/app/services/verticals/healthcare/agent/nodes.py))

`pre_safety_node` aplica a política determinística antes de qualquer LLM. Se a
mensagem for permitida, `classify_node` chama `classify_intent` e reconcilia o
`risk` estruturado novamente em código.
- modelo: `gpt-4o-mini`, temperature=0.0, structured output via Pydantic
- entrada: últimas 6 mensagens do histórico + mensagem atual
- saída: `IntentResult` (intent, confidence, risk, doctor_name, specialty, date_iso, time_brt, period, user_choice, affirmative)
- urgência operacional de agenda não é promovida a emergência clínica

### 5.2 `safety_node`
- Renderiza somente templates validados para emergência, crise de saúde mental,
  risco clínico ambíguo, limite médico e prompt injection.
- Emergência e risco clínico ambíguo interrompem o fluxo administrativo e
  acionam handoff.
- Termina grafo (curto-circuito)

### 5.3 `clinic_info_node` (RAG)
→ chama `search_similar_hybrid` em [rag_service.py](apps/ai-service/app/services/verticals/healthcare/rag_service.py)
- embed da query: `text-embedding-3-small`, 1536-dim
- pgvector cosine: `1 - (embedding <=> query)`
- score < 0.45 → `needs_handoff='rag_empty'`, resposta de fallback
- ≥ 0.45 → chama `generate_answer` (gpt-4o-mini) com até 6000 tokens de contexto

### 5.4 `resolve_doctor_node`
- chama `GET /api/professionals?tenantId=...` (lista profissionais)
- `find_doctor_by_name` faz fuzzy match (normaliza acentos/case)
- ambiguidade → lista opções; nenhum match → handoff

### 5.5 `availability_node`
- chama `GET /api/events/availability` (endpoint NestJS [events.service.ts](apps/api/src/events/events.service.ts) `getAvailableSlots`)
- com GCal conectado: GCal é fonte da verdade
- DB rows em horários livres do GCal são marcadas `autoCancelledReason='gcal-deleted-externally'` (orfãos)
- pré-reservas ativas (`status=reserved` + `reservedUntil` válido) **nunca** são canceladas como órfãs

### 5.6 `propose_schedule_node`
- chama `POST /api/events/reserve` → cria `Event{ status='reserved', reservedUntil=now+5min }`
- índice parcial único garante exclusividade
- seta `pending_action='schedule'` no estado; resposta pergunta "Posso confirmar?"

### 5.7 `confirm_or_decline_node` + `apply_pending_node`
- lê `_pending_store[contact_id]` ([service.py:43](apps/ai-service/app/services/verticals/healthcare/agent/service.py#L43))
- confirma: `PATCH /api/events/:id/confirm` → status='scheduled', espelha em Google Calendar
- recusa: limpa pending, mensagem específica por tipo (decline_pending(kind))

---

## 6. Onde está cada peça de IA

| Camada | Tecnologia | Onde |
|---|---|---|
| **Classificador de intenção** | gpt-4o-mini structured output | [intent.py](apps/ai-service/app/services/verticals/healthcare/agent/intent.py) — único uso de LLM no turno |
| **Orquestrador / state machine** | LangGraph | [graph.py](apps/ai-service/app/services/verticals/healthcare/agent/graph.py) |
| **Renderizadores** | Python puro (templates) | renderer.py — sem LLM |
| **RAG embeddings** | text-embedding-3-small | [rag_service.py](apps/ai-service/app/services/verticals/healthcare/rag_service.py) |
| **RAG vector store** | pgvector + hybrid (tenant + base) | DocumentChunk |
| **RAG geração** | gpt-4o-mini | só em `clinic_info` quando há match |
| **STT (áudio)** | GPT-4o-audio (EDUCATION), Whisper (outras) | webhooks.service.ts |
| **Memória cross-turn** | `_pending_store` in-proc (contact_id → PendingAction) | service.py |
| **Memória de conversa** | últimas 6 mensagens do DB | passadas explicitamente ao classifier |

**Importante:** não há LLM compondo respostas no fluxo healthcare exceto no nó `clinic_info` (RAG). Tudo mais é Python puro renderizando dados estruturados.

---

## 7. Técnica usada — nome e comparativo

### Nome: **LLM-as-Router com State Machine determinística (LangGraph) + RAG isolado**

Variante do padrão "**function calling with deterministic execution**", mas levado mais ao extremo: o LLM emite apenas um payload JSON tipado, e toda a lógica de negócio, escolha de ação e composição de resposta vive em código.

### Alternativas no mercado

| Abordagem | Exemplo | Vantagens | Desvantagens vs. nossa |
|---|---|---|---|
| **Agente ReAct/Tools puro** | OpenAI Assistants API, LangChain Agents clássico | menos código, LLM decide tudo | alucina horários/médicos, custos altos, lento, difícil debugar |
| **RAG-only (chat sobre docs)** | typical ChatGPT-style | simples | não consegue agendar, não tem máquina de estado, sem garantias transacionais |
| **State machine sem LLM** | rule-based bots (Botpress, Rasa NLU) | barato, previsível | classificação ruim em pt-BR coloquial, frágil a paráfrases |
| **Multi-agente (CrewAI, AutoGen)** | múltiplos LLMs conversando | resolve tarefas complexas | overhead absurdo de tokens, latência, não-determinismo |
| **n8n / Zapier + GPT** | low-code | rápido de prototipar | sem garantias transacionais, sem dedup, sem máquina de estados |
| **Esta arquitetura** | LangGraph + LLM-as-router | **previsível, barato, alucinação zero em dados, fácil testar** | mais código upfront; LLM não tem flexibilidade conversacional total |

### Por que esta abordagem é superior para o caso (recepcionista de clínica)

1. **Alucinação zero em dados sensíveis**: o LLM nunca escreve nome de médico ou horário. Só extrai. Render é Python.
2. **Custo previsível**: 1 chamada LLM por turno (classifier) + 1 embedding por turno se for `clinic_info`. Sem loops ReAct.
3. **Testável**: 28 cenários E2E (`test_agent_e2e.py`) + 19 specs de events.service + 22 specs de google-calendar.
4. **Auditável**: trace completo do grafo em cada turno, fácil reproduzir bug.
5. **Transacional**: pré-reserva com TTL via índice parcial único garante one-winner em race; Google Calendar como fonte da verdade evita drift quando médico mexe direto na UI.
6. **Multi-tenant + multi-vertical**: mesma infra serve várias clínicas; RAG isolado por `tenantId` + `vertical` (filtro `[CLÍNICA]` vs `[BASE]`).

**Trade-off:** o bot não é "naturalista conversacional infinito". Ele faz bem o que precisa fazer (agendar, informar, cancelar, redirecionar). Para uso fora desse escopo (`out_of_scope`), simplesmente declina educadamente.

---

## 8. Custo por conversa

### Preço unitário OpenAI (2026)

| Modelo | Input | Output |
|---|---|---|
| gpt-4o-mini | $0,15 / 1M tokens | $0,60 / 1M tokens |
| text-embedding-3-small | $0,02 / 1M tokens | — |
| whisper-1 (STT) | $0,006 / minuto | — |

### Custo por turno (mensagem do paciente)

**Cenário 1 — Turno simples (greeting, list_doctors, availability_query):**
- Classifier: ~700 tokens input (system prompt + 6 mensagens hist + msg atual) + ~80 tokens output JSON
- **Custo:** 700 × $0,15/1M + 80 × $0,60/1M = **$0,000153** (~R$ 0,00077 a R$5,00/USD)
- ≈ **R$ 0,0008 por turno**

**Cenário 2 — Turno com RAG (clinic_info):**
- Classifier: ~$0,00015
- Embedding query: ~30 tokens × $0,02/1M = $0,0000006
- RAG geração: ~2.500 tokens input (contexto + pergunta) + ~250 output = 2.500×$0,15/1M + 250×$0,60/1M = **$0,000525**
- **Total ≈ $0,0007 ≈ R$ 0,0035 por turno**

**Cenário 3 — Turno com áudio:**
- Whisper: 30s áudio = $0,003
- Classifier: $0,00015
- **Total ≈ $0,003 ≈ R$ 0,015 por turno**

### Custo por conversa completa

Conversa média de agendamento ≈ 5-7 turnos (saudação → pergunta médico → escolha horário → confirma → fim):
- ~5 turnos simples + 1 turno RAG ocasional
- **Custo médio: ~R$ 0,008 a R$ 0,015 por conversa**

### Estimativa por clínica

Suposições conservadoras: clínica média de cardiologia atende 30 pacientes/dia → ~60 conversas/dia no WhatsApp (agendar + remarcar + dúvidas).

| Volume | Conversas/mês | Custo OpenAI/mês |
|---|---|---|
| Pequena (10/dia) | ~300 | **R$ 2,40 a R$ 4,50** |
| Média (60/dia) | ~1.800 | **R$ 14 a R$ 27** |
| Grande (200/dia) | ~6.000 | **R$ 48 a R$ 90** |

**Custos infra adicionais (não-LLM) por clínica/mês:**
- Postgres (compartilhado, multi-tenant): irrelevante por tenant
- Meta WhatsApp Business: gratuito até 1.000 conversas/mês iniciadas pelo cliente; após isso ~R$ 0,03-0,10 por conversa de marketing
- Google Calendar API: gratuito
- Servidor (ai-service + api): rateio entre N tenants

**TCO realista por clínica média (60 conv/dia):** ~R$ 30-60/mês em custos variáveis (LLM + WhatsApp).

### Para comparação

- **Atendente humano**: R$ 2.000-3.500/mês CLT, atende ~30-50 mensagens/dia
- **Esta arquitetura**: R$ 30-60/mês, atende ilimitado, 24/7, latência <3s

ROI evidente já no primeiro mês mesmo com a maior estimativa.

---

## 9. Resumo executivo

- **Padrão**: LLM-as-router + LangGraph state machine + Python renderers + RAG isolado
- **LLM tocado**: 1× por turno (classifier) + 1× extra se for pergunta sobre a clínica (RAG generate)
- **Garantias**: idempotência (Message.externalId), transacionalidade de agenda (índice parcial único + GCal mirror), zero alucinação em dados
- **Custo médio**: R$ 0,008-0,015 por conversa | R$ 30-60/mês por clínica média
- **Vantagem core sobre concorrentes**: bot que **não inventa** horário nem nome de médico, com agenda em sincronia real com Google Calendar mesmo quando médico mexe manualmente
