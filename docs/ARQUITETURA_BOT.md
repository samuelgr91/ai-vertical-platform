# Arquitetura do Bot — Guia Visual

> Material de aprendizado. Lê de cima pra baixo: começa nas tecnologias, passa pela arquitetura geral, depois desce no detalhe do agente LangGraph e termina com um exemplo real ("qual a especialidade dela?") percorrendo o sistema inteiro.

---

## 1. Stack — quem fala qual linguagem

| Camada           | Linguagem   | Framework                               | Por quê essa escolha                                                                        |
| ---------------- | ----------- | --------------------------------------- | ------------------------------------------------------------------------------------------- |
| **Web** (admin)  | TypeScript  | React 19 + Vite + TanStack Router/Query | UI rica com tipagem forte; TanStack Query cuida do cache de chamadas HTTP                   |
| **API core**     | TypeScript  | NestJS 11 + Prisma + Postgres           | Backend opinativo, fácil de organizar em módulos; Prisma dá tipagem ponta-a-ponta no banco  |
| **AI service**   | Python 3.11 | FastAPI + LangGraph + LangChain         | Ecossistema de IA/LLM é maduro em Python — LangGraph, embeddings, pgvector helpers, Whisper |
| **Banco**        | —           | Postgres 16 + pgvector                  | Relacional + busca vetorial no mesmo motor (sem precisar de Pinecone/Qdrant)                |
| **Mensageria**   | —           | Redis 7                                 | Dedup, idempotência                                                                         |
| **Canal**        | —           | WhatsApp Cloud API (Meta)               | Webhook HTTP entra na API                                                                   |
| **Calendário**   | —           | Google Calendar API                     | Fonte operacional de compromissos confirmados/bloqueios; PostgreSQL mantém domínio e auditoria |
| **Tunnel local** | —           | ngrok                                   | Expõe `localhost:3000` pra Meta conseguir mandar webhook                                    |

**Por que dois backends?** A API TypeScript é a "porta da empresa" — auth, dados, integrações. O ai-service Python é uma **camada especialista** que só sabe rodar agentes. Eles falam HTTP entre si. Se amanhã trocar o ai-service por outro motor (ex: Anthropic, vLLM local), a API nem precisa saber.

---

## 2. Visão geral — como uma mensagem viaja

```mermaid
flowchart LR
  PAC([📱 Paciente])
  WA[WhatsApp Cloud API]
  NGROK[ngrok tunnel]
  API[apps/api · NestJS<br/>:3000]
  AI[apps/ai-service · FastAPI<br/>:8000<br/>LangGraph agent]
  PG[(Postgres 16 + pgvector)]
  GC[Google Calendar]
  WEB[apps/web · React<br/>:8080 admin]

  PAC -->|envia msg| WA
  WA -->|webhook POST| NGROK
  NGROK -->|https://...ngrok-free.dev| API
  API -->|salva mensagem + contato| PG
  API -->|POST /recepcionista/run| AI
  AI -->|consulta médicos/eventos<br/>HTTP backend.py| API
  AI -->|busca RAG<br/>pgvector hybrid| PG
  API <-->|OAuth| GC
  AI -->|reply JSON| API
  API -->|POST messages| WA
  WA -->|mostra resposta| PAC
  WEB <-->|REST + JWT| API
```

**Pontos chave:**

- A API **nunca** chama o LLM diretamente. Sempre delega pro ai-service.
- O ai-service **nunca** acessa o banco operacional (eventos, profissionais). Sempre passa pela API via HTTP. Só o banco do RAG é acessado direto (pra busca vetorial ser rápida).
- O ngrok existe só em **dev local**. Em produção, a API tem domínio público.

---

## 3. O agente da recepcionista — máquina de estados LangGraph

A grande sacada do bot **não** é ter um LLM. É ser uma **máquina de estados determinística** onde o LLM aparece só nos dois pontos onde ele é insubstituível: classificar intenção e gerar resposta de RAG. O resto é Python puro, inspecionável, testável.

