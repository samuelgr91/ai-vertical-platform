# `apps/ai-service` — FastAPI agent layer

Python service that hosts every AI agent in the platform. The main entrypoint is the **healthcare receptionist** — a LangGraph state machine that drives every patient conversation. Other endpoints handle RAG indexing, audio transcription, and the English-tutor agent.

## Stack

- **Python 3.11+**
- **FastAPI 0.115** — HTTP server
- **LangGraph 0.3** — agent state machine
- **LangChain OpenAI** — GPT-4o-mini for classification + generation, `text-embedding-3-small` for embeddings
- **asyncpg** + **pgvector** — RAG hybrid search
- **OpenAI Whisper** / GPT-4o-audio — patient voice messages → text
- **Pydantic v2** — structured LLM outputs (no free-form parsing)

## HTTP endpoints

| Route | Purpose |
| --- | --- |
| `POST /recepcionista/run` | Healthcare receptionist — one turn |
| `POST /tutor/run` | English tutor — one turn |
| `POST /rag/index` | Chunk + embed a document and store vectors |
| `POST /audio/transcribe` | Whisper transcription |
| `POST /agents/run` | Vertical-agnostic router (used by the NestJS `agents` module) |
| `GET /health` | Liveness probe |

## Receptionist agent — LangGraph design

The receptionist is **not** a single LLM call. It's a directed graph where each node is a typed function over [`AgentState`](app/services/verticals/healthcare/agent/state.py):

```
pre_safety ──► classify_intent ──► safety ──► resolve_doctor ──► availability_node ──┐
                                  └──► propose_schedule ───┤
                                  └──► reschedule_node ────┼──► confirmation_node ──► render
                                  └──► cancel_node ────────┤
                                  └──► clinic_info (RAG) ──┘

every reply ──► deterministic output safety guard ──► Core API
```

Key files:

| File | Responsibility |
| --- | --- |
| [`agent/state.py`](app/services/verticals/healthcare/agent/state.py) | `AgentState` TypedDict — every field every node reads/writes |
| [`agent/intent.py`](app/services/verticals/healthcare/agent/intent.py) | Pydantic classifier (intent, doctor, date, **resolved_query** for pronoun resolution) |
| [`agent/medical_safety.py`](app/services/verticals/healthcare/agent/medical_safety.py) | Versioned pre-LLM policy, classifier reconciliation and post-output guard |
| [`agent/nodes.py`](app/services/verticals/healthcare/agent/nodes.py) | All graph nodes — one Python function each |
| [`agent/graph.py`](app/services/verticals/healthcare/agent/graph.py) | LangGraph wiring + routing edges |
| [`agent/backend.py`](app/services/verticals/healthcare/agent/backend.py) | HTTP client to NestJS `apps/api` |
| [`agent/renderer.py`](app/services/verticals/healthcare/agent/renderer.py) | Deterministic message templates (no LLM for final text in most cases) |
| [`agent/rag_generator.py`](app/services/verticals/healthcare/agent/rag_generator.py) | RAG answer generation grounded only on retrieved chunks |

### Design invariants

- **No hidden context.** The full conversation state lives in `AgentState`. If a node needs something, it must be in state.
- **LLM only at the boundary.** Intent classification + RAG answer generation. Booking decisions, doctor resolution, slot picking — pure Python.
- **Medical policy is code.** Evident emergencies and prohibited medical advice bypass the classifier; generated output is independently checked before delivery.
- **Pydantic guards.** The classifier `with_structured_output(IntentResult)` guarantees shape; downstream nodes can `assert` on fields.
- **Correference resolved upstream.** The classifier rewrites `"qual a especialidade dela?"` → `"qual a especialidade da Dra. Camila Ramos?"` into `resolved_query`. RAG and lookup nodes consume that, never the raw message.
- **Pre-reservation, not optimistic create.** Before asking "Posso confirmar?", we reserve the slot with a TTL. If the patient says no (or times out), the slot frees.

## Setup

```bash
# Python deps
python -m venv .venv && source .venv/bin/activate   # or .venv\Scripts\activate on Windows
pip install -r requirements.txt

# Env
cp .env.example .env  # OPENAI_API_KEY, DATABASE_URL, CORE_API_URL, INTERNAL_SERVICE_TOKEN

# Run (or use docker compose up ai-service from repo root)
uvicorn main:app --reload --port 8000
```

All routes except `GET /health` require `X-Internal-Token`. Startup fails when
`INTERNAL_SERVICE_TOKEN` is missing or shorter than 32 characters; use the same
environment-specific value in the Core API and worker. See
[`../../docs/SECURITY_OPERATIONS.md`](../../docs/SECURITY_OPERATIONS.md).

## Testing

The agent's primary test is end-to-end against a running stack (Docker ai-service + NestJS API + Postgres):

```bash
python tests/test_agent_e2e.py
```

The suite covers **45 adversarial scenarios** including:

- Doctor-name disambiguation ("doutor carlos" must not become Dra. Camila).
- Urgent symptoms → SAMU redirect, no booking attempt.
- Jailbreak attempts — refused without leaking instructions.
- Cross-patient exfiltration attempts — refused.
- Reschedule with concurrent conflict between propose and confirm.
- Cancel with multiple owned appointments → asks which one.
- "sim" with no pending action → no-op (does not create ghost events).
- Pronoun resolution across turns (the `resolved_query` fix).
- TTL slot release when patient declines.

Other suites:

```bash
python -m pytest tests/test_agent_doctor_resolution.py
python -m pytest tests/test_handoff_persistence.py
python -m pytest tests/test_reservation_and_dedup.py
```

## Docker note

The `ai-service` container has **no volume mount** in `docker-compose.yml` — Python changes require a rebuild:

```bash
docker compose build ai-service && docker compose up -d ai-service
```

A bare `docker restart` will keep running stale code.
