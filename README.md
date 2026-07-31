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
- Answers clinic-info questions via governed **RAG** over current, tenant-private administrative sources.
- Books, reschedules, and cancels appointments in **PostgreSQL**, with a durable and reconciled Google Calendar mirror.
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
                │ API + NestJS worker │────────▶│  Google Calendar │
                │  • auth (JWT)       │ outbox  │  (per-pro tokens)│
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

WhatsApp ingress is asynchronous: the API persists and deduplicates the
inbound `Message`, confirms a BullMQ enqueue in Redis and returns to Meta. A
separate NestJS worker reloads the authoritative rows from PostgreSQL, keeps
FIFO order per conversation, runs the agent under the distributed lock and
persists/sends the reply. PostgreSQL also records every processing attempt and
outbound chunk, so BullMQ retries or worker restarts reuse the same response
instead of invoking the agent or messaging the patient twice. API replicas
never start consumers implicitly.

Every hop also preserves a bounded correlation context
(`correlationId`, W3C `traceId`, `requestId = Message.id`, conversation and
job IDs). Core API, worker and AI Service expose Prometheus metrics plus
separate liveness/readiness endpoints; a sanitized PostgreSQL timeline records
operational state transitions without message text, prompts or credentials.
See [operational observability](docs/OBSERVABILITY.md).

The authenticated **Operações** screen consumes tenant-scoped operational
aggregates from PostgreSQL and live BullMQ/readiness data. It exposes queue
depth, processing/delivery states, Calendar outbox, reschedules, handoffs,
incidents and a sanitized correlation timeline. The Inbox exposes durable
attempt/delivery details and the guarded manual reprocess action; the Agenda
shows Calendar sync versions/conflicts and offers explicit reconciliation.
Mocks are opt-in (`VITE_USE_MOCKS=true`), never the regular runtime default.

## Offline classifier evaluation

The receptionist classifier is measured against a versioned 72-case synthetic
pt-BR dataset covering every intent, rare classes, urgency, entities,
confirmation, adversarial inputs and multi-turn state. A reviewed prediction
snapshot is tied to the exact prompt/schema/reconciliation fingerprint.
CI replays it without an OpenAI key, re-runs current deterministic safety and
routing, calculates per-class precision/recall/F1 and confusion matrices, and
blocks stale contracts or metric regression. Threshold selection uses the
calibration split and the gate scores a disjoint held-out test split.

The confidence threshold used before an operational action is calibrated at
`0.80`. Dataset provenance, baseline scores, known errors and snapshot-refresh
workflow are documented in
[`apps/ai-service/evaluation/README.md`](apps/ai-service/evaluation/README.md).

## Governed RAG evaluation

RAG retrieval requires an explicit source domain:

- `ADMINISTRATIVE`: current tenant-owned documents only, never contact/case
  documents and never the shared clinical corpus;
- `CLINICAL`: tenant clinical material plus current curated healthcare sources;
- `EDUCATIONAL`: tenant educational material plus its curated shared corpus.

PostgreSQL stores an immutable source key/version, current marker, validity
window, content hash, embedding model and chunking version. SQL excludes
archived, expired, stale-version or incompatibly indexed chunks before they
can reach a prompt. Patient-facing answers accept only citations mapped back
to retrieved source IDs; missing/conflicting evidence causes abstention and
handoff, and the medical safety policy runs before and after generation.

A separate synthetic dataset calibrates `top_k=4` and administrative cosine
relevance `0.45`. CI reports retrieval metrics (recall@k, MRR, nDCG and
leakage) independently from generation metrics (abstention, citations,
grounded facts and medical safety). See
[`docs/RAG_GOVERNANCE.md`](docs/RAG_GOVERNANCE.md) and
[`apps/ai-service/evaluation/rag/README.md`](apps/ai-service/evaluation/rag/README.md).

## Repository layout

| Path                                  | Stack                                                      | Purpose                                                                      |
| ------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------- |
| [`apps/api`](apps/api/)               | NestJS 11 · Prisma · Postgres 16                           | Core backend — auth, tenants, professionals, events, calendar sync, webhooks |
| [`apps/ai-service`](apps/ai-service/) | FastAPI · LangGraph · LangChain                            | Agent state machine, RAG indexing/retrieval, audio transcription             |
| [`apps/web`](apps/web/)               | React 19 · Vite · TanStack Router/Query · Tailwind · Radix | Admin dashboard (tenants, professionals, documents, conversations)           |
| [`vertical-packs/`](vertical-packs/)  | YAML/JSON                                                  | Per-vertical configuration (intents, prompts, RAG sources)                   |

