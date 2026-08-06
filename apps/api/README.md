# `apps/api` — NestJS backend

Core REST API for the AI Vertical Platform. Handles auth, multi-tenant data, Google Calendar sync, WhatsApp webhooks, and document storage. Talks to [`apps/ai-service`](../ai-service/) over HTTP whenever an AI agent is invoked.

## Stack

- **NestJS 11** (TypeScript 5.7)
- **Prisma 7** ORM on **PostgreSQL 16** (pgvector extension for embeddings)
- **BullMQ + Redis** for durable inbound-message jobs and per-conversation FIFO
- **JWT + Passport** auth
- **Swagger** auto-docs at `/api/docs`
- **AWS S3** / **Cloudinary** for file storage
- **Nodemailer** for transactional email
- **Jest** for unit + integration tests

## Module overview

| Module                          | What it does                                                                        |
| ------------------------------- | ----------------------------------------------------------------------------------- |
| `auth`                          | JWT login/signup, password hashing (bcrypt), guards                                 |
| `tenants`                       | Multi-tenant CRUD, per-tenant slug routing                                          |
| `professionals`                 | Doctor/professional profiles, calendar OAuth status                                 |
| `events`                        | Appointments — create, reschedule, cancel, list. TTL pre-reservation.               |
| `calendar`                      | Google Calendar OAuth + bi-directional sync. Token refresh + disconnect detection.  |
| `webhooks`                      | HMAC-authenticated, rate-limited WhatsApp ingress: dedup, persist, enqueue, return  |
| `queue`                         | BullMQ producer, separate worker processor, FIFO per conversation                   |
| `observability`                 | Correlation context, structured logs, Prometheus metrics and sanitized audit events |
| `whatsapp`                      | Worker-side inbound audio and outbound message delivery                             |
| `documents`                     | RAG document upload (PDF/DOCX), forwards to ai-service for indexing                 |
| `conversations`                 | Persisted chat history per contact                                                  |
| `agents`                        | Bridge to ai-service `/recepcionista/run` and other agent endpoints                 |
| `student-profiles`, `education` | English-tutor vertical state                                                        |
| `studio-projects`               | Studio vertical (in development)                                                    |

## Setup

```bash
pnpm install --frozen-lockfile
cp .env.example .env          # common API + worker settings
cp .env.api.example .env.api  # HTTP-only JWT and Meta App Secret

# Migrate + seed
pnpm prisma:generate
pnpm prisma:migrate
pnpm prisma:seed

# Run in separate terminals
pnpm start:dev          # HTTP API on http://localhost:3000
pnpm start:worker:dev   # BullMQ consumer; observability only on :9464
```

Swagger UI: `http://localhost:3000/api/docs`

Operational endpoints:

| Process | Liveness            | Readiness            | Metrics         |
| ------- | ------------------- | -------------------- | --------------- |
| API     | `/api/health/live`  | `/api/health/ready`  | `/api/metrics`  |
| worker  | `:9464/health/live` | `:9464/health/ready` | `:9464/metrics` |

The worker port exposes no business route. Correlation and trace identifiers
survive BullMQ waits/retries because they are persisted with the inbound
`Message`; operational events never copy message text, prompts or secrets.

The HTTP API will not start without `WHATSAPP_APP_SECRET` in `.env.api` and a
32+ character `INTERNAL_SERVICE_TOKEN` in `.env`. The queue worker loads only
`.env`, so it does not need or receive the Meta secret. See
[`../../docs/SECURITY_OPERATIONS.md`](../../docs/SECURITY_OPERATIONS.md).
Observability fields, retention and runbooks are documented in
[`../../docs/OBSERVABILITY.md`](../../docs/OBSERVABILITY.md).

## Testing

```bash
pnpm test                            # all unit tests
pnpm test -- src/events              # just events module
pnpm test -- src/calendar            # just calendar module
pnpm test:cov                        # with coverage
pnpm test:integration                # real PostgreSQL + Redis
```

Notable spec files:

- [`src/events/events.service.spec.ts`](src/events/events.service.spec.ts) — TTL reservation, conflict detection, no-double-book invariants
- [`src/calendar/google-calendar.service.spec.ts`](src/calendar/google-calendar.service.spec.ts) — OAuth refresh, disconnect stamping
- [`src/calendar/calendar.service.spec.ts`](src/calendar/calendar.service.spec.ts) — bi-directional sync, orphan reconciliation

## Key design decisions

- **TTL pre-reservation** — `Event.status = 'reserved'` rows expire after N minutes. Interval overlap is serialized by a Redis per-calendar/day lock and a PostgreSQL advisory transaction lock; internal-only schedules retain a partial uniqueness safety net.
- **Tenant scoping** — every Prisma query passes `tenantId`; never trust the JWT alone for cross-tenant operations.
- **GCal as source of truth for connected schedules** — a confirmation succeeds only after a live availability read, synchronous provider write, exact read-back and PostgreSQL commit. Push/incremental sync imports manual moves, manual deletion and personal busy blocks. Private external titles are redacted.
- **Calendar disconnect** — when a refresh token fails permanently, we stamp `professional.metadata.googleCalendar.disconnectedAt`. The agent checks this before offering availability for that professional.
