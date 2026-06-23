# AI Vertical Platform

> Multi-tenant SaaS platform for deploying specialized AI agents per industry vertical. Healthcare receptionist is the flagship vertical; English tutor is the second.

[![Status](https://img.shields.io/badge/status-active%20development-brightgreen)](#)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![NestJS](https://img.shields.io/badge/NestJS-11-E0234E?logo=nestjs&logoColor=white)](https://nestjs.com/)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.115-009688?logo=fastapi&logoColor=white)](https://fastapi.tiangolo.com/)
[![LangGraph](https://img.shields.io/badge/LangGraph-0.3-1C3C3C)](https://langchain-ai.github.io/langgraph/)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![Postgres](https://img.shields.io/badge/Postgres-16+pgvector-336791?logo=postgresql&logoColor=white)](https://www.postgresql.org/)

---

## What it does

A WhatsApp-native virtual receptionist (and growing catalog of vertical agents) built as a **deterministic LangGraph state machine** rather than a free-form LLM. Patients message a clinic on WhatsApp; the agent:

- Classifies intent with a typed Pydantic output — no hallucinated tool calls.
- Answers clinic-info questions via **RAG** over uploaded documents (pgvector + hybrid search).
- Books, reschedules, and cancels appointments with **Google Calendar** as the source of truth.
- Reserves slots with a TTL pre-reservation pattern so concurrent patients never double-book.
- Escalates to a human attendant on urgent symptoms, jailbreak attempts, or low-confidence intent.

Every node in the agent graph is inspectable — no hidden context, no LLM free-form memory.

## Architecture

```
                ┌─────────────────────┐
                │  WhatsApp Cloud API │
                └──────────┬──────────┘
                           │ webhook
                ┌──────────▼──────────┐         ┌──────────────────┐
                │  apps/api (NestJS)  │◀───────▶│  Google Calendar │
                │  • auth (JWT)       │  OAuth  │  (per-pro tokens)│
                │  • tenants/events   │         └──────────────────┘
                │  • Prisma + Postgres│
                └──────────┬──────────┘
                           │ HTTP
                ┌──────────▼─────────────┐
                │ apps/ai-service        │
                │ (FastAPI · Python 3.11)│
                │  • LangGraph agent     │      ┌─────────────────┐
                │  • RAG (pgvector)      │◀────▶│  OpenAI API     │
                │  • Whisper transcribe  │      └─────────────────┘
                └────────────────────────┘
                           ▲
                           │ admin
                ┌──────────┴──────────┐
                │  apps/web (React)   │
                │  Vite · TanStack    │
                │  Tailwind · Radix   │
                └─────────────────────┘
```

## Repository layout

| Path | Stack | Purpose |
| --- | --- | --- |
| [`apps/api`](apps/api/) | NestJS 11 · Prisma · Postgres 16 | Core backend — auth, tenants, professionals, events, calendar sync, webhooks |
| [`apps/ai-service`](apps/ai-service/) | FastAPI · LangGraph · LangChain | Agent state machine, RAG indexing/retrieval, audio transcription |
| [`apps/web`](apps/web/) | React 19 · Vite · TanStack Router/Query · Tailwind · Radix | Admin dashboard (tenants, professionals, documents, conversations) |
| [`vertical-packs/`](vertical-packs/) | YAML/JSON | Per-vertical configuration (intents, prompts, RAG sources) |

## Tech stack highlights

- **LangGraph state machine** — every node is a typed function over `AgentState`; no hidden memory, fully traceable.
- **Pydantic structured outputs** — the classifier never returns free-form text; downstream nodes can trust the shape.
- **pgvector hybrid search** — semantic + keyword ranking for RAG retrieval, multi-tenant isolation via `tenant_id` filter.
- **TTL pre-reservation** — partial unique index on `(professional_id, starts_at) WHERE status='reserved'` prevents race conditions between concurrent bookings.
- **Correference resolution** — classifier rewrites pronouns (`"qual a especialidade dela?"` → `"qual a especialidade da Dra. Camila Ramos?"`) so RAG retrieves the right context.
- **Multi-tenant isolation** — tenant context flows through every Prisma query and every RAG search; per-tenant document repos.

## Quick start

> Requires **Node 20+**, **pnpm 9+**, **Python 3.11+**, **Docker** (Postgres + Redis), and an **OpenAI API key**.

```bash
# 1. Clone with submodules (apps/web is a git submodule)
git clone --recurse-submodules https://github.com/samuelgr91/ai-vertical-platform.git
cd ai-vertical-platform

# 2. Install JS deps
pnpm install

# 3. Configure env (copy templates and fill in your values)
cp .env.example .env
cp apps/api/.env.example apps/api/.env
cp apps/ai-service/.env.example apps/ai-service/.env

# 4. Start infra (Postgres + pgvector, Redis, ai-service)
docker compose up -d

# 5. Run DB migrations + seed
pnpm --filter api prisma:migrate
pnpm --filter api prisma:seed

# 6. Start backend + frontend
pnpm --filter api start:dev   # http://localhost:3000
pnpm --filter web dev          # http://localhost:5173
```

Per-app details:
- [`apps/api/README.md`](apps/api/README.md)
- [`apps/ai-service/README.md`](apps/ai-service/README.md)

## Testing

```bash
# Backend (Jest)
pnpm --filter api test

# Agent E2E suite (requires running stack)
cd apps/ai-service && python tests/test_agent_e2e.py
```

The agent E2E suite runs **38 adversarial scenarios** — jailbreaks, double-bookings, pronoun resolution, multi-appointment disambiguation, conflicts between propose and confirm, urgent-symptom routing — see [`apps/ai-service/tests/test_agent_e2e.py`](apps/ai-service/tests/test_agent_e2e.py).

## Security

All secrets load from environment variables; `.env*` files are gitignored (only `.env.example` is committed). JWT auth on the API; every Prisma query and RAG search is scoped by `tenant_id`. See [`SECURITY.md`](SECURITY.md) for vulnerability reporting.

## Documentation

- [`SISTEMA.md`](SISTEMA.md) — system overview (Portuguese)
- [`ARQUITETURA.md`](ARQUITETURA.md) — agent architecture deep-dive (Portuguese)
- [`TUTORIAL_INTEGRAÇÕES.md`](TUTORIAL_INTEGRAÇÕES.md) — integration guide (Portuguese)

## License

[MIT](LICENSE) © Samuel