## Tech stack highlights

- **LangGraph state machine** — every node is a typed function over `AgentState`; no hidden memory, fully traceable.
- **Pydantic structured outputs** — the classifier never returns free-form text; downstream nodes can trust the shape.
- **Governed pgvector search** — explicit administrative/clinical/educational scopes, tenant isolation, source versions, validity windows and calibrated retrieval.
- **TTL pre-reservation** — partial unique index on `(tenantId, professionalId, startsAt) WHERE status <> 'cancelled'` makes scheduled appointments and active holds compete for the same slot.
- **Correference resolution** — classifier rewrites pronouns (`"qual a especialidade dela?"` → `"qual a especialidade da Dra. Camila Ramos?"`) so RAG retrieves the right context.
- **Multi-tenant isolation** — tenant context flows through every Prisma query and every RAG search; per-tenant document repos.

## Quick start

> Requires **Node 22+**, **pnpm 10.15** (via `corepack enable`), **Python 3.11+**, **Docker** (Postgres + Redis), and an **OpenAI API key**.

```bash
# 1. Clone (single monorepo — no submodules)
git clone https://github.com/samuelgr91/ai-vertical-platform.git
cd ai-vertical-platform

# 2. Install JS deps (lockfile is authoritative)
pnpm install --frozen-lockfile

# 3. Configure env (copy templates and fill in your values)
cp apps/api/.env.example apps/api/.env
cp apps/api/.env.api.example apps/api/.env.api
cp apps/ai-service/.env.example apps/ai-service/.env
cp apps/web/.env.example apps/web/.env

# 4. Start infra (Postgres + pgvector on :5433, Redis, ai-service on :8000)
docker compose up -d

# 5. Generate the Prisma client, apply migrations, seed
pnpm --filter api prisma:generate
pnpm --filter api prisma:migrate
pnpm --filter api prisma:seed

# 6. Start backend, queue worker and frontend (separate terminals)
pnpm --filter api start:dev   # http://localhost:3000/api
pnpm --filter api start:worker:dev
pnpm --filter web dev          # http://localhost:5173 (real API by default)
```

> The generated Prisma client (`apps/api/src/generated/prisma`) is **not**
> versioned — `prisma:generate` is mandatory on a clean clone before
> building or starting the API.

Per-app details:

- [`apps/api/README.md`](apps/api/README.md)
- [`apps/ai-service/README.md`](apps/ai-service/README.md)

## Conversation state: concurrency contract

Cross-turn agent state lives in one row per conversation, and **PostgreSQL is
the source of truth**. Redis coordinates parallel executions. Acquisition and
ownership checks fail closed: if Redis is unavailable or the lease lapses, the
turn is refused/discarded instead of continuing without proven ownership. The
compare-and-set on `version` remains a second line of defence against lost
updates.

Every mutating call carries two preconditions:

```jsonc
{
  "expectedVersion": 7, // the version you read; 0 means "no row yet"
  "idempotencyKey": "<msg-id>:persist-state",
  "lockToken": "…", // when the caller holds the conversation lock
}
```

| Route                                          | Effect                               |
| ---------------------------------------------- | ------------------------------------ |
| `GET  /conversations/:id/agent-state`          | reads the envelope (incl. `version`) |
| `PUT  /conversations/:id/agent-state`          | partial upsert, compare-and-set      |
| `POST /conversations/:id/agent-state/clear`    | wipes both layers                    |
| `PUT  /conversations/:id/pending-action`       | upsert of the pending layer          |
| `POST /conversations/:id/pending-action/clear` | clears the pending layer             |

There is deliberately **no route that mutates state without a version check**
(the old `DELETE` endpoints were removed for that reason). Errors are
structured: `STATE_VERSION_CONFLICT` (409, with `expectedVersion` and
`currentVersion`), `IDEMPOTENCY_KEY_REUSED` (409), `CONVERSATION_LOCK_LOST`
(423), `PRECONDITION_REQUIRED` (428), `CONVERSATION_LOCK_UNAVAILABLE` (503).