```mermaid
flowchart TB
  IN([entrada: message + history + contact_id + tenant_id])
  IN --> INIT[initial_state<br/>monta AgentState dict]

  INIT --> CLF{{"🤖 classify_intent<br/>━━━━━━━━━━━━<br/>LLM: gpt-4o-mini-2024-07-18<br/>Pydantic IntentResult estrito"}}
  CLF --> CTX["conversation_context.py<br/>━━━━━━━━━━━━<br/>estado persistido autoritativo<br/>papéis + janela de histórico<br/>confirmação/opção/correferência"]

  CTX -->|risk=urgent| URG[urgent_node<br/>SAMU 192 + handoff]
  CTX -->|risk=medical_advice| MED[advice_refusal<br/>+ handoff]

  CTX --> ROUTER{intent?}

  ROUTER -->|greeting| G[greeting_node]
  ROUTER -->|clinic_info| RAG[clinic_info_node<br/>━━━━━━━━<br/>1️⃣ embed resolved_query<br/>2️⃣ pgvector hybrid search<br/>3️⃣ LLM gera resposta<br/>grounded nos chunks]
  ROUTER -->|list_doctors| LD[list_doctors_node<br/>GET /api/professionals]
  ROUTER -->|availability_query| RD1[resolve_doctor]
  ROUTER -->|schedule| RD2[resolve_doctor]
  ROUTER -->|reschedule| LMA1[list_my_appointments]
  ROUTER -->|cancel| LMA2[list_my_appointments]
  ROUTER -->|list_my_appointments| MA[my_appointments_node]
  ROUTER -->|confirm| EXE{pending_action?}
  ROUTER -->|decline| DCL[decline_node<br/>libera reserva TTL]
  ROUTER -->|out_of_scope| OOS[out_of_scope_node<br/>+ handoff]
  ROUTER -->|unknown| UNK[unknown_node<br/>+ handoff]

  RD1 --> AVL[availability_node<br/>GET slots + checa<br/>calendarStatus]
  RD2 --> PROP[propose_schedule_node<br/>━━━━━━━━<br/>reserve_event TTL<br/>partial unique index<br/>evita race condition]
  LMA1 -->|>1 evento| ASK1[ask_which_appointment]
  LMA1 -->|=1 evento| RSC[reschedule_node]
  LMA2 -->|>1 evento| ASK2[ask_which_appointment]
  LMA2 -->|=1 evento| CNC[cancel_node]

  PROP --> CASK[confirmation_ask<br/>'Posso confirmar?']
  RSC --> CASK
  CNC --> CASK

  EXE -->|schedule| APS[apply_schedule<br/>POST /api/events]
  EXE -->|reschedule| APR[apply_reschedule<br/>PATCH /api/events/:id]
  EXE -->|cancel| APC[apply_cancel<br/>DELETE /api/events/:id]
  EXE -->|none| NOOP[no-op<br/>responde neutro]

  G --> R[renderer<br/>━━━━━━<br/>templates pt-BR<br/>determinísticos]
  RAG --> R
  LD --> R
  AVL --> R
  MA --> R
  CASK --> R
  APS --> R
  APR --> R
  APC --> R
  NOOP --> R
  DCL --> R
  ASK1 --> R
  ASK2 --> R

  URG --> H[handoff_node<br/>needs_handoff=true]
  MED --> H
  OOS --> H
  UNK --> H

  R --> OUT([reply text + tool_calls + trace])
  H --> OUT

  classDef llm fill:#fef3c7,stroke:#d97706,stroke-width:2px,color:#000
  classDef python fill:#dbeafe,stroke:#2563eb,stroke-width:1px,color:#000
  classDef io fill:#dcfce7,stroke:#16a34a,stroke-width:1px,color:#000
  classDef danger fill:#fee2e2,stroke:#dc2626,stroke-width:2px,color:#000
  classDef confirm fill:#f3e8ff,stroke:#9333ea,stroke-width:2px,color:#000

  class CLF,RAG llm
  class INIT,CTX,ROUTER,EXE,G,LD,RD1,RD2,LMA1,LMA2,MA,RSC,CNC,DCL,UNK,OOS,NOOP,ASK1,ASK2 python
  class AVL,PROP,APS,APR,APC io
  class URG,MED,H danger
  class CASK confirm
```

**Legenda:**

- 🟨 **Amarelo** = LLM (classificador versionado + gerador RAG). Só interpreta linguagem ou redige com fontes.
- 🟦 **Azul** = lógica Python pura. Sem aleatoriedade, sem LLM.
- 🟩 **Verde** = I/O pra API/Postgres.
- 🟥 **Vermelho** = caminho de segurança (handoff pra humano).
- 🟪 **Roxo** = pede confirmação antes de executar ação destrutiva.

---

## 4. Mapa de arquivos — o que mora onde

```
apps/ai-service/app/services/verticals/healthcare/agent/
├── state.py        ← TypedDict AgentState (estado compartilhado por TODOS os nós)
├── intent.py       ← Classificador LLM versionado (Pydantic IntentResult estrito)
├── conversation_context.py ← Janela/papéis, regras determinísticas e correferência grounded
├── graph.py        ← Monta o grafo LangGraph (edges, condicional routing)
├── nodes.py        ← TODOS os nós (uma função Python cada)
├── renderer.py     ← Templates de resposta em pt-BR (sem LLM)
├── rag_generator.py← Gera resposta de RAG (LLM) ancorada nos chunks
├── doctors.py      ← Resolução fuzzy de nome de médico
├── backend.py      ← Cliente HTTP que chama apps/api
├── dates.py        ← Helpers de data ("amanhã", "23/06") em BRT
└── service.py      ← Entrypoint (chamado pelo FastAPI router)
```

**Regra de ouro:** todo nó é uma função `def node(state: AgentState) -> dict`. Recebe o estado, retorna um dict com as chaves que quer atualizar. O LangGraph cuida do merge.

---

## 5. Exemplo real — "qual a especialidade dela?"

Cenário (do bug que você reportou): paciente acabou de agendar com Dra. Camila Ramos. Pergunta depois "qual a especialidade dela?".

```mermaid
sequenceDiagram
  autonumber
  participant P as 📱 Paciente
  participant W as WhatsApp
  participant N as apps/api (NestJS)
  participant A as apps/ai-service<br/>(LangGraph)
  participant L as OpenAI gpt-4o-mini-2024-07-18
  participant V as pgvector

  P->>W: "qual a especialidade dela?"
  W->>N: POST webhook
  N->>N: dedup por externalId
  N->>N: salva Message e o worker monta histórico canônico (últimas 10)
  N->>A: POST /recepcionista/run<br/>{message, history, contact_id, tenant_id,<br/>conversation_id, request_id, lock_token}

  rect rgba(254,243,199,0.4)
    note over A,L: classify_intent
    A->>L: prompt v2 + papéis reais + estado sem IDs + schema IntentResult
    L-->>A: {intent:"clinic_info", confidence:0.9, ...}
  end

  note over A: conversation_context resolve "dela"<br/>contra estado/histórico estruturado<br/>→ Dra. Camila Ramos
  note over A: router decide → clinic_info_node

  rect rgba(220,252,231,0.4)
    note over A,V: clinic_info_node (RAG)
    A->>L: embed("qual a especialidade da Dra. Camila Ramos?")
    L-->>A: vetor 1536-d
    A->>V: hybrid_search(vetor, tenant_id)
    V-->>A: top-3 chunks sobre Camila
    A->>L: prompt RAG (chunks + pergunta) → answer
    L-->>A: "A Dra. Camila é especialista em Dermatologia..."
  end

  A->>N: {reply, tool_calls, trace, needs_handoff:false}
  N->>W: POST messages (envia resposta)
  W->>P: "A Dra. Camila é especialista em Dermatologia 😊"
```

**O que o `resolved_query` resolveu:**
Antes do fix, o RAG buscava por `"qual a especialidade dela?"` — sem nome de médica nenhum. O retriever não trazia nada útil porque os chunks falam de "Dra. Camila Ramos", não de "dela". Resultado: bot caía no fallback rag_empty.

Agora o classificador recebe no máximo as 10 mensagens recentes com papéis
`user`/`assistant` corretos. O código reconcilia a interpretação com o estado
persistido e só substitui “dela” quando existe uma antecedente inequívoca. O RAG
vê o nome completo sem permitir que o modelo invente um profissional.

---