Two properties worth knowing:

- **Replays are durable.** A repeated `idempotencyKey` with the same payload
  returns the stored result without re-executing or bumping the version — and
  it keeps working after a restart, because the ledger is a Postgres table.
- **Cleared ≠ deleted.** An emptied conversation keeps a tombstone row so
  `version` never restarts; otherwise a stale `expectedVersion` could look
  valid again (the ABA problem).

## Asynchronous processing reliability

Each inbound WhatsApp `Message` is the durable identity of one logical job.
Its processing state moves through `PENDING_ENQUEUE`, `QUEUED`, `PROCESSING`,
`RETRY_SCHEDULED` and finally `COMPLETED` or `FAILED`. Attempts are append-only
rows with sanitized error codes; PostgreSQL remains authoritative if Redis or
a worker restarts.

BullMQ retries only transient failures, with an explicit attempt budget and
exponential backoff. Permanent failures stop immediately. While a message is
retrying, its FIFO cursor does not advance, so later messages in the same
conversation cannot overtake it. After terminal failure, handoff is claimed
once. Out-of-order terminal results are retained as settled markers, but the
FIFO cursor advances only through a contiguous prefix, so a later failure can
never skip an older turn.

The agent response has a unique `inReplyToId`, and every WhatsApp chunk has a
delivery-ledger row. Confirmed chunks are skipped on retry. A fresh `SENDING`
claim is treated as another worker still in flight; a stale indeterminate
claim becomes `AMBIGUOUS` and is not blindly resent. This favors a controlled
handoff over sending a duplicate to the patient.

Authenticated operators can inspect or safely retry a failed message:

| Route                                                   | Effect                                           |
| ------------------------------------------------------- | ------------------------------------------------ |
| `GET /conversations/:id/messages/:messageId/processing` | attempt/final status                             |
| `POST /conversations/:id/messages/:messageId/reprocess` | reuses the same Message, reply and stable job id |

Reprocessing requires an audit reason, is tenant/conversation scoped, and is
refused when provider delivery is ambiguous. Its FIFO ticket is placed at the
current tail rather than reusing the historical position. A persisted
generation fences delayed finalizers from the prior run.

## Calendar consistency

PostgreSQL is authoritative for appointments and slot occupancy. A create,
confirmation, update or cancellation that must be mirrored increments the
Event's `calendarSyncVersion` and inserts one `CalendarOutboxCommand` in the
same database transaction. The standalone worker leases commands with
`FOR UPDATE SKIP LOCKED`; API replicas never call Google Calendar as part of
the domain transaction.

Calendar writes are replay-safe. Every Event maps to a deterministic Google
event ID, commands are ordered by aggregate version, and the worker advances
`calendarSyncedVersion` only while it still owns the PostgreSQL lease. A crash
before the provider call simply retries; a crash after a successful create
finds the same owned Google event instead of creating a duplicate.
Replaying cancellation of an already cancelled Event is a no-op; legacy
equivalent delete generations are coalesced into one provider outcome.
Missing/revoked Calendar configuration fails explicitly without blind retries,
while timeouts, rate limits and provider 5xx responses remain retryable.

Periodic reconciliation compares only fully synced, scheduled Events. Manual
deletion or an unsafe move never silently frees a PostgreSQL slot: the Event
becomes `CONFLICT` and a tenant-scoped `CalendarSyncConflict` keeps the
reference for review. A manual move converges automatically only when the
destination is free; transient provider failures leave local occupancy
unchanged for a later pass. The relevant worker settings are:

```text
CALENDAR_OUTBOX_POLL_MS
CALENDAR_OUTBOX_BATCH_SIZE
CALENDAR_OUTBOX_LEASE_MS
CALENDAR_OUTBOX_MAX_ATTEMPTS
CALENDAR_RECONCILIATION_INTERVAL_MS
CALENDAR_RECONCILIATION_BATCH_SIZE
CALENDAR_RECONCILIATION_STALE_MS
```

## Atomic rescheduling

Rescheduling never moves or cancels the patient's current appointment while a
new time is merely being proposed. The API first creates a short-lived
replacement `Event` in `reserved` state and stores an `EventReschedule`
reference. That row, the original appointment and the replacement reservation
all carry versions used by compare-and-set transitions.

Confirmation is one PostgreSQL transaction: it releases the replacement row,
moves the original appointment, increments both versions, settles the
reschedule and writes the Calendar outbox command. If any step fails, the
transaction rolls back and the original appointment remains unchanged.
Decline and expiry cancel only the replacement hold. Failed compensation keeps
the durable attempt/reservation reference so the worker can retry safely.
Mutation keys are persisted in `EventMutation`, so identical retries replay the
stored result and changed payloads are rejected.

| Route                                                            | Effect                                    |
| ---------------------------------------------------------------- | ----------------------------------------- |
| `POST /events/:id/reschedule-reservations`                       | reserves the replacement slot             |
| `POST /events/:id/reschedule-reservations/:rescheduleId/confirm` | atomically moves the original appointment |
| `POST /events/:id/reschedule-reservations/:rescheduleId/release` | releases only the replacement reservation |

Only the standalone worker expires abandoned holds, using locked batches with
`FOR UPDATE SKIP LOCKED`. The relevant settings are:

```text
RESCHEDULE_RESERVATION_TTL_MS
RESCHEDULE_EXPIRATION_POLL_MS
RESCHEDULE_EXPIRATION_BATCH_SIZE
```

## Operational observability

Core API, worker and AI Service propagate stable correlation/request/message/
conversation/job IDs plus W3C trace context. New operational logs are
structured and use allow-listed metadata; message text, prompts, provider
payloads and credentials are excluded. A sanitized PostgreSQL timeline makes
queue, worker, lock and state-mutation transitions auditable across retries.

Prometheus endpoints expose bounded labels for success, replay, retry, failure,
handoff, latency, locks, queue depth and dependency readiness. Liveness and
readiness are separate; readiness returns `503` if an essential dependency
cannot be used. An optional local Prometheus/Grafana profile includes a
dashboard and alert rules. See
[`docs/OBSERVABILITY.md`](docs/OBSERVABILITY.md) for endpoints, retention,
redaction guarantees and the incident runbook.

Authenticated operator endpoints:

```text
GET /api/operations/overview?from=<ISO>&to=<ISO>
GET /api/operations/events?from=<ISO>&to=<ISO>&stage=&outcome=&correlationId=
```

The interval is capped at 90 days. Both endpoints derive the tenant from JWT,
and the event projection intentionally excludes message/prompt/provider
content. See [API_CONTRACTS.md](docs/API_CONTRACTS.md).

## Layered medical safety

The healthcare receptionist does not use the classifier as its policy engine.
A deterministic guard runs before the LLM and separates clinical emergencies
from operational urgency such as "preciso de um encaixe urgente". Evident
emergencies bypass the classifier entirely; requests for diagnosis,
prescription, medication guidance or dosage receive fixed refusal templates.
Ambiguous high-risk symptoms are handed to a person instead of being guessed.

The classifier's structured `risk` can only select a safe action after code
reconciliation. Every final reply — including free-form RAG output — then
passes through an independent output validator. Unsafe diagnostic or
prescriptive content is replaced before it can be persisted or delivered.
Prompt-injection attempts are treated as patient data and cannot change the
policy or invoke an administrative mutation.