## 6. Invariantes de design (regras que NÃO se quebram)

1. **Sem memória escondida.** Tudo que um nó precisa está no `AgentState`. Nada de "o LLM lembra".
2. **LLM só na borda.** Classificar (entrada) e gerar resposta de RAG (saída de RAG). Decisões de agendar, cancelar, escolher médico, escolher slot → Python puro.
3. **Pydantic guarda o tipo.** `IntentResult` proíbe campos extras; saída inválida vira fallback `unknown` seguro e não chega a uma mutação.
4. **Pre-reserva, não create otimista.** Antes de perguntar "posso confirmar?", reservamos o slot com TTL. Se o paciente sumir, o slot libera sozinho.
5. **Google é a fonte operacional das agendas conectadas.** O código consulta, grava e verifica o Google antes de confirmar; PostgreSQL mantém pré-reservas, domínio, auditoria e compensação. Alteração manual sempre converge, e colisões ficam explícitas sem esconder o horário definido no Google.
6. **Tenant scope em toda query.** Sem exceção. Cada Prisma query e cada RAG search filtra por `tenant_id`.
7. **Não invente.** Se o LLM não tem certeza, devolve confidence baixo → nó decide se pergunta de novo ou faz handoff.

---

## 7. Como testar você mesmo

```bash
# 1. Bot responde diretamente (sem WhatsApp)
curl -X POST http://127.0.0.1:8000/recepcionista/run \
  -H 'Content-Type: application/json' \
  -d '{
    "message": "qual a proxima data da doutora camila?",
    "contact_id": "<seed contact>",
    "tenant_id": "<seed tenant>",
    "conversation_id": "<conversa real>",
    "request_id": "<id estável da Message>",
    "history": []
  }'

# 2. Suíte E2E (45 cenários adversariais)
cd apps/ai-service && python tests/test_agent_e2e.py

# 3. Avaliação offline versionada (72 casos sintéticos, sem OpenAI)
python -m app.evaluation.cli gate

# 4. Ver o trace de um turno (que nós foram visitados)
# → no response JSON, campo "trace" lista os nodes em ordem
```

---

## 8. Onde estudar a fundo

| Quer entender...                                    | Leia                                                                                                            |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Por que LangGraph e não chain                       | [`graph.py`](../apps/ai-service/app/services/verticals/healthcare/agent/graph.py) — vê o roteamento condicional |
| Como classificador "pensa"                          | [`intent.py`](../apps/ai-service/app/services/verticals/healthcare/agent/intent.py) — prompt + schema Pydantic  |
| Como histórico/estado vencem texto livre            | [`conversation_context.py`](../apps/ai-service/app/services/verticals/healthcare/agent/conversation_context.py) |
| Como RAG é montado                                  | [`clinic_info_node` em `nodes.py`](../apps/ai-service/app/services/verticals/healthcare/agent/nodes.py)         |
| Race condition de booking                           | [`events.service.spec.ts`](../apps/api/src/events/events.service.spec.ts) — TTL pre-reservation tests           |
| Webhook + dedup                                     | [`webhooks.service.ts`](../apps/api/src/webhooks/webhooks.service.ts)                                           |
| Cliente HTTP que o agente usa                       | [`backend.py`](../apps/ai-service/app/services/verticals/healthcare/agent/backend.py)                           |
| Correlação, métricas e auditoria sem dados clínicos | [`OBSERVABILITY.md`](OBSERVABILITY.md)                                                                          |
| Dataset, calibração e matriz de confusão            | [`evaluation/README.md`](../apps/ai-service/evaluation/README.md)                                               |

---

## 9. Renderizar como imagem

Este arquivo usa diagramas **Mermaid**. Pra ver renderizado:

1. **VSCode:** abre o `.md`, aperta `Ctrl+Shift+V` (preview built-in já renderiza mermaid).
2. **GitHub:** ao dar push, o GitHub renderiza nativamente.
3. **HTML standalone:** abre [`arquitetura-bot.html`](arquitetura-bot.html) no navegador — versão que dá pra dar zoom/screenshot.
4. **Exportar PNG/SVG:** no preview do VSCode, clique direito no diagrama → "Save as Image".