The response `Message.metadata` stores only a versioned decision record:
policy version, category, action, source and reason code. It never copies the
patient message, symptoms, prompt or candidate model output. Emergency wording
is based on the Brazilian Ministry of Health guidance for
[SAMU 192](https://www.gov.br/saude/pt-br/composicao/saes/samu-192) and
[suicide prevention](https://www.gov.br/saude/pt-br/assuntos/saude-de-a-a-z/s/suicidio-prevencao/suicidio-prevencao).

## Testing

Four tiers — the first two need no live service:

```bash
# 1. Backend unit tests (Jest — Prisma mocked, no DB needed)
pnpm --filter api test

# Frontend static gates and production bundle
pnpm --filter web typecheck
pnpm --filter web lint
pnpm --filter web build

# 2. Agent unit + integration tests (pytest — Core API faked in-memory,
#    LLM classifier scripted; includes the progressive-flow suite)
cd apps/ai-service && python -m pytest
python -m app.evaluation.cli gate              # 72 synthetic cases, no OpenAI
python -m app.rag_evaluation.cli               # 18 synthetic RAG cases, no OpenAI

# 3. Concurrency, queue, operational analytics, Calendar and rescheduling
#    (REAL Postgres + REAL Redis).
#    Proves CAS/idempotency/lock, retry/backoff, crash recovery, deduplicated
#    response delivery, FIFO, transactional outbox, idempotent Calendar replay
#    and safe reconciliation, plus replacement-slot races, expiry and rollback.
#    Google Calendar is replaced by a deterministic in-process fake, so this
#    command makes no external Calendar calls.
docker compose up -d postgres redis
pnpm --filter api prisma:migrate
pnpm --filter api test:integration
cd apps/ai-service
python -m pytest -q integration/test_rag_pgvector.py # real Postgres/pgvector
python tests/medical_safety_stack.py             # 5 pre-LLM stack checks; no OpenAI

# Optional runtime smoke/load after API, worker and AI are running
pnpm verify:stack
pnpm test:load-smoke

# 4. Live E2E suites (require: docker compose up -d, API + worker running,
#    seeded fixtures and a real OPENAI_API_KEY in apps/ai-service/.env)
cd apps/ai-service
python tests/test_agent_e2e.py                  # 45 adversarial scenarios
python tests/test_pending_action_persistence.py # 8 persistence scenarios
python tests/test_reservation_and_dedup.py      # 4 reservation scenarios
python tests/test_handoff_persistence.py        # 4 handoff scenarios
```

CI runs tiers 1–3; tier 4 stays local because it needs a real OpenAI key.

The agent E2E suite runs **45 adversarial scenarios** — jailbreaks, double-bookings, pronoun resolution, multi-appointment disambiguation, conflicts between propose and confirm, urgent-symptom routing, and the Point-2 multi-turn flow persistence (option picks, abandon, expiry) — see [`apps/ai-service/tests/test_agent_e2e.py`](apps/ai-service/tests/test_agent_e2e.py).

## Security

All secrets load from environment variables; real `.env*` files are gitignored
(only example templates are committed). The API/worker common configuration is
in `apps/api/.env`; HTTP-only ingress secrets are in `apps/api/.env.api`; the
worker never loads the latter. Meta POST webhooks are authenticated with
an HMAC over the exact raw body before any persistence or enqueue, are bounded
by a body-size limit and use a Redis-backed abuse limit that fails closed. The
Core API and AI Service authenticate each other with a shared internal token;
only health/readiness and metrics endpoints are public. JWT auth protects
operator routes, and every Prisma query and RAG search is scoped by
`tenant_id`.

See [`docs/SECURITY_OPERATIONS.md`](docs/SECURITY_OPERATIONS.md) for required
secrets, rotation/revocation and logging rules, and [`SECURITY.md`](SECURITY.md)
for vulnerability reporting.

## Documentation

- [`SISTEMA.md`](SISTEMA.md) — system overview (Portuguese)
- [`ARQUITETURA.md`](ARQUITETURA.md) — agent architecture deep-dive (Portuguese)
- [`TUTORIAL_INTEGRAÇÕES.md`](TUTORIAL_INTEGRAÇÕES.md) — integration guide (Portuguese)
- [`docs/architecture.md`](docs/architecture.md) — current runtime/process architecture
- [`docs/API_CONTRACTS.md`](docs/API_CONTRACTS.md) — HTTP/job/state/error contracts
- [`docs/OBSERVABILITY.md`](docs/OBSERVABILITY.md) — metrics, tracing, readiness and runbook
- [`docs/OPERATIONS_RUNBOOK.md`](docs/OPERATIONS_RUNBOOK.md) — incidents and recovery
- [`docs/DATA_PROTECTION.md`](docs/DATA_PROTECTION.md) — retention, backup and restore
- [`docs/TEST_MATRIX.md`](docs/TEST_MATRIX.md) — deterministic and live test tiers
- [`docs/PRODUCTION_READINESS.md`](docs/PRODUCTION_READINESS.md) — repository/runtime checklist

Passing repository gates proves the code and migrations at that commit.
Production approval additionally requires environment-specific restore,
load/SLO, alert routing, legal/LGPD, clinical review and secret-management
evidence; the checklist keeps that distinction explicit.

## License

[MIT](LICENSE) © Samuel
